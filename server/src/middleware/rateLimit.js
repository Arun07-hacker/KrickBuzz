import crypto from 'node:crypto';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';
import { getRedisCommandClient } from '../redis/client.js';

const REDIS_SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local max = tonumber(ARGV[3])
local member = ARGV[4]
local recordHit = tonumber(ARGV[5])

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - windowMs)
local count = redis.call('ZCARD', key)

if count >= max then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retryAfter = 1
  if oldest[2] then
    retryAfter = math.max(1, math.ceil((tonumber(oldest[2]) + windowMs - now) / 1000))
  end
  return {0, retryAfter}
end

if recordHit == 1 then
  redis.call('ZADD', key, now, member)
  redis.call('PEXPIRE', key, windowMs)
end
return {1, 0}
`;

async function checkRedisWindow(client, key, windowMs, max, recordHit) {
  const now = Date.now();
  const member = `${now}-${crypto.randomBytes(4).toString('hex')}`;
  const res = await client.eval(REDIS_SLIDING_WINDOW_LUA, {
    keys: [key],
    arguments: [String(now), String(windowMs), String(max), member, recordHit ? '1' : '0']
  });
  const allowed = Number(res?.[0]) === 1;
  const retryAfter = Number(res?.[1]) || 0;
  return { allowed, retryAfter };
}

function shouldFailClosedWithoutRedis() {
  return process.env.NODE_ENV === 'production' && process.env.MULTI_INSTANCE === 'true';
}

function redisUnavailableError() {
  return new AppError(503, 'Rate limit service temporarily unavailable', {
    code: 'REDIS_UNAVAILABLE',
    headers: { 'Retry-After': '5' }
  });
}

/**
 * Sliding-window rate limiter factory.
 * Uses Redis sorted sets automatically when `REDIS_URL` is configured (or an
 * injected `redisClient` is passed) so limits are shared across instances.
 *
 * Outage policy:
 * - Single-instance dev/prod (`MULTI_INSTANCE !== 'true'`): falls back cleanly
 *   to an in-memory Map.
 * - Multi-instance production (`MULTI_INSTANCE === 'true'` and `NODE_ENV === 'production'`):
 *   fails closed with HTTP 503 (`REDIS_UNAVAILABLE`) instead of silently using
 *   inconsistent per-process limits.
 */
export function createRateLimiter({
  windowMs,
  max,
  keyFn,
  message = 'Too many requests',
  prefix = 'rl',
  redisClient = null,
  requireRedis = null
}) {
  const hits = new Map();
  let warnedFallback = false;

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of hits.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, fresh);
      }
    }
  }, Math.max(windowMs, 10000));
  cleanup.unref();

  return async function rateLimitMiddleware(req, res, next) {
    const rawKey = keyFn(req);
    const activeRedis = redisClient || getRedisCommandClient();
    const failClosed = requireRedis ?? shouldFailClosedWithoutRedis();

    if (activeRedis) {
      try {
        const result = await checkRedisWindow(
          activeRedis,
          `krikbuzz:${prefix}:${rawKey}`,
          windowMs,
          max,
          true
        );
        if (!result.allowed) {
          res.set('Retry-After', String(result.retryAfter || 1));
          res.status(429).json({
            error: message,
            code: 'RATE_LIMITED',
            retryAfter: result.retryAfter || 1
          });
          return;
        }
        next();
        return;
      } catch (err) {
        if (failClosed) {
          res.set('Retry-After', '5');
          res.status(503).json({
            error: 'Rate limit service temporarily unavailable',
            code: 'REDIS_UNAVAILABLE'
          });
          return;
        }
        if (!warnedFallback) {
          warnedFallback = true;
          logger.warn('Redis rate limiter unavailable; falling back to local memory', {
            prefix,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    } else if (failClosed) {
      res.set('Retry-After', '5');
      res.status(503).json({
        error: 'Rate limit service temporarily unavailable',
        code: 'REDIS_UNAVAILABLE'
      });
      return;
    }

    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = hits.get(rawKey) || [];
    const recent = prev.filter((ts) => ts > cutoff);

    if (recent.length >= max) {
      const oldest = recent[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.set('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: message,
        code: 'RATE_LIMITED',
        retryAfter: retryAfterSec
      });
      return;
    }

    recent.push(now);
    hits.set(rawKey, recent);
    next();
  };
}

/**
 * Sliding-window limiter that ONLY counts explicitly recorded failures
 * (e.g. failed login attempts) so valid requests never consume the budget.
 *
 * Outage policy matches `createRateLimiter`:
 * - Single-instance dev/prod (`MULTI_INSTANCE !== 'true'`): falls back cleanly
 *   to an in-memory Map.
 * - Multi-instance production (`MULTI_INSTANCE === 'true'` and `NODE_ENV === 'production'`):
 *   throws `AppError(503, ..., { code: 'REDIS_UNAVAILABLE', headers: { 'Retry-After': '5' } })`
 *   on both `getRetryAfter` and `recordFailure` instead of silently reverting to
 *   per-process counters.
 */
export function createFailureLimiter({
  windowMs,
  max,
  keyFn,
  prefix = 'fail-rl',
  redisClient = null,
  requireRedis = null
}) {
  const failures = new Map();
  let warnedFallback = false;

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of failures.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        failures.delete(key);
      } else {
        failures.set(key, fresh);
      }
    }
  }, Math.max(windowMs, 10000));
  cleanup.unref();

  return {
    async getRetryAfter(req) {
      const rawKey = keyFn(req);
      const activeRedis = redisClient || getRedisCommandClient();
      const failClosed = requireRedis ?? shouldFailClosedWithoutRedis();

      if (activeRedis) {
        try {
          const result = await checkRedisWindow(
            activeRedis,
            `krikbuzz:${prefix}:${rawKey}`,
            windowMs,
            max,
            false
          );
          return result.allowed ? 0 : Math.max(1, result.retryAfter);
        } catch (err) {
          if (failClosed) throw redisUnavailableError();
          if (!warnedFallback) {
            warnedFallback = true;
            logger.warn('Redis failure limiter unavailable; falling back to local memory', {
              prefix,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        }
      } else if (failClosed) {
        throw redisUnavailableError();
      }

      const now = Date.now();
      const cutoff = now - windowMs;
      const recent = (failures.get(rawKey) || []).filter((ts) => ts > cutoff);
      if (recent.length === 0) {
        failures.delete(rawKey);
        return 0;
      }
      failures.set(rawKey, recent);
      if (recent.length >= max) {
        return Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      }
      return 0;
    },
    async recordFailure(req) {
      const rawKey = keyFn(req);
      const activeRedis = redisClient || getRedisCommandClient();
      const failClosed = requireRedis ?? shouldFailClosedWithoutRedis();

      if (activeRedis) {
        try {
          const now = Date.now();
          const member = `${now}-${crypto.randomBytes(4).toString('hex')}`;
          await activeRedis.eval(REDIS_SLIDING_WINDOW_LUA, {
            keys: [`krikbuzz:${prefix}:${rawKey}`],
            arguments: [String(now), String(windowMs), String(max + 1000), member, '1']
          });
          return;
        } catch (err) {
          if (failClosed) throw redisUnavailableError();
          if (!warnedFallback) {
            warnedFallback = true;
            logger.warn('Redis failure limiter unavailable; falling back to local memory', {
              prefix,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        }
      } else if (failClosed) {
        throw redisUnavailableError();
      }

      const now = Date.now();
      const cutoff = now - windowMs;
      const recent = (failures.get(rawKey) || []).filter((ts) => ts > cutoff);
      recent.push(now);
      failures.set(rawKey, recent);
    }
  };
}

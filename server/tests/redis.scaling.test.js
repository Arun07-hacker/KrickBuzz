import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createFailureLimiter, createRateLimiter } from '../src/middleware/rateLimit.js';
import { attachRedisEventBridge, BRIDGED_EVENTS } from '../src/redis/client.js';
import { SimulatorLeaderElector } from '../src/simulator/leader.js';

/**
 * Minimal in-memory Redis mock supporting Pub/Sub, sorted-set sliding window Lua eval,
 * and SET NX PX leader lease locks so Redis scaling logic is fully tested without
 * requiring an external Redis daemon.
 */
function createMockRedis() {
  const subscribers = new Map();
  const zsets = new Map();
  const strings = new Map();

  const client = {
    isReady: true,
    async publish(channel, msg) {
      const subs = subscribers.get(channel) || [];
      for (const fn of subs) fn(msg);
      return subs.length;
    },
    async subscribe(channel, fn) {
      const list = subscribers.get(channel) || [];
      list.push(fn);
      subscribers.set(channel, list);
    },
    async unsubscribe(channel) {
      subscribers.delete(channel);
    },
    async set(key, value, opts = {}) {
      const existing = strings.get(key);
      if (opts.NX && existing && existing.expiresAt > Date.now()) {
        return null;
      }
      strings.set(key, {
        value,
        expiresAt: opts.PX ? Date.now() + opts.PX : Infinity
      });
      return 'OK';
    },
    async eval(script, { keys, arguments: args }) {
      const key = keys[0];
      if (script.includes('ZREMRANGEBYSCORE')) {
        const now = Number(args[0]);
        const windowMs = Number(args[1]);
        const max = Number(args[2]);
        const member = args[3];
        const recordHit = Number(args[4]);
        const arr = (zsets.get(key) || []).filter((e) => e.score > now - windowMs);
        zsets.set(key, arr);
        if (arr.length >= max) {
          const oldest = arr[0]?.score ?? now;
          const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
          return [0, retryAfter];
        }
        if (recordHit === 1) {
          arr.push({ score: now, member });
          zsets.set(key, arr);
        }
        return [1, 0];
      }
      if (script.includes('PEXPIRE')) {
        const cur = strings.get(key);
        if (cur && cur.value === args[0] && cur.expiresAt > Date.now()) {
          cur.expiresAt = Date.now() + Number(args[1]);
          return 1;
        }
        return 0;
      }
      if (script.includes('DEL')) {
        const cur = strings.get(key);
        if (cur && cur.value === args[0]) {
          strings.delete(key);
          return 1;
        }
        return 0;
      }
      return 0;
    },
    forceExpire(key) {
      strings.delete(key);
    }
  };
  return client;
}

function makeMockRes() {
  return {
    headers: {},
    statusCode: 200,
    body: null,
    set(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

describe('Redis Pub/Sub bridge, shared rate limits, and leader election', () => {
  it('bridges all 6 event types across two instances without echo loops', async () => {
    const broker = createMockRedis();
    const eventsA = new EventEmitter();
    const eventsB = new EventEmitter();
    const receivedA = [];
    const receivedB = [];

    for (const ev of BRIDGED_EVENTS) {
      eventsA.on(ev, (p) => receivedA.push({ ev, seq: p.seq }));
      eventsB.on(ev, (p) => receivedB.push({ ev, seq: p.seq }));
    }

    const detachA = attachRedisEventBridge({
      pubClient: broker,
      subClient: broker,
      events: eventsA,
      instanceId: 'instance-A'
    });
    const detachB = attachRedisEventBridge({
      pubClient: broker,
      subClient: broker,
      events: eventsB,
      instanceId: 'instance-B'
    });

    try {
      for (let i = 0; i < BRIDGED_EVENTS.length; i++) {
        eventsA.emit(BRIDGED_EVENTS[i], { matchId: 'demo', seq: i + 1 });
      }
      await new Promise((r) => setTimeout(r, 20));

      // Instance A sees only its original local events (never echoed back!).
      expect(receivedA).toHaveLength(BRIDGED_EVENTS.length);
      // Instance B receives all 6 bridged events exactly once.
      expect(receivedB).toEqual(BRIDGED_EVENTS.map((ev, i) => ({ ev, seq: i + 1 })));
    } finally {
      await detachA();
      await detachB();
    }
  });

  it('shares sliding-window rate limits across two instances via Redis', async () => {
    const redis = createMockRedis();
    const limiterA = createRateLimiter({
      windowMs: 10_000,
      max: 5,
      prefix: 'chat',
      keyFn: (req) => req.userId,
      redisClient: redis
    });
    const limiterB = createRateLimiter({
      windowMs: 10_000,
      max: 5,
      prefix: 'chat',
      keyFn: (req) => req.userId,
      redisClient: redis
    });

    const results = [];
    for (let i = 0; i < 6; i++) {
      const mw = i % 2 === 0 ? limiterA : limiterB;
      const res = makeMockRes();
      let calledNext = false;
      await mw({ userId: 'u-shared' }, res, () => {
        calledNext = true;
      });
      results.push(calledNext ? 200 : res.statusCode);
    }

    expect(results).toEqual([200, 200, 200, 200, 200, 429]);

    const failA = createFailureLimiter({
      windowMs: 60_000,
      max: 2,
      prefix: 'login-fail',
      keyFn: (req) => req.key,
      redisClient: redis
    });
    const failB = createFailureLimiter({
      windowMs: 60_000,
      max: 2,
      prefix: 'login-fail',
      keyFn: (req) => req.key,
      redisClient: redis
    });
    const req = { key: '1.2.3.4:a@b.com' };
    expect(await failA.getRetryAfter(req)).toBe(0);
    await failA.recordFailure(req);
    await failB.recordFailure(req);
    expect(await failA.getRetryAfter(req)).toBeGreaterThanOrEqual(1);
  });

  it('elects a single demo simulator leader and fails over when lease releases', async () => {
    const redis = createMockRedis();
    const log = [];

    const electorA = new SimulatorLeaderElector({
      mode: 'auto',
      redisClient: redis,
      instanceId: 'node-A',
      leaseMs: 3000,
      onAcquire: () => log.push('A:acquire'),
      onRelease: () => log.push('A:release')
    });
    const electorB = new SimulatorLeaderElector({
      mode: 'auto',
      redisClient: redis,
      instanceId: 'node-B',
      leaseMs: 3000,
      onAcquire: () => log.push('B:acquire'),
      onRelease: () => log.push('B:release')
    });

    try {
      expect(await electorA.start()).toBe(true);
      expect(await electorB.start()).toBe(false);
      expect(electorA.isLeader).toBe(true);
      expect(electorB.isLeader).toBe(false);

      await electorA.stop();
      expect(electorA.isLeader).toBe(false);

      // Simulate lease acquisition by node B after A steps down.
      const electorB2 = new SimulatorLeaderElector({
        mode: 'auto',
        redisClient: redis,
        instanceId: 'node-B2',
        leaseMs: 3000,
        onAcquire: () => log.push('B2:acquire'),
        onRelease: () => log.push('B2:release')
      });
      expect(await electorB2.start()).toBe(true);
      await electorB2.stop();
      expect(log).toEqual(['A:acquire', 'A:release', 'B2:acquire', 'B2:release']);
    } finally {
      await electorA.stop();
      await electorB.stop();
    }
  });

  it('fails closed with 503 when MULTI_INSTANCE=true in production and Redis is unavailable', async () => {
    const limiter = createRateLimiter({
      windowMs: 10_000,
      max: 5,
      prefix: 'chat-strict',
      keyFn: () => 'u1',
      requireRedis: true,
      redisClient: {
        eval: async () => {
          throw new Error('ECONNREFUSED');
        }
      }
    });
    const res = makeMockRes();
    let nextCalled = false;
    await limiter({}, res, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe('REDIS_UNAVAILABLE');
    expect(res.headers['Retry-After']).toBe('5');
  });
});

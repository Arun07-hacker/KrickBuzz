import crypto from 'node:crypto';
import { logger } from '../logger.js';

const RENEW_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
else
  return 0
end
`;

const RELEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

/**
 * Coordinates single-leader demo simulation across multiple server instances
 * using a Redis lease lock (`SET key id NX PX ttl`).
 *
 * Modes:
 * - `'true'`: always act as leader (explicit single-leader config)
 * - `'false'`: never act as leader (API/WS-only node)
 * - `'auto'` (default): elect automatically via Redis when configured,
 *   or act as leader immediately in single-instance mode without Redis.
 */
export class SimulatorLeaderElector {
  constructor({
    mode = 'auto',
    redisClient = null,
    lockKey = 'krikbuzz:leader:demo-simulator',
    leaseMs = 15_000,
    instanceId = crypto.randomUUID(),
    onAcquire,
    onRelease
  } = {}) {
    this.mode = mode;
    this.redisClient = redisClient;
    this.lockKey = lockKey;
    this.leaseMs = leaseMs;
    this.instanceId = instanceId;
    this.onAcquire = onAcquire;
    this.onRelease = onRelease;
    this.isLeader = false;
    this.lastRenewedAt = 0;
    this.timer = null;
    this.stopped = false;
  }

  async start() {
    this.stopped = false;

    if (this.mode === 'false') {
      this.isLeader = false;
      logger.info('Simulator leader mode disabled on this instance');
      return false;
    }

    if (this.mode === 'true' || !this.redisClient) {
      await this.#becomeLeader();
      return true;
    }

    await this.#tick();
    const intervalMs = Math.max(1000, Math.floor(this.leaseMs / 3));
    this.timer = setInterval(() => {
      void this.#tick();
    }, intervalMs);
    this.timer.unref?.();
    return this.isLeader;
  }

  async #tick() {
    if (this.stopped || !this.redisClient) return;
    try {
      if (this.isLeader) {
        // Step down defensively BEFORE Redis lease TTL expires if renewal lagged too long.
        if (this.lastRenewedAt > 0 && Date.now() - this.lastRenewedAt >= Math.floor(this.leaseMs * 0.65)) {
          await this.#loseLeadership();
          return;
        }
        const renewed = await this.redisClient.eval(RENEW_LUA, {
          keys: [this.lockKey],
          arguments: [this.instanceId, String(this.leaseMs)]
        });
        if (!renewed) {
          await this.#loseLeadership();
        } else {
          this.lastRenewedAt = Date.now();
        }
      } else {
        const acquired = await this.redisClient.set(this.lockKey, this.instanceId, {
          NX: true,
          PX: this.leaseMs
        });
        if (acquired === 'OK' || acquired === true) {
          this.lastRenewedAt = Date.now();
          await this.#becomeLeader();
        }
      }
    } catch (err) {
      logger.warn('Simulator leader election tick failed', {
        error: err instanceof Error ? err.message : String(err)
      });
      if (this.isLeader) {
        await this.#loseLeadership();
      }
    }
  }

  async #becomeLeader() {
    if (this.isLeader) return;
    this.isLeader = true;
    logger.info('Acquired demo simulator leadership', {
      instanceId: this.instanceId,
      mode: this.mode
    });
    await this.onAcquire?.();
  }

  async #loseLeadership() {
    if (!this.isLeader) return;
    this.isLeader = false;
    logger.warn('Released demo simulator leadership', { instanceId: this.instanceId });
    await this.onRelease?.();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.isLeader) {
      await this.#loseLeadership();
      if (this.redisClient && this.mode === 'auto') {
        await this.redisClient
          .eval(RELEASE_LUA, {
            keys: [this.lockKey],
            arguments: [this.instanceId]
          })
          .catch(() => {});
      }
    }
  }
}

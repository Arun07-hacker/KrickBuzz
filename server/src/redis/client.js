import crypto from 'node:crypto';
import { createClient } from 'redis';
import { matchEvents } from '../events.js';
import { logger } from '../logger.js';

export const REDIS_EVENTS_CHANNEL = 'krikbuzz:match-events';
export const BRIDGED_EVENTS = ['ball', 'scorecard', 'commentary', 'chat', 'leaderboard', 'summary'];

const REMOTE_ORIGIN = Symbol('krikbuzz.remoteRedisEvent');

let cmdClient = null;
let pubClient = null;
let subClient = null;
let detachBridge = null;

export const INSTANCE_ID = crypto.randomUUID();

/**
 * Attaches a bidirectional Redis Pub/Sub bridge onto an EventEmitter for all
 * real-time match event types (`ball`, `scorecard`, `commentary`, `chat`,
 * `leaderboard`, `summary`). Uses `originInstanceId` so an instance never
 * double-emits its own published events.
 */
export function attachRedisEventBridge({
  pubClient: pub,
  subClient: sub,
  events = matchEvents,
  channel = REDIS_EVENTS_CHANNEL,
  instanceId = INSTANCE_ID
}) {
  const listeners = new Map();

  for (const eventName of BRIDGED_EVENTS) {
    const handler = (payload) => {
      if (payload && typeof payload === 'object' && payload[REMOTE_ORIGIN]) {
        return;
      }
      const envelope = JSON.stringify({
        originInstanceId: instanceId,
        event: eventName,
        payload
      });
      void Promise.resolve(pub.publish(channel, envelope)).catch((err) => {
        logger.warn('Failed to publish event to Redis', {
          event: eventName,
          error: err instanceof Error ? err.message : String(err)
        });
      });
    };
    listeners.set(eventName, handler);
    events.on(eventName, handler);
  }

  const onMessage = (rawMessage) => {
    let envelope;
    try {
      envelope = JSON.parse(rawMessage);
    } catch {
      return;
    }
    if (!envelope || typeof envelope !== 'object') return;
    if (envelope.originInstanceId === instanceId) return;
    if (!BRIDGED_EVENTS.includes(envelope.event)) return;
    if (!envelope.payload || typeof envelope.payload !== 'object') return;

    const tagged = { ...envelope.payload };
    Object.defineProperty(tagged, REMOTE_ORIGIN, { value: true, enumerable: false });
    events.emit(envelope.event, tagged);
  };

  void Promise.resolve(sub.subscribe(channel, onMessage)).catch((err) => {
    logger.error('Failed to subscribe to Redis events channel', {
      channel,
      error: err instanceof Error ? err.message : String(err)
    });
  });

  return async () => {
    for (const [eventName, handler] of listeners.entries()) {
      events.off(eventName, handler);
    }
    listeners.clear();
    if (typeof sub.unsubscribe === 'function') {
      await Promise.resolve(sub.unsubscribe(channel)).catch(() => {});
    }
  };
}

/**
 * Initializes optional Redis connections (cmd, pub, sub) and bridges `matchEvents`.
 * When `redisUrl` is absent, runs cleanly in single-instance in-memory mode.
 */
export async function initRedis({ redisUrl, multiInstance = false, events = matchEvents } = {}) {
  const url = (redisUrl || '').trim();
  if (!url) {
    if (multiInstance) {
      throw new Error('REDIS_URL is required when MULTI_INSTANCE=true');
    }
    return { enabled: false };
  }

  const makeClient = (role) => {
    const c = createClient({ url });
    c.on('error', (err) => {
      logger.warn('Redis client error', {
        role,
        error: err instanceof Error ? err.message : String(err)
      });
    });
    return c;
  };

  cmdClient = makeClient('cmd');
  pubClient = makeClient('pub');
  subClient = makeClient('sub');

  await Promise.all([cmdClient.connect(), pubClient.connect(), subClient.connect()]);

  detachBridge = attachRedisEventBridge({
    pubClient,
    subClient,
    events,
    channel: REDIS_EVENTS_CHANNEL,
    instanceId: INSTANCE_ID
  });

  logger.info('Redis connected and Pub/Sub bridge attached', {
    channel: REDIS_EVENTS_CHANNEL,
    instanceId: INSTANCE_ID
  });

  return { enabled: true, instanceId: INSTANCE_ID };
}

export function getRedisCommandClient() {
  return cmdClient && cmdClient.isReady ? cmdClient : null;
}

export function isRedisReady() {
  return Boolean(cmdClient && cmdClient.isReady);
}

export async function closeRedis() {
  if (detachBridge) {
    await detachBridge().catch(() => {});
    detachBridge = null;
  }
  const clients = [cmdClient, pubClient, subClient].filter(Boolean);
  cmdClient = null;
  pubClient = null;
  subClient = null;
  await Promise.all(
    clients.map((c) => (typeof c.quit === 'function' ? c.quit().catch(() => {}) : Promise.resolve()))
  );
}

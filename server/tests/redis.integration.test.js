import { EventEmitter } from 'node:events';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createClient } from 'redis';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { resetConfigCache } from '../src/config.js';
import { connectDb, disconnectDb } from '../src/db/connect.js';
import { ensureAllIndexes } from '../src/models/index.js';
import { createRateLimiter } from '../src/middleware/rateLimit.js';
import { attachRedisEventBridge } from '../src/redis/client.js';
import { appendBallAtomic, DEMO_MATCH_ID, seedMatches } from '../src/services/matches.js';
import { SimulatorLeaderElector } from '../src/simulator/leader.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

const REDIS_URL = (process.env.REDIS_URL || '').trim();
const hasRealRedis = Boolean(REDIS_URL);

function listenRandom(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

/**
 * Real Redis + two-instance WebSocket fan-out integration test.
 * Runs in CI against the `redis:7-alpine` service container (REDIS_URL set).
 * Skips cleanly on developer machines without Redis (never counted as passed).
 */
describe.skipIf(!hasRealRedis)('Real Redis two-instance integration tests', () => {
  it('fans out balls across two server instances, shares rate limits, and elects a single leader with failover', async () => {
    const mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
    process.env.NODE_ENV = 'test';
    process.env.MONGODB_URI = mongod.getUri();
    process.env.JWT_SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
    resetConfigCache();

    await connectDb(process.env.MONGODB_URI);
    await ensureAllIndexes();
    await seedMatches();

    const pubA = createClient({ url: REDIS_URL });
    const subA = createClient({ url: REDIS_URL });
    const pubB = createClient({ url: REDIS_URL });
    const subB = createClient({ url: REDIS_URL });
    const cmd = createClient({ url: REDIS_URL });
    await Promise.all([pubA.connect(), subA.connect(), pubB.connect(), subB.connect(), cmd.connect()]);

    const eventsA = new EventEmitter();
    const eventsB = new EventEmitter();
    const detachA = attachRedisEventBridge({ pubClient: pubA, subClient: subA, events: eventsA, instanceId: 'int-A' });
    const detachB = attachRedisEventBridge({ pubClient: pubB, subClient: subB, events: eventsB, instanceId: 'int-B' });

    const serverA = http.createServer();
    const serverB = http.createServer();
    const hubA = attachWebSocketHub(serverA, { events: eventsA, heartbeatIntervalMs: 60_000 });
    const hubB = attachWebSocketHub(serverB, { events: eventsB, heartbeatIntervalMs: 60_000 });
    const portA = await listenRandom(serverA);
    const portB = await listenRandom(serverB);

    const wsA = new WebSocket(`ws://127.0.0.1:${portA}/ws?matchId=${DEMO_MATCH_ID}&since=0`);
    const wsB = new WebSocket(`ws://127.0.0.1:${portB}/ws?matchId=${DEMO_MATCH_ID}&since=0`);
    const gotA = [];
    const gotB = [];
    wsA.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'ball') gotA.push(m.seq);
    });
    wsB.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'ball') gotB.push(m.seq);
    });

    try {
      await Promise.all([
        new Promise((r) => wsA.once('open', r)),
        new Promise((r) => wsB.once('open', r))
      ]);
      await new Promise((r) => setTimeout(r, 80));

      // Emit balls from instance A -> both WS clients (A and B) must receive them in order!
      for (let i = 0; i < 3; i++) {
        const ball = await appendBallAtomic(DEMO_MATCH_ID, {
          cycle: 1,
          cycleId: 'int-cycle',
          innings: 1,
          over: 0,
          ballInOver: i + 1,
          legal: true,
          batter: 'Aarav',
          bowler: 'Sandeep',
          runsBat: 1,
          extras: 0,
          wicket: false
        });
        eventsA.emit('ball', { matchId: DEMO_MATCH_ID, ball, serverTs: Date.now() });
      }
      await new Promise((r) => setTimeout(r, 200));
      expect(gotA).toEqual([1, 2, 3]);
      expect(gotB).toEqual([1, 2, 3]);

      // Reconnect client to instance B with since=1 -> recovers [2, 3] from MongoDB!
      const wsB2 = new WebSocket(`ws://127.0.0.1:${portB}/ws?matchId=${DEMO_MATCH_ID}&since=1`);
      const recovered = [];
      wsB2.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'ball') recovered.push(m.seq);
      });
      await new Promise((r) => setTimeout(r, 150));
      wsB2.close();
      expect(recovered).toEqual([2, 3]);

      // Shared Redis rate limit across instances (max 2)
      const rlKey = `int-user-${Date.now()}`;
      const rlA = createRateLimiter({ windowMs: 10_000, max: 2, prefix: 'int-rl', keyFn: () => rlKey, redisClient: cmd });
      const rlB = createRateLimiter({ windowMs: 10_000, max: 2, prefix: 'int-rl', keyFn: () => rlKey, redisClient: cmd });
      const codes = [];
      for (const mw of [rlA, rlB, rlA]) {
        let code = 200;
        await mw({}, { set: () => {}, status: (c) => { code = c; return { json: () => {} }; } }, () => {});
        codes.push(code);
      }
      expect(codes).toEqual([200, 200, 429]);

      // Real Redis leader election & failover
      const lockKey = `krikbuzz:test-leader:${Date.now()}`;
      const elA = new SimulatorLeaderElector({ mode: 'auto', redisClient: cmd, lockKey, leaseMs: 1500, instanceId: 'el-A' });
      const elB = new SimulatorLeaderElector({ mode: 'auto', redisClient: cmd, lockKey, leaseMs: 1500, instanceId: 'el-B' });
      expect(await elA.start()).toBe(true);
      expect(await elB.start()).toBe(false);
      await elA.stop();
      expect(await elB.start()).toBe(true);
      await elB.stop();
    } finally {
      wsA.close();
      wsB.close();
      await hubA.close();
      await hubB.close();
      serverA.close();
      serverB.close();
      await detachA();
      await detachB();
      await Promise.all([pubA.quit(), subA.quit(), pubB.quit(), subB.quit(), cmd.quit()]);
      await disconnectDb();
      await mongod.stop();
    }
  });
});

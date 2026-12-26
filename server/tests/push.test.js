import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { resetConfigCache } from '../src/config.js';
import { connectDb, disconnectDb } from '../src/db/connect.js';
import { ensureAllIndexes, PushSubscription } from '../src/models/index.js';
import { sendWicketPushNotifications } from '../src/services/push.js';

describe('Web Push wicket notifications (Bonus)', () => {
  let mongod;
  let app;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
    process.env.NODE_ENV = 'test';
    process.env.MONGODB_URI = mongod.getUri();
    process.env.JWT_SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
    process.env.VAPID_PUBLIC_KEY = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';
    process.env.VAPID_PRIVATE_KEY = 'test-private-key-placeholder';
    resetConfigCache();

    await connectDb(process.env.MONGODB_URI);
    await ensureAllIndexes();
    app = createApp();
  });

  afterAll(async () => {
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    await disconnectDb();
    if (mongod) await mongod.stop();
  });

  it('exposes VAPID public key, validates subscribe/unsubscribe, dispatches on wicket, and removes stale 410 endpoints', async () => {
    const keyRes = await request(app).get('/api/push/vapid-public-key');
    expect(keyRes.status).toBe(200);
    expect(keyRes.body.enabled).toBe(true);
    expect(keyRes.body.publicKey).toBe(process.env.VAPID_PUBLIC_KEY);

    // Validation rejects insecure non-HTTPS endpoint.
    expect(
      (
        await request(app).post('/api/push/subscribe').send({
          endpoint: 'http://evil.example/push',
          keys: { p256dh: 'p'.repeat(24), auth: 'a'.repeat(12) }
        })
      ).status
    ).toBe(400);

    const activeSub = {
      endpoint: 'https://push.example/active-1',
      keys: { p256dh: 'p'.repeat(24), auth: 'a'.repeat(12) },
      matchId: 'demo'
    };
    const staleSub = {
      endpoint: 'https://push.example/stale-410',
      keys: { p256dh: 'q'.repeat(24), auth: 'b'.repeat(12) },
      matchId: 'demo'
    };

    expect((await request(app).post('/api/push/subscribe').send(activeSub)).status).toBe(201);
    expect((await request(app).post('/api/push/subscribe').send(staleSub)).status).toBe(201);

    const sentPayloads = [];
    const mockWebPush = {
      setVapidDetails: () => {},
      async sendNotification(sub, payload) {
        if (sub.endpoint.includes('stale-410')) {
          const err = new Error('Subscription gone');
          err.statusCode = 410;
          throw err;
        }
        sentPayloads.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
      }
    };

    // Non-wicket ball is skipped cleanly.
    const skipRes = await sendWicketPushNotifications({
      matchId: 'demo',
      ball: { seq: 1, over: 0, ballInOver: 1, wicket: false },
      webpushImpl: mockWebPush
    });
    expect(skipRes.skipped).toBe('not_wicket');
    expect(sentPayloads).toHaveLength(0);

    // Wicket ball notifies active endpoint and cleans up stale 410 endpoint.
    const wicketRes = await sendWicketPushNotifications({
      matchId: 'demo',
      ball: { seq: 2, over: 0, ballInOver: 2, batter: 'Aarav', bowler: 'Sandeep', wicket: true, wicketKind: 'bowled' },
      webpushImpl: mockWebPush
    });
    expect(wicketRes).toEqual({ sent: 1, removed: 1 });
    expect(sentPayloads[0].payload.title).toBe('WICKET!');
    expect(await PushSubscription.countDocuments({ matchId: 'demo' })).toBe(1);

    // Unsubscribe removes remaining endpoint cleanly.
    const unsub = await request(app).post('/api/push/unsubscribe').send({ endpoint: activeSub.endpoint });
    expect(unsub.status).toBe(200);
    expect(unsub.body).toEqual({ unsubscribed: true, removed: true });
    expect(await PushSubscription.countDocuments({ matchId: 'demo' })).toBe(0);
  });
});

import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { resetConfigCache } from '../src/config.js';
import { connectDb, disconnectDb } from '../src/db/connect.js';
import { ensureAllIndexes, PushSubscription } from '../src/models/index.js';
import { seedMatches } from '../src/services/matches.js';
import { isAllowedPushEndpoint, sendWicketPushNotifications } from '../src/services/push.js';

describe('Web Push wicket notifications (hardened auth, SSRF, ownership)', () => {
  let mongod;
  let app;
  let userA;
  let userB;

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
    await seedMatches();
    app = createApp();

    const signup = async (email, name) =>
      (await request(app).post('/api/auth/signup').send({ email, password: 'Password123!', name })).body;
    userA = await signup('pusha@example.com', 'Push A');
    userB = await signup('pushb@example.com', 'Push B');
  });

  afterAll(async () => {
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    await disconnectDb();
    if (mongod) await mongod.stop();
  });

  it('rejects SSRF / disallowed endpoints strictly', () => {
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc123')).toBe(true);
    expect(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc')).toBe(true);
    expect(isAllowedPushEndpoint('https://web.push.apple.com/QABCD')).toBe(true);
    expect(isAllowedPushEndpoint('https://wns2-par02p.notify.windows.com/w/?token=xyz')).toBe(true);

    // Disallowed schemes, IP literals, userinfo, non-443 ports, internal/arbitrary hosts.
    expect(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://127.0.0.1/push')).toBe(false);
    expect(isAllowedPushEndpoint('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedPushEndpoint('https://localhost/push')).toBe(false);
    expect(isAllowedPushEndpoint('https://user:pass@fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com:8443/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://evil.example/push')).toBe(false);
    expect(isAllowedPushEndpoint('not-a-url')).toBe(false);
  });

  it('enforces auth (401), match existence (404), ownership (403), SSRF check (400), no secret leak, stale 410 cleanup, and rate limit (429)', async () => {
    const keyRes = await request(app).get('/api/push/vapid-public-key');
    expect(keyRes.status).toBe(200);
    expect(keyRes.body.enabled).toBe(true);
    expect(keyRes.body.publicKey).toBe(process.env.VAPID_PUBLIC_KEY);

    const activeSub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/active-token-1',
      keys: { p256dh: 'p'.repeat(24), auth: 'a'.repeat(12) },
      matchId: 'demo'
    };
    const staleSub = {
      endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/stale-410',
      keys: { p256dh: 'q'.repeat(24), auth: 'b'.repeat(12) },
      matchId: 'demo'
    };

    // Unauthenticated subscribe / unsubscribe -> 401
    expect((await request(app).post('/api/push/subscribe').send(activeSub)).status).toBe(401);
    expect((await request(app).post('/api/push/unsubscribe').send({ endpoint: activeSub.endpoint })).status).toBe(401);

    // Invalid endpoint host -> 400
    expect(
      (
        await request(app)
          .post('/api/push/subscribe')
          .set('Authorization', `Bearer ${userA.token}`)
          .send({ endpoint: 'https://127.0.0.1/internal', keys: activeSub.keys })
      ).status
    ).toBe(400);

    // Unknown match -> 404
    expect(
      (
        await request(app)
          .post('/api/push/subscribe')
          .set('Authorization', `Bearer ${userA.token}`)
          .send({ ...activeSub, matchId: 'unknown-match' })
      ).status
    ).toBe(404);

    // Valid subscribe returns safe shape (never echoes endpoint or keys).
    const subResA = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${userA.token}`)
      .send(activeSub);
    expect(subResA.status).toBe(201);
    expect(subResA.body).toEqual({ subscribed: true, matchId: 'demo' });
    expect(JSON.stringify(subResA.body)).not.toContain('fcm.googleapis.com');
    expect(JSON.stringify(subResA.body)).not.toContain('p256dh');

    // Cross-user overwrite & unsubscribe -> 403
    expect(
      (
        await request(app)
          .post('/api/push/subscribe')
          .set('Authorization', `Bearer ${userB.token}`)
          .send(activeSub)
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/push/unsubscribe')
          .set('Authorization', `Bearer ${userB.token}`)
          .send({ endpoint: activeSub.endpoint })
      ).status
    ).toBe(403);

    // User A can subscribe a stale endpoint; wicket send removes stale 410 & notifies active.
    expect(
      (
        await request(app)
          .post('/api/push/subscribe')
          .set('Authorization', `Bearer ${userA.token}`)
          .send(staleSub)
      ).status
    ).toBe(201);

    const sentPayloads = [];
    const mockWebPush = {
      setVapidDetails: () => {},
      async sendNotification(sub, payload) {
        if (sub.endpoint.includes('stale-410')) {
          const err = new Error('Subscription gone');
          err.statusCode = 410;
          throw err;
        }
        sentPayloads.push(JSON.parse(payload));
      }
    };

    const wicketRes = await sendWicketPushNotifications({
      matchId: 'demo',
      ball: { seq: 2, over: 0, ballInOver: 2, batter: 'Aarav', bowler: 'Sandeep', wicket: true, wicketKind: 'bowled' },
      webpushImpl: mockWebPush
    });
    expect(wicketRes).toEqual({ sent: 1, removed: 1 });
    expect(sentPayloads[0].title).toBe('WICKET!');
    expect(await PushSubscription.countDocuments({ matchId: 'demo' })).toBe(1);

    // Owner unsubscribe succeeds.
    const unsub = await request(app)
      .post('/api/push/unsubscribe')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({ endpoint: activeSub.endpoint });
    expect(unsub.status).toBe(200);
    expect(unsub.body).toEqual({ unsubscribed: true, removed: true });

    // Rate limit (10/min/user) triggers 429 on rapid subscription abuse.
    const statuses = [];
    for (let i = 0; i < 12; i++) {
      const r = await request(app)
        .post('/api/push/subscribe')
        .set('Authorization', `Bearer ${userB.token}`)
        .send({
          endpoint: `https://fcm.googleapis.com/fcm/send/spam-token-${i}`,
          keys: activeSub.keys,
          matchId: 'demo'
        });
      statuses.push(r.status);
    }
    expect(statuses).toContain(429);
  });
});

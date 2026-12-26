import mongoose from 'mongoose';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { resetConfigCache } from '../src/config.js';
import * as connectMod from '../src/db/connect.js';
import { generateCommentaryLine } from '../src/services/commentary.js';
import { runModerationPipeline } from '../src/services/moderation.js';

describe('Outage simulation tests (MongoDB & LLM)', () => {
  it('returns 503 on GET /api/health when MongoDB ping fails (simulated outage)', async () => {
    process.env.NODE_ENV = 'test';
    process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/outage-test';
    process.env.JWT_SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
    resetConfigCache();

    const spy = vi.spyOn(connectMod, 'checkDbHealth').mockResolvedValue(false);
    try {
      const app = createApp();
      const res = await request(app).get('/api/health');
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ status: 'error' });
    } finally {
      spy.mockRestore();
    }
  });

  it('returns clean 500 JSON without leaking stack traces when DB query throws in production', async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevAdminPw = process.env.ADMIN_PASSWORD;
    process.env.NODE_ENV = 'production';
    process.env.ADMIN_PASSWORD = 'ValidStrongProdPassword!99';
    process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/outage-test';
    process.env.JWT_SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
    resetConfigCache();

    const origFind = mongoose.Model.find;
    mongoose.Model.find = () => {
      throw new Error('ECONNREFUSED MongoDB secret host');
    };
    try {
      const app = createApp({ serveStatic: false });
      const res = await request(app).get('/api/matches');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Internal server error' });
      expect(JSON.stringify(res.body)).not.toContain('secret host');
      expect(JSON.stringify(res.body)).not.toContain('stack');
    } finally {
      mongoose.Model.find = origFind;
      process.env.NODE_ENV = prevEnv;
      if (prevAdminPw === undefined) delete process.env.ADMIN_PASSWORD;
      else process.env.ADMIN_PASSWORD = prevAdminPw;
      resetConfigCache();
    }
  });

  it('LLM outage degrades gracefully for commentary and respects chat fail-safe modes', async () => {
    const ball = { seq: 1, over: 0, ballInOver: 1, batter: 'Aarav', bowler: 'Sandeep', runsBat: 4, extras: 0, wicket: false };
    const comm = await generateCommentaryLine({
      ball,
      lang: 'en',
      provider: async () => {
        throw new Error('LLM provider completely down');
      }
    });
    expect(comm.source).toBe('template');
    expect(comm.text).toMatch(/FOUR/i);

    const modLocalFallback = await runModerationPipeline('Good cover drive!', {
      failMode: 'local_fallback',
      aiModerator: async () => {
        throw new Error('503 down');
      }
    });
    expect(modLocalFallback.allowed).toBe(true);
    expect(modLocalFallback.stage).toBe('ai_fallback_allow');

    const modFailClosed = await runModerationPipeline('Good cover drive!', {
      failMode: 'closed',
      aiModerator: async () => {
        throw new Error('503 down');
      }
    });
    expect(modFailClosed.allowed).toBe(false);
    expect(modFailClosed.stage).toBe('ai_fail_closed');
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { resetConfigCache } from '../src/config.js';

describe('Production static serving & SPA fallback', () => {
  let app;
  let tempDistDir;
  let emptyDistDir;

  beforeAll(() => {
    process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/unused-spa-test';
    process.env.JWT_SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
    resetConfigCache();

    // Use a self-contained temp fixture so this test is deterministic on clean
    // checkouts even before `client/dist` has been built (e.g., CI ordering).
    tempDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-spa-dist-'));
    fs.writeFileSync(
      path.join(tempDistDir, 'index.html'),
      '<!doctype html><html><head><title>Krikbuzz Live</title></head><body><div id="root"></div></body></html>',
      'utf8'
    );
    emptyDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-spa-empty-'));

    app = createApp({ serveStatic: true, clientDistDir: tempDistDir });
  });

  afterAll(() => {
    if (tempDistDir) fs.rmSync(tempDistDir, { recursive: true, force: true });
    if (emptyDistDir) fs.rmSync(emptyDistDir, { recursive: true, force: true });
  });

  it('serves index.html for root and client-side routes', async () => {
    const rootRes = await request(app).get('/');
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers['content-type']).toMatch(/text\/html/);
    expect(rootRes.text).toContain('Krikbuzz Live');

    const routeRes = await request(app).get('/match/demo');
    expect(routeRes.status).toBe(200);
    expect(routeRes.headers['content-type']).toMatch(/text\/html/);
    expect(routeRes.text).toContain('Krikbuzz Live');
  });

  it('does NOT intercept /api/* routes', async () => {
    const apiRes = await request(app).get('/api/does-not-exist');
    expect(apiRes.status).toBe(404);
    expect(apiRes.headers['content-type']).toMatch(/application\/json/);
    expect(apiRes.body).toEqual({ error: 'Not found' });
  });

  it('does NOT intercept /ws routes', async () => {
    const wsRes = await request(app).get('/ws');
    expect(wsRes.status).toBe(404);
    expect(wsRes.text).not.toContain('<div id="root">');

    const wsSubRes = await request(app).get('/ws/check');
    expect(wsSubRes.status).toBe(404);
    expect(wsSubRes.text).not.toContain('<div id="root">');
  });

  it('returns 404 (not fake 200) when client build index.html is missing', async () => {
    const missingApp = createApp({ serveStatic: true, clientDistDir: emptyDistDir });
    const res = await request(missingApp).get('/');
    expect(res.status).toBe(404);
  });
});

describe('CORS hardening (no credentials, strict allow-list)', () => {
  it('allows configured Fly origin and no-Origin CLI calls without credentials, rejects unknown origins', async () => {
    process.env.CORS_ORIGIN = 'https://krikbuzz-live-karuppasamy.fly.dev';
    resetConfigCache();
    const corsApp = createApp({ serveStatic: false });

    const flyRes = await request(corsApp)
      .get('/api/unknown-for-cors')
      .set('Origin', 'https://krikbuzz-live-karuppasamy.fly.dev');
    expect(flyRes.headers['access-control-allow-origin']).toBe(
      'https://krikbuzz-live-karuppasamy.fly.dev'
    );
    expect(flyRes.headers['access-control-allow-credentials']).toBeUndefined();

    const badRes = await request(corsApp)
      .get('/api/unknown-for-cors')
      .set('Origin', 'https://evil.example.com');
    expect(badRes.headers['access-control-allow-origin']).toBeUndefined();

    const cliRes = await request(corsApp).get('/api/unknown-for-cors');
    expect(cliRes.status).toBe(404);
    expect(cliRes.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('never sets Access-Control-Allow-Credentials even when CORS_ORIGIN=*', async () => {
    process.env.CORS_ORIGIN = '*';
    resetConfigCache();
    const wildApp = createApp({ serveStatic: false });

    const res = await request(wildApp)
      .get('/api/unknown-for-cors')
      .set('Origin', 'https://any.example.com');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });
});

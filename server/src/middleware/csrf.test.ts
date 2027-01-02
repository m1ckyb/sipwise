import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { csrfProtection } from './csrf.js';

describe('CSRF Protection Middleware', () => {
  const originalOrigins = process.env.ALLOWED_ORIGINS;
  const originalEnv = process.env.NODE_ENV;

  beforeEach(() => {
    process.env.ALLOWED_ORIGINS = 'https://sipwise.example.com/';
    process.env.NODE_ENV = 'production';
  });

  afterEach(() => {
    process.env.ALLOWED_ORIGINS = originalOrigins;
    process.env.NODE_ENV = originalEnv;
  });

  it('normalizes trailing slashes in ALLOWED_ORIGINS', async () => {
    const app = new Hono();
    app.use('*', csrfProtection);
    app.post('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test', {
      method: 'POST',
      headers: { Origin: 'https://sipwise.example.com' },
    });
    expect(res.status).toBe(200);
  });

  it('rejects untrusted origins', async () => {
    const app = new Hono();
    app.use('*', csrfProtection);
    app.post('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test', {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(res.status).toBe(403);
  });
});

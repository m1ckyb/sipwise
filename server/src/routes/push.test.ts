import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono, type Context, type Next } from 'hono';
import pushRoutes from './push.js';
import { db } from '../db.js';

vi.mock('../db.js', () => ({
  db: { query: vi.fn() },
}));
vi.mock('../middleware/auth.js', () => ({
  authMiddleware: async (c: Context, next: Next) => {
    c.set('userId', 'mock-user-id');
    await next();
  },
}));
vi.mock('../middleware/rateLimit.js', () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, count: 1, max: 30, remaining: 29, resetAt: Date.now() + 60000 }),
}));

const VALID_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/test-token-123';
const app = new Hono();
app.route('/api/v1/push-subscriptions', pushRoutes);

describe('Push Subscription Routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('GET /api/v1/push-subscriptions/check?endpoint=... checks subscription safely', async () => {
    (db.query as import('vitest').Mock).mockResolvedValueOnce({ rows: [{ endpoint: VALID_ENDPOINT }] });
    const res = await app.request(`/api/v1/push-subscriptions/check?endpoint=${encodeURIComponent(VALID_ENDPOINT)}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.synced).toBe(true);
  });

  it('POST /api/v1/push-subscriptions rejects SSRF internal endpoints', async () => {
    const res = await app.request('/api/v1/push-subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'http://127.0.0.1:3000/api/metrics',
        subscription: {
          endpoint: 'http://127.0.0.1:3000/api/metrics',
          keys: { p256dh: 'abc', auth: 'def' },
        },
      }),
    });
    expect(res.status).toBe(400);
  });

  it('POST /api/v1/push-subscriptions rejects mismatched endpoint vs subscription.endpoint', async () => {
    const res = await app.request('/api/v1/push-subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: VALID_ENDPOINT,
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/other-token',
          keys: { p256dh: 'abc', auth: 'def' },
        },
      }),
    });
    expect(res.status).toBe(400);
  });

  it('POST /api/v1/push-subscriptions saves valid allowlisted HTTPS endpoint', async () => {
    (db.query as import('vitest').Mock)
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] });
    const res = await app.request('/api/v1/push-subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: VALID_ENDPOINT,
        subscription: {
          endpoint: VALID_ENDPOINT,
          keys: { p256dh: 'abc', auth: 'def' },
        },
      }),
    });
    expect(res.status).toBe(200);
  });

  it('DELETE /api/v1/push-subscriptions?endpoint=... deletes subscription', async () => {
    (db.query as import('vitest').Mock).mockResolvedValueOnce({ rows: [] });
    const res = await app.request(`/api/v1/push-subscriptions?endpoint=${encodeURIComponent(VALID_ENDPOINT)}`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
  });
});

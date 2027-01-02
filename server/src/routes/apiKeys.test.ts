import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono, type Context, type Next } from 'hono';
import apiKeysRoutes from './apiKeys.js';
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
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, count: 1, max: 20, remaining: 19, resetAt: Date.now() + 60000 }),
}));
vi.mock('../utils/audit.js', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

const app = new Hono();
app.route('/api/v1/keys', apiKeysRoutes);

describe('API Key Routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('GET /api/v1/keys - lists keys', async () => {
    (db.query as import('vitest').Mock).mockResolvedValueOnce({ rows: [{ id: 'test-id', name: 'Test Key' }] });
    const res = await app.request('/api/v1/keys');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.keys).toHaveLength(1);
  });

  it('POST /api/v1/keys - returns 400 on malformed JSON', async () => {
    const res = await app.request('/api/v1/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json',
    });
    expect(res.status).toBe(400);
  });

  it('POST /api/v1/keys - creates a new key under limit', async () => {
    (db.query as import('vitest').Mock)
      .mockResolvedValueOnce({ rows: [{ cnt: 1 }] })
      .mockResolvedValueOnce({ rows: [{ id: '33333333-3333-4333-8333-333333333333', name: 'Home Assistant', key_prefix: 'sw_12345', created_at: new Date().toISOString() }] });

    const res = await app.request('/api/v1/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Home Assistant' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.key).toMatch(/^sw_/);
  });

  it('DELETE /api/v1/keys/:id - deletes in a single RETURNING query', async () => {
    const keyId = '33333333-3333-4333-8333-333333333333';
    (db.query as import('vitest').Mock).mockResolvedValueOnce({ rows: [{ id: keyId, name: 'HA' }] });
    const res = await app.request(`/api/v1/keys/${keyId}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect((db.query as import('vitest').Mock)).toHaveBeenCalledTimes(1);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono, type Context, type Next } from 'hono';
import dataRoutes from './data.js';
import { db } from '../db.js';
import { encryptData } from '../utils/crypto.js';

vi.mock('../db.js', () => ({
  db: { query: vi.fn() },
}));
vi.mock('../middleware/auth.js', () => ({
  authMiddleware: async (c: Context, next: Next) => {
    c.set('userId', '11111111-1111-4111-8111-111111111111');
    await next();
  },
}));
vi.mock('../middleware/rateLimit.js', () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, count: 1, max: 60, remaining: 59, resetAt: Date.now() + 60000 }),
}));

const USER_ID = '11111111-1111-4111-8111-111111111111';
const app = new Hono();
app.route('/api/v1/data', dataRoutes);

describe('Data Routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('GET /api/v1/data - decrypts and returns user data', async () => {
    const profile = { weight: 80, gender: 'male', metabolismRate: 0.015, displayUnit: '%', height: 180, age: 30 };
    const drinks = [{ id: '22222222-2222-4222-8222-222222222222', timestamp: Date.now(), volume: 375, abv: 5 }];
    (db.query as import('vitest').Mock).mockResolvedValueOnce({
      rows: [{
        profile: encryptData(profile, USER_ID, 'profile'),
        drinks: encryptData(drinks, USER_ID, 'drinks'),
        presets: encryptData([], USER_ID, 'presets'),
        is_sober: false,
        updated_at: new Date().toISOString(),
      }],
    });

    const res = await app.request('/api/v1/data');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.profile.weight).toBe(80);
    expect(body.drinks).toHaveLength(1);
  });

  it('GET /api/v1/data - returns 422 on tampered ciphertext', async () => {
    (db.query as import('vitest').Mock).mockResolvedValueOnce({
      rows: [{
        profile: { v: 2, iv: '00'.repeat(12), tag: 'ff'.repeat(16), encryptedData: 'deadbeef' },
        drinks: null,
        presets: null,
      }],
    });

    const res = await app.request('/api/v1/data');
    expect(res.status).toBe(422);
  });

  it('PUT /api/v1/data - returns 400 on malformed JSON', async () => {
    const res = await app.request('/api/v1/data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    expect(res.status).toBe(400);
  });

  it('PUT /api/v1/data - computes is_sober server-side even when omitted by client', async () => {
    (db.query as import('vitest').Mock).mockResolvedValueOnce({ rows: [] });
    const res = await app.request('/api/v1/data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        profile: { weight: 80, gender: 'male', metabolismRate: 0.015, displayUnit: '%', height: 180, age: 30, absorptionModel: 'physiological' },
        drinks: [{ id: '22222222-2222-4222-8222-222222222222', timestamp: Date.now(), volume: 500, abv: 5 }],
      }),
    });
    expect(res.status).toBe(200);
    const params = (db.query as import('vitest').Mock).mock.calls[0][1];
    expect(params[4]).toBe(false); // is_sober must be false right after drinking even in physiological mode
  });
});

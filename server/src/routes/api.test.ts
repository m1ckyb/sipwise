import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

process.env.JWT_SECRET = 'test_jwt_secret_minimum_32_chars_long!!';

vi.mock('../db.js', () => ({
  db: { query: vi.fn(), connect: vi.fn() },
}));
vi.mock('../middleware/rateLimit.js', () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, count: 1, max: 60, remaining: 59, resetAt: Date.now() + 60000 }),
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
}));
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import apiRoutes from './api.js';
import { db } from '../db.js';
import { encryptData } from '../utils/crypto.js';

const mockDb = db as unknown as { query: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn> };
const USER_ID = '66666666-6666-4666-8666-666666666666';
const KEY_ID = '77777777-7777-4777-8777-777777777777';

function buildApp() {
  const app = new Hono();
  app.route('/api/v1/bac', apiRoutes);
  return app;
}

describe('External BAC API Routes (/api/v1/bac)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects requests without a valid API key (401)', async () => {
    const app = buildApp();
    const res = await app.request('/api/v1/bac');
    expect(res.status).toBe(401);
  });

  it('GET /api/v1/bac returns decrypted BAC status and rate-limit headers', async () => {
    const profile = { weight: 80, gender: 'male', metabolismRate: 0.015, displayUnit: '%', height: 180, age: 30 };
    const drinks = [{ id: '88888888-8888-4888-8888-888888888888', timestamp: Date.now(), volume: 500, abv: 5, name: 'Beer' }];

    mockDb.query
      .mockResolvedValueOnce({ rows: [{ id: KEY_ID, user_id: USER_ID }] }) // key lookup
      .mockResolvedValueOnce({ rows: [] }) // last_used_at update
      .mockResolvedValueOnce({
        rows: [{
          profile: encryptData(profile, USER_ID, 'profile'),
          drinks: encryptData(drinks, USER_ID, 'drinks'),
        }],
      });

    const app = buildApp();
    const res = await app.request('/api/v1/bac', {
      headers: { 'x-api-key': 'sw_test_key' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-RateLimit-Limit')).toBe('60');
    const body = await res.json();
    expect(body.current_bac).toBeGreaterThan(0.03);
    expect(body.is_sober).toBe(false);
    expect(body.unit).toBe('%');
  });

  it('POST /api/v1/bac executes inside a transaction with FOR UPDATE and per-user idempotency', async () => {
    const profile = { weight: 80, gender: 'male', metabolismRate: 0.015, displayUnit: '%', height: 180, age: 30, absorptionModel: 'physiological' };

    mockDb.query
      .mockResolvedValueOnce({ rows: [{ id: KEY_ID, user_id: USER_ID }] }) // key lookup
      .mockResolvedValueOnce({ rows: [] }); // last_used_at update

    const clientQuery = vi.fn()
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ key: 'idem-1' }] }) // INSERT idempotency key
      .mockResolvedValueOnce({
        rows: [{
          drinks: encryptData([], USER_ID, 'drinks'),
          profile: encryptData(profile, USER_ID, 'profile'),
        }],
      }) // SELECT ... FOR UPDATE
      .mockResolvedValueOnce({ rows: [] }) // UPDATE sipwise_user_data
      .mockResolvedValueOnce({ rows: [] }) // UPDATE idempotency response_body
      .mockResolvedValueOnce({ rows: [] }); // COMMIT
    const clientRelease = vi.fn();
    mockDb.connect.mockResolvedValueOnce({ query: clientQuery, release: clientRelease });

    const app = buildApp();
    const res = await app.request('/api/v1/bac', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'sw_test_key',
        'x-idempotency-key': 'idem-1',
      },
      body: JSON.stringify({ action: 'add_drink', volume: 500, abv: 5, name: 'IPA' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.is_sober).toBe(false); // physiological mode must NOT report sober immediately
    expect(body.added_drink.name).toBe('IPA');
    expect(body.unit).toBe('%');
    expect(clientQuery).toHaveBeenCalledWith('BEGIN');
    expect(clientQuery).toHaveBeenCalledWith('COMMIT');
    expect(clientRelease).toHaveBeenCalled();
  });

  it('POST /api/v1/bac replays cached response on duplicate idempotency key', async () => {
    const cached = { current_bac: 0.034, is_sober: false };
    mockDb.query
      .mockResolvedValueOnce({ rows: [{ id: KEY_ID, user_id: USER_ID }] })
      .mockResolvedValueOnce({ rows: [] });

    const clientQuery = vi.fn()
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // ON CONFLICT DO NOTHING
      .mockResolvedValueOnce({ rows: [{ response_body: cached }] }) // SELECT cached response
      .mockResolvedValueOnce({ rows: [] }); // COMMIT
    mockDb.connect.mockResolvedValueOnce({ query: clientQuery, release: vi.fn() });

    const app = buildApp();
    const res = await app.request('/api/v1/bac', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'sw_test_key',
        'x-idempotency-key': 'idem-1',
      },
      body: JSON.stringify({ action: 'add_drink', volume: 500, abv: 5 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(cached);
  });
});

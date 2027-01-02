import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

process.env.JWT_SECRET = 'test_jwt_secret_minimum_32_chars_long!!';

vi.mock('../db.js', () => ({
  db: { query: vi.fn() },
}));
vi.mock('../middleware/rateLimit.js', () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, count: 1, max: 30, remaining: 29, resetAt: Date.now() + 60000 }),
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
}));

import logsRoutes from './logs.js';
import { db } from '../db.js';
import { signAccessToken } from '../middleware/auth.js';

const app = new Hono();
app.route('/api/v1/logs', logsRoutes);

describe('Logs Routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('accepts null stack_trace and context and redacts PII inside nested context strings', async () => {
    (db.query as import('vitest').Mock).mockResolvedValueOnce({ rows: [] });
    const res = await app.request('/api/v1/logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        error_message: 'Failed for user@example.com with Bearer secret123',
        stack_trace: null,
        source: 'frontend',
        context: { note: 'Contact alice@example.com', token: 'abc' },
      }),
    });
    expect(res.status).toBe(200);
    const params = (db.query as import('vitest').Mock).mock.calls[0][1];
    expect(params[1]).toContain('[REDACTED_EMAIL]');
    expect(params[1]).toContain('Bearer [REDACTED]');
    expect(params[4]).toContain('[REDACTED_EMAIL]');
    expect(params[4]).toContain('[REDACTED]');
  });

  it('extracts user_id from HttpOnly access_token cookie', async () => {
    const token = signAccessToken({ sub: '44444444-4444-4444-8444-444444444444', email: 'a@b.com' });
    (db.query as import('vitest').Mock)
      .mockResolvedValueOnce({ rows: [] }) // blacklist check
      .mockResolvedValueOnce({ rows: [] }); // insert

    const res = await app.request('/api/v1/logs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `access_token=${token}`,
      },
      body: JSON.stringify({ error_message: 'Boom', stack_trace: null, context: null }),
    });
    expect(res.status).toBe(200);
    const insertParams = (db.query as import('vitest').Mock).mock.calls[1][1];
    expect(insertParams[0]).toBe('44444444-4444-4444-8444-444444444444');
  });
});

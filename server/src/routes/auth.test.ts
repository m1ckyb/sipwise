/**
 * Integration tests for /api/v1/auth routes.
 * DB and dependencies are mocked so no real database is needed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

process.env.JWT_SECRET = 'test_jwt_secret_minimum_32_chars_long!!';
process.env.BCRYPT_ROUNDS = '4';

vi.mock('../db.js', () => ({
  db: { query: vi.fn(), connect: vi.fn() },
}));
vi.mock('../middleware/rateLimit.js', () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, count: 1, max: 60, remaining: 59, resetAt: Date.now() + 60000 }),
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
}));
vi.mock('../utils/audit.js', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import authRoutes from './auth.js';
import { db } from '../db.js';
import { checkRateLimit } from '../middleware/rateLimit.js';

const mockDb = db as unknown as { query: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn> };
const mockRateLimit = checkRateLimit as ReturnType<typeof vi.fn>;

function buildApp() {
  const app = new Hono();
  app.route('/api/v1/auth', authRoutes);
  return app;
}

function jsonReq(app: Hono, method: string, path: string, body?: unknown, headers?: Record<string, string>) {
  return app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }));
}

const VALID_EMAIL = 'test@example.com';
const VALID_PASSWORD = 'Password1';
const USER_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

describe('POST /api/v1/auth/signup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRateLimit.mockResolvedValue({ allowed: true, count: 1, max: 10, remaining: 9, resetAt: Date.now() + 60000 });
  });

  it('returns 200 and auth cookies on successful signup', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: USER_ID, email: VALID_EMAIL }] });

    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/signup', {
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    const cookies = res.headers.get('set-cookie');
    expect(cookies).toMatch(/access_token=/);
    expect(cookies).toMatch(/refresh_token=/);
    expect(body.user.email).toBe(VALID_EMAIL);
  });

  it('returns 409 when email already exists', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [{ id: USER_ID }] });
    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/signup', {
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
    });
    expect(res.status).toBe(409);
  });

  it('returns 409 on concurrent duplicate signup (PG 23505)', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));
    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/signup', {
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
    });
    expect(res.status).toBe(409);
  });

  it('returns 400 when password exceeds 72 UTF-8 bytes', async () => {
    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/signup', {
      email: VALID_EMAIL,
      password: 'A1' + 'a'.repeat(75),
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 on invalid email format', async () => {
    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/signup', {
      email: 'not-an-email',
      password: VALID_PASSWORD,
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 when password is too weak (no uppercase)', async () => {
    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/signup', {
      email: VALID_EMAIL,
      password: 'nouppercase1',
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 when password is too weak (no digit)', async () => {
    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/signup', {
      email: VALID_EMAIL,
      password: 'NoDigitHere',
    });
    expect(res.status).toBe(400);
  });

  it('returns 429 when rate limit is exceeded', async () => {
    mockRateLimit.mockResolvedValue({ allowed: false, count: 11, max: 10, remaining: 0, resetAt: Date.now() + 60000 });
    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/signup', {
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
    });
    expect(res.status).toBe(429);
  });
});

describe('POST /api/v1/auth/login', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRateLimit.mockResolvedValue({ allowed: true, count: 1, max: 15, remaining: 14, resetAt: Date.now() + 60000 });
  });

  it('returns 200 and auth cookies on successful login', async () => {
    const bcrypt = await import('bcryptjs');
    const hash = await bcrypt.hash(VALID_PASSWORD, 4);

    mockDb.query.mockResolvedValueOnce({
      rows: [{ id: USER_ID, email: VALID_EMAIL, password_hash: hash }],
    });

    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/login', {
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
    });

    expect(res.status).toBe(200);
    const cookies = res.headers.get('set-cookie');
    expect(cookies).toMatch(/access_token=/);
    expect(cookies).toMatch(/refresh_token=/);
  });

  it('returns 401 for wrong password', async () => {
    const bcrypt = await import('bcryptjs');
    const hash = await bcrypt.hash('CorrectPass1', 4);
    mockDb.query.mockResolvedValueOnce({
      rows: [{ id: USER_ID, email: VALID_EMAIL, password_hash: hash }],
    });

    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/login', {
      email: VALID_EMAIL,
      password: 'WrongPass1',
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 for unknown email', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [] });
    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/login', {
      email: 'unknown@example.com',
      password: VALID_PASSWORD,
    });
    expect(res.status).toBe(401);
  });

  it('returns 429 when rate limited', async () => {
    mockRateLimit.mockResolvedValue({ allowed: false, count: 16, max: 15, remaining: 0, resetAt: Date.now() + 60000 });
    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/login', {
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
    });
    expect(res.status).toBe(429);
  });
});

describe('POST /api/v1/auth/refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRateLimit.mockResolvedValue({ allowed: true, count: 1, max: 30, remaining: 29, resetAt: Date.now() + 60000 });
  });

  it('rejects refresh token when user account was deleted', async () => {
    const { signRefreshToken } = await import('../middleware/auth.js');
    const token = signRefreshToken({ sub: USER_ID, email: VALID_EMAIL });

    mockDb.query
      .mockResolvedValueOnce({ rows: [{ token_hash: 'abc' }] }) // blacklist insert succeeds
      .mockResolvedValueOnce({ rows: [] }); // user no longer exists

    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/refresh', undefined, {
      Cookie: `refresh_token=${token}`,
    });
    expect(res.status).toBe(401);
  });

  it('rejects access token presented as refresh token', async () => {
    const { signAccessToken } = await import('../middleware/auth.js');
    const token = signAccessToken({ sub: USER_ID, email: VALID_EMAIL });

    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/refresh', undefined, {
      Cookie: `refresh_token=${token}`,
    });
    expect(res.status).toBe(401);
  });
});

describe('GET /api/v1/auth/me & DELETE /api/v1/auth/me', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns user data with a valid JWT', async () => {
    const { signAccessToken } = await import('../middleware/auth.js');
    const token = signAccessToken({ sub: USER_ID, email: VALID_EMAIL });

    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: USER_ID, email: VALID_EMAIL }] });

    const app = buildApp();
    const res = await jsonReq(app, 'GET', '/api/v1/auth/me', undefined, {
      Authorization: `Bearer ${token}`,
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.user.email).toBe(VALID_EMAIL);
  });

  it('deletes account atomically inside a DB transaction', async () => {
    const { signAccessToken } = await import('../middleware/auth.js');
    const token = signAccessToken({ sub: USER_ID, email: VALID_EMAIL });

    const clientQuery = vi.fn().mockResolvedValue({ rows: [] });
    const clientRelease = vi.fn();
    mockDb.connect.mockResolvedValueOnce({ query: clientQuery, release: clientRelease });
    mockDb.query
      .mockResolvedValueOnce({ rows: [] }) // authMiddleware blacklist check
      .mockResolvedValueOnce({ rows: [] }); // blacklistRawToken

    const app = buildApp();
    const res = await jsonReq(app, 'DELETE', '/api/v1/auth/me', undefined, {
      Authorization: `Bearer ${token}`,
    });
    expect(res.status).toBe(200);
    expect(clientQuery).toHaveBeenCalledWith('BEGIN');
    expect(clientQuery).toHaveBeenCalledWith('COMMIT');
    expect(clientRelease).toHaveBeenCalled();
  });
});

describe('POST /api/v1/auth/logout', () => {
  beforeEach(() => vi.clearAllMocks());

  it('blacklists hashed token and returns success', async () => {
    const { signAccessToken } = await import('../middleware/auth.js');
    const token = signAccessToken({ sub: USER_ID, email: VALID_EMAIL });

    mockDb.query.mockResolvedValueOnce({ rows: [] }); // INSERT into blacklist

    const app = buildApp();
    const res = await jsonReq(app, 'POST', '/api/v1/auth/logout', undefined, {
      Authorization: `Bearer ${token}`,
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    const blacklistCall = mockDb.query.mock.calls.find((call) =>
      typeof call[0] === 'string' && call[0].includes('sipwise_token_blacklist'),
    );
    expect(blacklistCall).toBeDefined();
    expect(blacklistCall![1][0]).toHaveLength(64);
  });

  it('returns 200 with no Authorization header (idempotent)', async () => {
    const app = buildApp();
    const res = await app.fetch(new Request('http://localhost/api/v1/auth/logout', { method: 'POST' }));
    expect(res.status).toBe(200);
  });
});

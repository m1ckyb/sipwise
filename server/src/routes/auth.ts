import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { z } from 'zod';
import { db } from '../db.js';
import { signAccessToken, signRefreshToken, authMiddleware, verifyToken, hashToken } from '../middleware/auth.js';
import { checkRateLimit, getClientIp } from '../middleware/rateLimit.js';
import { logAuditEvent } from '../utils/audit.js';
import { logger } from '../utils/logger.js';
import type { Env } from '../types.js';

const rawRounds = parseInt(process.env.BCRYPT_ROUNDS || '12', 10);
const minRounds = process.env.NODE_ENV === 'test' ? 4 : 10;
const BCRYPT_ROUNDS = Number.isFinite(rawRounds)
  ? Math.min(Math.max(rawRounds, minRounds), 14)
  : 12;

// Precomputed dummy hash with matching cost to eliminate login timing side-channel
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('SipWiseTimingDummy!1', BCRYPT_ROUNDS);

const SignupSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must be at most 128 characters')
    .refine((p) => Buffer.byteLength(p, 'utf8') <= 72, 'Password must be at most 72 bytes')
    .regex(/[A-Z]/, 'Password must include at least one uppercase letter')
    .regex(/[a-z]/, 'Password must include at least one lowercase letter')
    .regex(/[0-9]/, 'Password must include at least one digit'),
});

const LoginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1, 'Password is required').max(128),
});

const auth = new Hono<Env>();

function isSecureCookie(): boolean {
  return process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging';
}

function setAuthCookies(c: Parameters<typeof setCookie>[0], accessToken: string, refreshToken: string) {
  const secure = isSecureCookie();
  setCookie(c, 'access_token', accessToken, {
    httpOnly: true,
    secure,
    sameSite: 'strict',
    maxAge: 15 * 60,
    path: '/',
  });
  setCookie(c, 'refresh_token', refreshToken, {
    httpOnly: true,
    secure,
    sameSite: 'strict',
    maxAge: 7 * 24 * 60 * 60,
    path: '/',
  });
}

function clearAuthCookies(c: Parameters<typeof deleteCookie>[0]) {
  const secure = isSecureCookie();
  const opts = { path: '/', httpOnly: true, secure, sameSite: 'strict' as const };
  deleteCookie(c, 'access_token', opts);
  deleteCookie(c, 'refresh_token', opts);
}

async function blacklistRawToken(token: string): Promise<string | null> {
  try {
    const decoded = verifyToken(token);
    const expMs = (decoded.exp ?? Math.floor(Date.now() / 1000) + 900) * 1000;
    const tokenHash = hashToken(token);
    await db.query(
      'INSERT INTO sipwise_token_blacklist (token_hash, expires_at) VALUES ($1, $2) ON CONFLICT (token_hash) DO NOTHING',
      [tokenHash, new Date(expMs).toISOString()],
    );
    return decoded.sub;
  } catch {
    return null;
  }
}

function emailKeyHash(email: string): string {
  return crypto.createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 16);
}

auth.post('/signup', async (c) => {
  const ip = getClientIp(c);
  const rateLimitResult = await checkRateLimit(`rate_limit_signup:${ip}`, 10, 60);
  if (!rateLimitResult.allowed) {
    c.header('X-RateLimit-Limit', rateLimitResult.max.toString());
    c.header('X-RateLimit-Remaining', rateLimitResult.remaining.toString());
    c.header('Retry-After', Math.ceil(Math.max(0, rateLimitResult.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many signup attempts. Please try again later.' }, 429);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = SignupSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }
  const { email, password } = parsed.data;
  const normalizedEmail = email.toLowerCase();

  const existing = await db.query('SELECT id FROM sipwise_users WHERE email = $1', [normalizedEmail]);
  if (existing.rows.length > 0) {
    return c.json({ error: 'An account with this email already exists' }, 409);
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

  let user: { id: string; email: string };
  try {
    // Single atomic CTE query creating user and user_data in one statement
    const { rows } = await db.query(
      `WITH new_user AS (
         INSERT INTO sipwise_users (email, password_hash) VALUES ($1, $2)
         RETURNING id, email
       ),
       new_data AS (
         INSERT INTO sipwise_user_data (id, profile, drinks, presets, is_sober)
         SELECT id, NULL, NULL, NULL, true FROM new_user
       )
       SELECT id, email FROM new_user`,
      [normalizedEmail, passwordHash],
    );
    user = rows[0];
  } catch (err: unknown) {
    const pgCode = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
    if (pgCode === '23505') {
      return c.json({ error: 'An account with this email already exists' }, 409);
    }
    throw err;
  }

  await logAuditEvent(user.id, 'signup', { emailHash: emailKeyHash(user.email) }, ip !== 'anon' ? ip : undefined);

  const accessToken = signAccessToken({ sub: user.id, email: user.email });
  const refreshToken = signRefreshToken({ sub: user.id, email: user.email });
  setAuthCookies(c, accessToken, refreshToken);

  return c.json({ user: { id: user.id, email: user.email } });
});

auth.post('/login', async (c) => {
  const ip = getClientIp(c);
  const rateLimitResult = await checkRateLimit(`rate_limit_login:${ip}`, 15, 60);
  if (!rateLimitResult.allowed) {
    c.header('X-RateLimit-Limit', rateLimitResult.max.toString());
    c.header('X-RateLimit-Remaining', rateLimitResult.remaining.toString());
    c.header('Retry-After', Math.ceil(Math.max(0, rateLimitResult.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many login attempts. Please try again later.' }, 429);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = LoginSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }
  const { email, password } = parsed.data;
  const normalizedEmail = email.toLowerCase();
  const hashedEmail = emailKeyHash(normalizedEmail);

  // Per-account rate limit to defend against distributed credential stuffing
  const emailRateLimit = await checkRateLimit(`rate_limit_login_email:${hashedEmail}`, 10, 60);
  if (!emailRateLimit.allowed) {
    c.header('X-RateLimit-Limit', emailRateLimit.max.toString());
    c.header('X-RateLimit-Remaining', emailRateLimit.remaining.toString());
    c.header('Retry-After', Math.ceil(Math.max(0, emailRateLimit.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many login attempts for this account. Please try again later.' }, 429);
  }

  const { rows } = await db.query(
    'SELECT id, email, password_hash FROM sipwise_users WHERE email = $1',
    [normalizedEmail],
  );
  const user = rows[0];

  // Always execute bcrypt.compare to prevent timing-based user enumeration
  const passwordValid = await bcrypt.compare(password, user?.password_hash ?? DUMMY_PASSWORD_HASH);
  if (!user || !passwordValid) {
    logger.warn({ emailHash: hashedEmail }, 'Failed login attempt');
    return c.json({ error: 'Invalid email or password' }, 401);
  }

  await logAuditEvent(user.id, 'login', { emailHash: hashedEmail }, ip !== 'anon' ? ip : undefined);

  const accessToken = signAccessToken({ sub: user.id, email: user.email });
  const refreshToken = signRefreshToken({ sub: user.id, email: user.email });
  setAuthCookies(c, accessToken, refreshToken);

  return c.json({ user: { id: user.id, email: user.email } });
});

auth.post('/refresh', async (c) => {
  const ip = getClientIp(c);
  const rateLimitResult = await checkRateLimit(`rate_limit_refresh:${ip}`, 30, 60);
  if (!rateLimitResult.allowed) {
    c.header('X-RateLimit-Limit', rateLimitResult.max.toString());
    c.header('X-RateLimit-Remaining', rateLimitResult.remaining.toString());
    c.header('Retry-After', Math.ceil(Math.max(0, rateLimitResult.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many refresh attempts. Please try again later.' }, 429);
  }

  const refreshToken = getCookie(c, 'refresh_token');
  if (!refreshToken) {
    return c.json({ error: 'No refresh token provided' }, 401);
  }

  try {
    const payload = verifyToken(refreshToken);
    if (payload.type !== 'refresh') {
      return c.json({ error: 'Invalid refresh token type' }, 401);
    }

    const tokenHash = hashToken(refreshToken);
    const expiresAt = new Date((payload.exp ?? Math.floor(Date.now() / 1000) + 7 * 86400) * 1000);

    // Atomically revoke the refresh token; if already present, reject replay
    const { rows } = await db.query(
      'INSERT INTO sipwise_token_blacklist (token_hash, expires_at) VALUES ($1, $2) ON CONFLICT (token_hash) DO NOTHING RETURNING token_hash',
      [tokenHash, expiresAt.toISOString()],
    );
    if (rows.length === 0) {
      logger.warn({ userId: payload.sub }, 'Refresh token replay attempt detected');
      clearAuthCookies(c);
      return c.json({ error: 'Refresh token is revoked' }, 401);
    }

    // Verify account still exists (prevents indefinite rotation after account deletion)
    const { rows: userRows } = await db.query(
      'SELECT id, email FROM sipwise_users WHERE id = $1',
      [payload.sub],
    );
    if (userRows.length === 0) {
      clearAuthCookies(c);
      return c.json({ error: 'Account no longer exists' }, 401);
    }

    const newAccessToken = signAccessToken({ sub: userRows[0].id, email: userRows[0].email });
    const newRefreshToken = signRefreshToken({ sub: userRows[0].id, email: userRows[0].email });
    setAuthCookies(c, newAccessToken, newRefreshToken);

    return c.json({ success: true });
  } catch {
    return c.json({ error: 'Invalid or expired refresh token' }, 401);
  }
});

auth.get('/me', authMiddleware, async (c) => {
  const userId = c.get('userId') as string;
  const { rows } = await db.query('SELECT id, email FROM sipwise_users WHERE id = $1', [userId]);
  if (rows.length === 0) return c.json({ error: 'User not found' }, 404);
  return c.json({ user: rows[0] });
});

auth.post('/logout', async (c) => {
  let accessToken = getCookie(c, 'access_token');
  const authHeader = c.req.header('Authorization');
  if (!accessToken && authHeader?.startsWith('Bearer ')) {
    accessToken = authHeader.slice(7);
  }

  const refreshToken = getCookie(c, 'refresh_token');

  let userId: string | null = null;
  if (accessToken) userId = (await blacklistRawToken(accessToken)) ?? userId;
  if (refreshToken) userId = (await blacklistRawToken(refreshToken)) ?? userId;

  if (userId) {
    const ip = getClientIp(c);
    await logAuditEvent(userId, 'logout', {}, ip !== 'anon' ? ip : undefined);
  }

  clearAuthCookies(c);
  return c.json({ success: true });
});

auth.delete('/me', authMiddleware, async (c) => {
  const userId = c.get('userId') as string;

  // Atomically delete PII-bearing logs/audit rows and user record in a single transaction
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM sipwise_audit_trail WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM sipwise_error_logs WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM sipwise_users WHERE id = $1', [userId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  let accessToken = getCookie(c, 'access_token');
  const authHeader = c.req.header('Authorization');
  if (!accessToken && authHeader?.startsWith('Bearer ')) {
    accessToken = authHeader.slice(7);
  }
  const refreshToken = getCookie(c, 'refresh_token');
  if (accessToken) await blacklistRawToken(accessToken);
  if (refreshToken) await blacklistRawToken(refreshToken);

  clearAuthCookies(c);
  return c.json({ success: true, message: 'All user data has been permanently deleted.' });
});

export default auth;

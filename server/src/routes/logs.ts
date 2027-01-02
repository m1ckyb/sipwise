import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import { db } from '../db.js';
import { verifyToken, hashToken } from '../middleware/auth.js';
import { checkRateLimit, getClientIp } from '../middleware/rateLimit.js';
import type { Env } from '../types.js';

const MAX_CONTEXT_BYTES = 8192;

const LogSchema = z.object({
  error_message: z.string().min(1).max(500, 'Error message exceeds max length'),
  stack_trace: z.string().max(4096, 'Stack trace exceeds max length').nullish(),
  source: z.string().max(50, 'Source name exceeds max length').nullish(),
  context: z.record(z.string(), z.unknown()).nullish(),
});

const logs = new Hono<Env>();

function sanitizeString(str: string): string {
  return str
    .replace(/bearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/(password|token|key|secret|auth|credential|email)["'\s]*[:=]["'\s]*([^\s"',;]+)/gi, '$1="[REDACTED]"')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]');
}

function sanitizeObject(obj: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof obj === 'string') return sanitizeString(obj);
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj.slice(0, 50).map((item) => sanitizeObject(item, depth + 1));
  }
  const sanitized: Record<string, unknown> = {};
  const entries = Object.entries(obj).slice(0, 50);
  for (const [key, value] of entries) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const lowerKey = key.toLowerCase();
    if (
      lowerKey.includes('password') ||
      lowerKey.includes('token') ||
      lowerKey.includes('key') ||
      lowerKey.includes('auth') ||
      lowerKey.includes('secret') ||
      lowerKey.includes('credential') ||
      lowerKey.includes('email')
    ) {
      sanitized[key] = '[REDACTED]';
    } else if (typeof value === 'string') {
      sanitized[key] = sanitizeString(value);
    } else if (typeof value === 'object' && value !== null) {
      sanitized[key] = sanitizeObject(value, depth + 1);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

logs.post('/', async (c) => {
  const ip = getClientIp(c);
  const rateLimitResult = await checkRateLimit(`rate_limit_logs:${ip}`, 30, 60);
  if (!rateLimitResult.allowed) {
    c.header('X-RateLimit-Limit', rateLimitResult.max.toString());
    c.header('X-RateLimit-Remaining', rateLimitResult.remaining.toString());
    c.header('Retry-After', Math.ceil(Math.max(0, rateLimitResult.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many log submissions. Rate limit exceeded.' }, 429);
  }

  let token = getCookie(c, 'access_token');
  const authHeader = c.req.header('Authorization');
  if (!token && authHeader?.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  }

  let userId: string | null = null;
  if (token) {
    try {
      const payload = verifyToken(token);
      if (payload.type === 'access') {
        const tokenHash = hashToken(token);
        const { rows } = await db.query(
          'SELECT 1 FROM sipwise_token_blacklist WHERE token_hash = $1',
          [tokenHash],
        );
        if (rows.length === 0) {
          userId = payload.sub;
        }
      }
    } catch {
      // Token invalid — still allow anonymous error logs
    }
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = LogSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }
  const { error_message, stack_trace, source, context } = parsed.data;

  const sanitizedMessage = sanitizeString(error_message);
  const sanitizedStackTrace = stack_trace ? sanitizeString(stack_trace) : null;
  let serializedContext: string | null = null;
  if (context) {
    const sanitizedContext = sanitizeObject(context);
    const jsonStr = JSON.stringify(sanitizedContext);
    if (Buffer.byteLength(jsonStr, 'utf8') > MAX_CONTEXT_BYTES) {
      serializedContext = JSON.stringify({ truncated: true, preview: jsonStr.slice(0, 1024) });
    } else {
      serializedContext = jsonStr;
    }
  }

  try {
    await db.query(
      'INSERT INTO sipwise_error_logs (user_id, error_message, stack_trace, source, context) VALUES ($1, $2, $3, $4, $5)',
      [userId, sanitizedMessage, sanitizedStackTrace, source ?? 'frontend', serializedContext],
    );
  } catch (err: unknown) {
    // Handle deleted-user FK violation gracefully by retrying as anonymous log
    const pgCode = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
    if (pgCode === '23503' && userId !== null) {
      await db.query(
        'INSERT INTO sipwise_error_logs (user_id, error_message, stack_trace, source, context) VALUES (NULL, $1, $2, $3, $4)',
        [sanitizedMessage, sanitizedStackTrace, source ?? 'frontend', serializedContext],
      );
    } else {
      throw err;
    }
  }

  return c.json({ success: true });
});

export default logs;

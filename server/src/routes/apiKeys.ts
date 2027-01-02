import { Hono } from 'hono';
import crypto from 'node:crypto';
import { z } from 'zod';
import { db } from '../db.js';
import { authMiddleware } from '../middleware/auth.js';
import { checkRateLimit } from '../middleware/rateLimit.js';
import { logAuditEvent } from '../utils/audit.js';
import type { Env } from '../types.js';

const MAX_KEYS_PER_USER = 20;

const CreateKeySchema = z.object({
  name: z.string().trim().min(1, 'API key name is required').max(100),
});

const apiKeys = new Hono<Env>();
apiKeys.use('*', authMiddleware);

apiKeys.get('/', async (c) => {
  const userId = c.get('userId') as string;
  const { rows } = await db.query(
    'SELECT id, name, key_prefix, created_at, last_used_at FROM sipwise_api_keys WHERE user_id = $1 ORDER BY created_at DESC',
    [userId],
  );
  return c.json({ keys: rows });
});

apiKeys.post('/', async (c) => {
  const userId = c.get('userId') as string;
  const rl = await checkRateLimit(`rate_limit_keys:${userId}`, 20, 60);
  if (!rl.allowed) {
    c.header('Retry-After', Math.ceil(Math.max(0, rl.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many API key creation requests. Please try again later.' }, 429);
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = CreateKeySchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }
  const { name } = parsed.data;

  const { rows: countRows } = await db.query(
    'SELECT COUNT(*)::int AS cnt FROM sipwise_api_keys WHERE user_id = $1',
    [userId],
  );
  if ((countRows[0]?.cnt ?? 0) >= MAX_KEYS_PER_USER) {
    return c.json({ error: `Maximum of ${MAX_KEYS_PER_USER} API keys per account reached` }, 400);
  }

  const rawKey = `sw_${crypto.randomBytes(32).toString('hex')}`;
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const keyPrefix = rawKey.slice(0, 8);

  const { rows } = await db.query(
    'INSERT INTO sipwise_api_keys (user_id, name, key_hash, key_prefix) VALUES ($1, $2, $3, $4) RETURNING id, name, key_prefix, created_at',
    [userId, name, keyHash, keyPrefix],
  );

  await logAuditEvent(userId, 'api_key_created', { name, key_id: rows[0].id });

  return c.json({ key: rawKey, record: rows[0] });
});

apiKeys.delete('/:id', async (c) => {
  const userId = c.get('userId') as string;
  const keyId = c.req.param('id');

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(keyId)) {
    return c.json({ error: 'Invalid ID format' }, 400);
  }

  const { rows } = await db.query(
    'DELETE FROM sipwise_api_keys WHERE id = $1 AND user_id = $2 RETURNING id, name',
    [keyId, userId],
  );

  if (rows.length > 0) {
    await logAuditEvent(userId, 'api_key_deleted', { key_id: keyId, name: rows[0].name });
  }

  return c.json({ success: true });
});

export default apiKeys;

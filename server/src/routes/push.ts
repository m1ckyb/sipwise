import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db.js';
import { authMiddleware } from '../middleware/auth.js';
import { checkRateLimit } from '../middleware/rateLimit.js';
import { isValidPushEndpoint } from '../utils/pushValidation.js';
import type { Env } from '../types.js';

const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;

const PushSubscriptionSchema = z.object({
  endpoint: z.string().refine(isValidPushEndpoint, 'Invalid or unsupported push endpoint URL'),
  subscription: z.object({
    endpoint: z.string().refine(isValidPushEndpoint, 'Invalid or unsupported subscription endpoint URL'),
    expirationTime: z.number().nullable().optional(),
    keys: z.object({
      p256dh: z.string().min(1).max(256),
      auth: z.string().min(1).max(128),
    }),
  }),
}).refine((val) => val.endpoint === val.subscription.endpoint, {
  message: 'Endpoint mismatch between top-level endpoint and subscription.endpoint',
});

const push = new Hono<Env>();
push.use('*', authMiddleware);

// Query-param check endpoint (proxy-safe — avoids %2F in URL path segments)
push.get('/check', async (c) => {
  const userId = c.get('userId') as string;
  const endpoint = c.req.query('endpoint');
  if (!endpoint) {
    return c.json({ error: 'Missing endpoint query parameter' }, 400);
  }
  const { rows } = await db.query(
    'SELECT endpoint FROM sipwise_push_subscriptions WHERE endpoint = $1 AND user_id = $2',
    [endpoint, userId],
  );
  return c.json({ synced: rows.length > 0 });
});

// Legacy path-param check endpoint (kept for backward compatibility)
push.get('/check/:endpoint', async (c) => {
  const userId = c.get('userId') as string;
  const endpoint = c.req.param('endpoint');
  const { rows } = await db.query(
    'SELECT endpoint FROM sipwise_push_subscriptions WHERE endpoint = $1 AND user_id = $2',
    [endpoint, userId],
  );
  return c.json({ synced: rows.length > 0 });
});

push.post('/', async (c) => {
  const userId = c.get('userId') as string;
  const rl = await checkRateLimit(`rate_limit_push:${userId}`, 30, 60);
  if (!rl.allowed) {
    c.header('Retry-After', Math.ceil(Math.max(0, rl.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many push subscription requests. Please try again later.' }, 429);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const parsed = PushSubscriptionSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }
  const { endpoint, subscription } = parsed.data;

  // Enforce per-user subscription cap to prevent cron fan-out DoS
  const { rows: countRows } = await db.query(
    'SELECT COUNT(*)::int AS cnt FROM sipwise_push_subscriptions WHERE user_id = $1 AND endpoint <> $2',
    [userId, endpoint],
  );
  if ((countRows[0]?.cnt ?? 0) >= MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
    return c.json({ error: `Maximum of ${MAX_PUSH_SUBSCRIPTIONS_PER_USER} push subscriptions per account reached` }, 400);
  }

  const result = await db.query(
    `INSERT INTO sipwise_push_subscriptions (endpoint, user_id, subscription, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (endpoint) DO UPDATE SET
       subscription = EXCLUDED.subscription,
       updated_at = now()
     WHERE sipwise_push_subscriptions.user_id = EXCLUDED.user_id`,
    [endpoint, userId, JSON.stringify(subscription)],
  );

  if (result.rowCount === 0) {
    return c.json({ error: 'This push subscription endpoint is registered to another account. Please unsubscribe and re-subscribe.' }, 409);
  }

  return c.json({ success: true });
});

// Query-param delete endpoint (proxy-safe)
push.delete('/', async (c) => {
  const userId = c.get('userId') as string;
  const endpoint = c.req.query('endpoint');
  if (!endpoint) {
    return c.json({ error: 'Missing endpoint query parameter' }, 400);
  }
  await db.query(
    'DELETE FROM sipwise_push_subscriptions WHERE endpoint = $1 AND user_id = $2',
    [endpoint, userId],
  );
  return c.json({ success: true });
});

// Legacy path-param delete endpoint
push.delete('/:endpoint', async (c) => {
  const userId = c.get('userId') as string;
  const endpoint = c.req.param('endpoint');
  await db.query(
    'DELETE FROM sipwise_push_subscriptions WHERE endpoint = $1 AND user_id = $2',
    [endpoint, userId],
  );
  return c.json({ success: true });
});

export default push;

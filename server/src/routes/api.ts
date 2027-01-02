import { Hono } from 'hono';
import crypto from 'node:crypto';
import { z } from 'zod';
import { db } from '../db.js';
import { checkRateLimit, getClientIp } from '../middleware/rateLimit.js';
import { encryptData, decryptData, DecryptionError } from '../utils/crypto.js';
import {
  calculateBAC,
  calculateTimeToZero,
  estimateCalories,
  isUserSober,
  normalizeTimestamp,
  type Drink,
  type Profile,
} from '../utils/bac.js';
import { logger } from '../utils/logger.js';
import type { Env } from '../types.js';

const api = new Hono<Env>();

async function authenticateApiKey(c: Request): Promise<{ userId: string; keyId: string } | null> {
  const apiKey = c.headers.get('x-api-key');
  if (!apiKey) return null;

  const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex');

  const { rows } = await db.query(
    'SELECT id, user_id FROM sipwise_api_keys WHERE key_hash = $1',
    [keyHash],
  );
  if (rows.length === 0) return null;

  db.query('UPDATE sipwise_api_keys SET last_used_at = now() WHERE id = $1', [rows[0].id])
    .catch((err) => {
      logger.warn({ err, keyId: rows[0].id }, 'Failed to update api key last_used_at');
    });

  return { userId: rows[0].user_id, keyId: rows[0].id };
}

function normalizeDrinkList(drinks: Drink[]): (Drink & { timestamp: number })[] {
  const out: (Drink & { timestamp: number })[] = [];
  for (const d of drinks) {
    const ts = normalizeTimestamp(d.timestamp);
    if (ts === null) continue;
    out.push({ ...d, timestamp: ts });
  }
  return out;
}

api.get('/', async (c) => {
  const ip = getClientIp(c);
  const ipRateLimit = await checkRateLimit(`rate_limit_api_ip:${ip}`, 60, 60);
  if (!ipRateLimit.allowed) {
    c.header('X-RateLimit-Limit', ipRateLimit.max.toString());
    c.header('X-RateLimit-Remaining', ipRateLimit.remaining.toString());
    c.header('Retry-After', Math.ceil(Math.max(0, ipRateLimit.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many API requests. Rate limit exceeded (60 req/min per IP).' }, 429);
  }

  const auth = await authenticateApiKey(c.req.raw);
  if (!auth) {
    return c.json({ error: 'Invalid API key' }, 401);
  }

  const rateLimitResult = await checkRateLimit(`rate_limit:${auth.userId}`);
  c.header('X-RateLimit-Limit', rateLimitResult.max.toString());
  c.header('X-RateLimit-Remaining', rateLimitResult.remaining.toString());
  if (!rateLimitResult.allowed) {
    c.header('Retry-After', Math.ceil(Math.max(0, rateLimitResult.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many requests. Rate limit exceeded (60 req/min).' }, 429);
  }

  const { rows } = await db.query(
    'SELECT profile, drinks FROM sipwise_user_data WHERE id = $1',
    [auth.userId],
  );
  if (rows.length === 0) {
    return c.json({ error: 'User data not found' }, 404);
  }

  let profile: Profile | null;
  let drinks: Drink[];
  try {
    profile = decryptData(rows[0].profile, auth.userId, 'profile') as Profile | null;
    drinks = (decryptData(rows[0].drinks, auth.userId, 'drinks') as Drink[]) || [];
  } catch (err) {
    if (err instanceof DecryptionError) {
      return c.json({ error: 'Data decryption failed. Please contact support.' }, 422);
    }
    throw err;
  }
  if (!profile) {
    return c.json({ error: 'Profile not initialized. Please complete setup in frontend first.' }, 400);
  }

  const now = Date.now();
  const parsedDrinks = normalizeDrinkList(drinks);

  const currentBac = calculateBAC(parsedDrinks, profile, now);
  const timeToZero = calculateTimeToZero(parsedDrinks, profile, now);
  const isSober = isUserSober(parsedDrinks, profile, now);

  parsedDrinks.sort((a, b) => b.timestamp - a.timestamp);
  const recentDrinks24h = parsedDrinks.filter((d) => (now - d.timestamp) < 24 * 3_600_000);

  const url = new URL(c.req.url);
  const limitParam = url.searchParams.get('limit');
  const parsedLimit = parseInt(limitParam || '50', 10);
  const limit = Math.min(Math.max(Number.isNaN(parsedLimit) ? 50 : parsedLimit, 1), 200);

  return c.json({
    current_bac: parseFloat(currentBac.toFixed(4)),
    time_to_zero_hours: parseFloat(timeToZero.toFixed(2)),
    is_sober: isSober,
    recent_drinks_24h_count: recentDrinks24h.length,
    last_drink_time: parsedDrinks.length > 0 ? new Date(parsedDrinks[0].timestamp).toISOString() : null,
    unit: profile.displayUnit || '%',
    app_mode: profile.appMode || 'normal',
    inventory: profile.inventory || [],
    drinks: parsedDrinks.slice(0, limit).map((d) => ({
      ...d,
      calories: d.calories ?? estimateCalories(d.volume, d.abv),
      timestamp_iso: new Date(d.timestamp).toISOString(),
    })),
  });
});

const AddDrinkSchema = z.object({
  action: z.literal('add_drink'),
  volume: z.number().positive('Volume must be positive').max(10000, 'Volume cannot exceed 10000ml'),
  abv: z.number().min(0).max(100, 'ABV must be 0-100'),
  name: z.string().trim().max(200).optional(),
  timestamp: z.union([
    z.string().refine((s) => Number.isFinite(Date.parse(s)), 'Invalid timestamp'),
    z.number().positive().finite(),
  ]).optional(),
  calories: z.number().nonnegative().optional(),
});

api.post('/', async (c) => {
  const ip = getClientIp(c);
  const ipRateLimit = await checkRateLimit(`rate_limit_api_ip:${ip}`, 60, 60);
  if (!ipRateLimit.allowed) {
    c.header('X-RateLimit-Limit', ipRateLimit.max.toString());
    c.header('X-RateLimit-Remaining', ipRateLimit.remaining.toString());
    c.header('Retry-After', Math.ceil(Math.max(0, ipRateLimit.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many API requests. Rate limit exceeded (60 req/min per IP).' }, 429);
  }

  const auth = await authenticateApiKey(c.req.raw);
  if (!auth) {
    return c.json({ error: 'Invalid API key' }, 401);
  }

  const rateLimitResult = await checkRateLimit(`rate_limit:${auth.userId}`);
  c.header('X-RateLimit-Limit', rateLimitResult.max.toString());
  c.header('X-RateLimit-Remaining', rateLimitResult.remaining.toString());
  if (!rateLimitResult.allowed) {
    c.header('Retry-After', Math.ceil(Math.max(0, rateLimitResult.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many requests. Rate limit exceeded (60 req/min).' }, 429);
  }

  const rawIdempotencyKey = c.req.header('x-idempotency-key')?.trim();
  if (rawIdempotencyKey && rawIdempotencyKey.length > 128) {
    return c.json({ error: 'x-idempotency-key exceeds max length (128)' }, 400);
  }
  const idempotencyKey = rawIdempotencyKey || null;

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const parsed = AddDrinkSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }
  const body = parsed.data;

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Atomic per-user idempotency reservation inside the same transaction
    if (idempotencyKey) {
      const ins = await client.query(
        `INSERT INTO sipwise_idempotency_keys (user_id, key)
         VALUES ($1, $2)
         ON CONFLICT (user_id, key) DO NOTHING
         RETURNING key`,
        [auth.userId, idempotencyKey],
      );
      if (ins.rowCount === 0) {
        const { rows: existing } = await client.query(
          'SELECT response_body FROM sipwise_idempotency_keys WHERE user_id = $1 AND key = $2',
          [auth.userId, idempotencyKey],
        );
        await client.query('COMMIT');
        if (existing.length > 0 && existing[0].response_body) {
          return c.json(existing[0].response_body, 200);
        }
        return c.json({ error: 'Duplicate request is currently being processed' }, 409);
      }
    }

    // Row-level lock prevents lost-update race on concurrent drink logs
    const { rows } = await client.query(
      'SELECT drinks, profile FROM sipwise_user_data WHERE id = $1 FOR UPDATE',
      [auth.userId],
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return c.json({ error: 'User data not found' }, 404);
    }

    let drinks: Drink[];
    let profile: Profile | null;
    try {
      drinks = (decryptData(rows[0].drinks, auth.userId, 'drinks') as Drink[]) || [];
      profile = decryptData(rows[0].profile, auth.userId, 'profile') as Profile | null;
    } catch (err) {
      await client.query('ROLLBACK');
      if (err instanceof DecryptionError) {
        return c.json({ error: 'Data decryption failed. Please contact support.' }, 422);
      }
      throw err;
    }

    if (!profile) {
      await client.query('ROLLBACK');
      return c.json({ error: 'Profile not initialized. Please complete setup in frontend first.' }, 400);
    }

    const now = Date.now();
    const normalizedDrinks = normalizeDrinkList(drinks);

    const parsedTs = body.timestamp !== undefined
      ? (typeof body.timestamp === 'number' ? body.timestamp : Date.parse(body.timestamp))
      : now;

    const newDrink: Drink & { timestamp: number } = {
      id: crypto.randomUUID(),
      timestamp: parsedTs,
      volume: body.volume,
      abv: body.abv,
      name: body.name || 'API Drink',
      calories: body.calories,
    };

    normalizedDrinks.push(newDrink);

    const encryptedDrinks = encryptData(normalizedDrinks, auth.userId, 'drinks');
    const currentBac = calculateBAC(normalizedDrinks, profile, now);
    const timeToZero = calculateTimeToZero(normalizedDrinks, profile, now);
    const isSober = isUserSober(normalizedDrinks, profile, now);

    await client.query(
      'UPDATE sipwise_user_data SET drinks = $1, is_sober = $2, updated_at = now() WHERE id = $3',
      [encryptedDrinks ? JSON.stringify(encryptedDrinks) : null, isSober, auth.userId],
    );

    const sortedNewest = [...normalizedDrinks].sort((a, b) => b.timestamp - a.timestamp);
    const responsePayload = {
      current_bac: parseFloat(currentBac.toFixed(4)),
      time_to_zero_hours: parseFloat(timeToZero.toFixed(2)),
      is_sober: isSober,
      recent_drinks_24h_count: normalizedDrinks.filter((d) => (now - d.timestamp) < 24 * 3_600_000).length,
      last_drink_time: sortedNewest.length > 0 ? new Date(sortedNewest[0].timestamp).toISOString() : null,
      unit: profile.displayUnit || '%',
      app_mode: profile.appMode || 'normal',
      inventory: profile.inventory || [],
      added_drink: {
        ...newDrink,
        calories: newDrink.calories ?? estimateCalories(newDrink.volume, newDrink.abv),
        timestamp_iso: new Date(newDrink.timestamp).toISOString(),
      },
      drinks: sortedNewest.slice(0, 50).map((d) => ({
        ...d,
        calories: d.calories ?? estimateCalories(d.volume, d.abv),
        timestamp_iso: new Date(d.timestamp).toISOString(),
      })),
    };

    if (idempotencyKey) {
      await client.query(
        'UPDATE sipwise_idempotency_keys SET response_body = $1 WHERE user_id = $2 AND key = $3',
        [JSON.stringify(responsePayload), auth.userId, idempotencyKey],
      );
    }

    await client.query('COMMIT');
    return c.json(responsePayload);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
});

export default api;

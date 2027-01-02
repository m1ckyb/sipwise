import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db.js';
import { authMiddleware } from '../middleware/auth.js';
import { checkRateLimit } from '../middleware/rateLimit.js';
import { encryptData, decryptData, DecryptionError } from '../utils/crypto.js';
import { isUserSober, type Drink, type Profile } from '../utils/bac.js';
import type { Env } from '../types.js';

const InventoryItemSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(200),
  abv: z.number().min(0).max(100),
  type: z.enum(['container', 'individual']),
  unitVolume: z.number().positive(),
  quantity: z.number().nonnegative(),
  remainingVolume: z.number().nonnegative(),
  calories: z.number().nonnegative().optional(),
  bottles: z.array(z.number().positive()).max(500).optional(),
  activeContainerVolume: z.number().positive().optional(),
});

const ProfileSchema = z.object({
  weight: z.number().positive().max(500),
  gender: z.enum(['male', 'female']),
  metabolismRate: z.number().positive().max(0.5),
  displayUnit: z.enum(['%', '‰']),
  height: z.number().positive().max(300),
  age: z.number().positive().max(150),
  absorptionModel: z.enum(['instant', 'physiological']).optional(),
  appMode: z.enum(['normal', 'inventory']).optional(),
  quickDrink: z.object({
    name: z.string().min(1).max(200),
    volume: z.number().positive().max(10000),
    abv: z.number().min(0).max(100),
    calories: z.number().nonnegative().optional(),
  }).optional(),
  inventory: z.array(InventoryItemSchema).max(200).optional(),
  shotSize: z.number().positive().max(500).optional(),
});

const DrinkSchema = z.object({
  id: z.string().uuid(),
  timestamp: z.number().positive(),
  volume: z.number().positive().max(10000),
  abv: z.number().min(0).max(100),
  name: z.string().max(200).optional(),
  calories: z.number().nonnegative().optional(),
  inventoryItemId: z.string().uuid().optional(),
});

const PresetSchema = z.object({
  name: z.string().min(1).max(200),
  volume: z.number().positive().max(10000),
  abv: z.number().min(0).max(100),
  calories: z.number().nonnegative().optional(),
});

const PutDataSchema = z.object({
  profile: ProfileSchema.optional(),
  drinks: z.array(DrinkSchema).max(5000).optional(),
  presets: z.array(PresetSchema).max(200).optional(),
  is_sober: z.boolean().optional(),
});

const data = new Hono<Env>();
data.use('*', authMiddleware);

data.get('/', async (c) => {
  const userId = c.get('userId') as string;
  const rl = await checkRateLimit(`rate_limit_data_get:${userId}`, 120, 60);
  if (!rl.allowed) {
    c.header('Retry-After', Math.ceil(Math.max(0, rl.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many requests. Please slow down.' }, 429);
  }

  const { rows } = await db.query(
    'SELECT profile, drinks, presets, is_sober, updated_at FROM sipwise_user_data WHERE id = $1',
    [userId],
  );
  if (rows.length === 0) return c.json({ error: 'No data found' }, 404);

  try {
    const decryptedData = {
      profile: decryptData(rows[0].profile, userId, 'profile'),
      drinks: decryptData(rows[0].drinks, userId, 'drinks'),
      presets: decryptData(rows[0].presets, userId, 'presets'),
      is_sober: rows[0].is_sober,
      updated_at: rows[0].updated_at,
    };
    return c.json(decryptedData);
  } catch (err) {
    if (err instanceof DecryptionError) {
      return c.json({
        error: 'Your data could not be decrypted. This may be caused by a server configuration change. Please contact support — your data is still stored safely.',
        code: 'DECRYPTION_FAILED',
      }, 422);
    }
    throw err;
  }
});

data.put('/', async (c) => {
  const userId = c.get('userId') as string;
  const rl = await checkRateLimit(`rate_limit_data_put:${userId}`, 60, 60);
  if (!rl.allowed) {
    c.header('Retry-After', Math.ceil(Math.max(0, rl.resetAt - Date.now()) / 1000).toString());
    return c.json({ error: 'Too many sync requests. Please slow down.' }, 429);
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = PutDataSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }
  const body = parsed.data;

  // Authoritatively compute is_sober server-side whenever profile & drinks are provided
  let computedIsSober: boolean | null = body.is_sober ?? null;
  if (body.profile && body.drinks) {
    computedIsSober = isUserSober(body.drinks as Drink[], body.profile as Profile);
  }

  const encryptedProfile = body.profile !== undefined ? encryptData(body.profile, userId, 'profile') : undefined;
  const encryptedDrinks = body.drinks !== undefined ? encryptData(body.drinks, userId, 'drinks') : undefined;
  const encryptedPresets = body.presets !== undefined ? encryptData(body.presets, userId, 'presets') : undefined;

  await db.query(
    `INSERT INTO sipwise_user_data (id, profile, drinks, presets, is_sober, updated_at)
     VALUES ($1, $2, $3, $4, COALESCE($5, true), now())
     ON CONFLICT (id) DO UPDATE SET
       profile = COALESCE(EXCLUDED.profile, sipwise_user_data.profile),
       drinks = COALESCE(EXCLUDED.drinks, sipwise_user_data.drinks),
       presets = COALESCE(EXCLUDED.presets, sipwise_user_data.presets),
       is_sober = COALESCE($5, sipwise_user_data.is_sober),
       updated_at = now()`,
    [
      userId,
      encryptedProfile ? JSON.stringify(encryptedProfile) : null,
      encryptedDrinks ? JSON.stringify(encryptedDrinks) : null,
      encryptedPresets ? JSON.stringify(encryptedPresets) : null,
      computedIsSober,
    ],
  );

  return c.json({ success: true });
});

export default data;

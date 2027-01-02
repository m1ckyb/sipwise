import {
  DEFAULT_AGE_YEARS,
  DEFAULT_DISPLAY_UNIT,
  DEFAULT_HEIGHT_CM,
  DEFAULT_METABOLISM_RATE,
  DEFAULT_WEIGHT_KG,
  normalizeTimestamp,
  type Drink,
  type InventoryItem,
  type Profile,
} from './bac';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type DrinkPreset = Omit<Drink, 'id' | 'timestamp'>;

export const DEFAULT_PROFILE: Profile = {
  weight: DEFAULT_WEIGHT_KG,
  gender: 'male',
  metabolismRate: DEFAULT_METABOLISM_RATE,
  displayUnit: DEFAULT_DISPLAY_UNIT,
  height: DEFAULT_HEIGHT_CM,
  age: DEFAULT_AGE_YEARS,
};

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function clampFinite(val: unknown, min: number, max: number, fallback: number): number {
  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(num, min), max);
}

function sanitizeString(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim().slice(0, maxLen);
  return trimmed.length > 0 ? trimmed : undefined;
}

export function sanitizeInventoryItem(raw: unknown): InventoryItem | null {
  if (!isPlainRecord(raw)) return null;
  const name = sanitizeString(raw.name, 200);
  if (!name) return null;

  const type = raw.type === 'individual' ? 'individual' : raw.type === 'container' ? 'container' : null;
  if (!type) return null;

  const unitVolume = Number(raw.unitVolume);
  if (!Number.isFinite(unitVolume) || unitVolume <= 0 || unitVolume > 10000) return null;

  const abv = clampFinite(raw.abv, 0, 100, -1);
  if (abv < 0) return null;

  const quantity = Math.max(0, Math.floor(clampFinite(raw.quantity, 0, 500, 0)));
  const activeContainerVolume =
    typeof raw.activeContainerVolume === 'number' && Number.isFinite(raw.activeContainerVolume) && raw.activeContainerVolume > 0 && raw.activeContainerVolume <= 10000
      ? raw.activeContainerVolume
      : unitVolume;

  const remainingVolume = clampFinite(raw.remainingVolume, 0, Math.max(unitVolume, activeContainerVolume), 0);

  const id = typeof raw.id === 'string' && UUID_RE.test(raw.id) ? raw.id : crypto.randomUUID();
  const calories =
    typeof raw.calories === 'number' && Number.isFinite(raw.calories) && raw.calories >= 0
      ? Math.min(raw.calories, 50000)
      : undefined;

  let bottles: number[] | undefined;
  if (Array.isArray(raw.bottles)) {
    bottles = raw.bottles
      .map((b) => Number(b))
      .filter((b) => Number.isFinite(b) && b > 0 && b <= 10000)
      .slice(0, 500);
  }

  return {
    id,
    name,
    abv,
    type,
    unitVolume,
    quantity: bottles ? bottles.length : quantity,
    remainingVolume,
    ...(calories !== undefined ? { calories } : {}),
    ...(bottles !== undefined ? { bottles } : {}),
    activeContainerVolume,
  };
}

export function sanitizeInventoryList(raw: unknown): InventoryItem[] {
  if (!Array.isArray(raw)) return [];
  const items: InventoryItem[] = [];
  for (const entry of raw.slice(0, 200)) {
    const clean = sanitizeInventoryItem(entry);
    if (clean) items.push(clean);
  }
  return items;
}

export function sanitizeProfile(raw: unknown): Profile | null {
  if (!isPlainRecord(raw)) return null;

  const weight = Number(raw.weight);
  const height = Number(raw.height);
  const age = Number(raw.age);
  const metabolismRate = Number(raw.metabolismRate);

  if (!Number.isFinite(weight) || weight < 20 || weight > 400) return null;
  if (raw.gender !== 'male' && raw.gender !== 'female') return null;
  if (!Number.isFinite(height) || height < 50 || height > 300) return null;
  if (!Number.isFinite(age) || age < 1 || age > 130) return null;
  if (!Number.isFinite(metabolismRate) || metabolismRate < 0.005 || metabolismRate > 0.04) {
    // Allow slightly broader legacy range when clamping safely into valid bounds
    if (!Number.isFinite(metabolismRate) || metabolismRate < 0.001 || metabolismRate > 0.5) return null;
  }

  const clean: Profile = {
    weight,
    gender: raw.gender,
    height,
    age,
    metabolismRate: clampFinite(metabolismRate, 0.005, 0.04, DEFAULT_METABOLISM_RATE),
    displayUnit: raw.displayUnit === '‰' ? '‰' : '%',
  };

  if (raw.absorptionModel === 'instant' || raw.absorptionModel === 'physiological') {
    clean.absorptionModel = raw.absorptionModel;
  }
  if (raw.appMode === 'normal' || raw.appMode === 'inventory') {
    clean.appMode = raw.appMode;
  }
  if (typeof raw.shotSize === 'number' && Number.isFinite(raw.shotSize) && raw.shotSize >= 1 && raw.shotSize <= 500) {
    clean.shotSize = raw.shotSize;
  }
  if (isPlainRecord(raw.quickDrink)) {
    const qName = sanitizeString(raw.quickDrink.name, 200);
    const qVol = Number(raw.quickDrink.volume);
    const qAbv = Number(raw.quickDrink.abv);
    if (qName && Number.isFinite(qVol) && qVol > 0 && qVol <= 10000 && Number.isFinite(qAbv) && qAbv >= 0 && qAbv <= 100) {
      const qCal =
        typeof raw.quickDrink.calories === 'number' && Number.isFinite(raw.quickDrink.calories) && raw.quickDrink.calories >= 0
          ? Math.min(raw.quickDrink.calories, 10000)
          : undefined;
      clean.quickDrink = {
        name: qName,
        volume: qVol,
        abv: qAbv,
        ...(qCal !== undefined ? { calories: qCal } : {}),
      };
    }
  }
  if (Array.isArray(raw.inventory)) {
    clean.inventory = sanitizeInventoryList(raw.inventory);
  }

  return clean;
}

export function sanitizeDrink(raw: unknown): Drink | null {
  if (!isPlainRecord(raw)) return null;
  const volume = Number(raw.volume);
  const abv = Number(raw.abv);
  const ts = normalizeTimestamp(raw.timestamp as number | string);

  if (!Number.isFinite(volume) || volume <= 0 || volume > 10000) return null;
  if (!Number.isFinite(abv) || abv < 0 || abv > 100) return null;
  if (ts === null || ts <= 0) return null;

  const id = typeof raw.id === 'string' && UUID_RE.test(raw.id) ? raw.id : crypto.randomUUID();
  const name = sanitizeString(raw.name, 200);
  const calories =
    typeof raw.calories === 'number' && Number.isFinite(raw.calories) && raw.calories >= 0
      ? Math.min(raw.calories, 20000)
      : undefined;
  const inventoryItemId =
    typeof raw.inventoryItemId === 'string' && UUID_RE.test(raw.inventoryItemId)
      ? raw.inventoryItemId
      : undefined;

  return {
    id,
    timestamp: ts,
    volume,
    abv,
    ...(name !== undefined ? { name } : {}),
    ...(calories !== undefined ? { calories } : {}),
    ...(inventoryItemId !== undefined ? { inventoryItemId } : {}),
  };
}

export function sanitizePreset(raw: unknown): DrinkPreset | null {
  if (!isPlainRecord(raw)) return null;
  const name = sanitizeString(raw.name, 200);
  const volume = Number(raw.volume);
  const abv = Number(raw.abv);

  if (!name) return null;
  if (!Number.isFinite(volume) || volume <= 0 || volume > 10000) return null;
  if (!Number.isFinite(abv) || abv < 0 || abv > 100) return null;

  const calories =
    typeof raw.calories === 'number' && Number.isFinite(raw.calories) && raw.calories >= 0
      ? Math.min(raw.calories, 20000)
      : undefined;

  return {
    name,
    volume,
    abv,
    ...(calories !== undefined ? { calories } : {}),
  };
}

export interface SanitizedRestorePayload {
  profile?: Profile;
  drinks?: Drink[];
  presets?: DrinkPreset[];
}

/**
 * Strictly validates and reconstructs clean allowlisted objects from an untrusted JSON backup.
 * Returns null if the payload is structurally invalid.
 */
export function sanitizeRestorePayload(raw: unknown): SanitizedRestorePayload | null {
  if (!isPlainRecord(raw)) return null;

  const result: SanitizedRestorePayload = {};

  if (raw.profile !== undefined) {
    const cleanProfile = sanitizeProfile(raw.profile);
    if (!cleanProfile) return null;
    result.profile = cleanProfile;
  }

  if (raw.drinks !== undefined) {
    if (!Array.isArray(raw.drinks) || raw.drinks.length > 5000) return null;
    const cleanDrinks: Drink[] = [];
    for (const d of raw.drinks) {
      const clean = sanitizeDrink(d);
      if (!clean) return null;
      cleanDrinks.push(clean);
    }
    result.drinks = cleanDrinks;
  }

  if (raw.presets !== undefined) {
    if (!Array.isArray(raw.presets) || raw.presets.length > 200) return null;
    const cleanPresets: DrinkPreset[] = [];
    for (const p of raw.presets) {
      const clean = sanitizePreset(p);
      if (!clean) return null;
      cleanPresets.push(clean);
    }
    result.presets = cleanPresets;
  }

  if (result.profile === undefined && result.drinks === undefined && result.presets === undefined) {
    return null;
  }

  return result;
}

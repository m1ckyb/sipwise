/**
 * Shared constants and calculations for BAC modeling and graph parameters.
 */

// Weight / gender constants
export const GENDER_CONSTANTS = {
  male: 0.68,
  female: 0.55,
} as const;

export const ETHANOL_DENSITY = 0.789; // g/ml

// Widmark formula coefficients (Watson body water constants)
const WATSON_COEFF_MALE_TBW = { intercept: 2.447, age: -0.09156, height: 0.1074, weight: 0.3362 };
const WATSON_COEFF_FEMALE_TBW = { intercept: -2.097, height: 0.1069, weight: 0.2466 };

// Sanity bounds for Widmark r factor
const R_MIN_MALE = 0.5;
const R_MAX_MALE = 0.9;
const R_MIN_FEMALE = 0.4;
const R_MAX_FEMALE = 0.8;

// Time constants (milliseconds)
export const GRAPH_INTERVAL_MS = 30 * 60_000;          // 30-minute graph step
export const PEAK_BAC_SAMPLE_MS = 15 * 60_000;          // 15-minute peak BAC sampling
export const SESSION_GAP_MS = 12 * 3_600_000;           // 12-hour session gap threshold
export const GRAPH_PRE_FIRST_DRINK_MS = 30 * 60_000;    // 30 mins before first drink
export const GRAPH_POST_SOBER_MS = 60 * 60_000;         // 1 hour after sober
export const GRAPH_NOW_BUFFER_MS = 30 * 60_000;         // 30-min buffer after now for dynamic graph
export const GRAPH_DYNAMICTHRESHOLD_MS = 4 * 3_600_000; // 4-hour window for extending graph end
const MAX_SIMULATION_HOURS = 72;                        // hard cap to prevent unbounded loops

// Drink & UI limits
export const DEFAULT_DRINK_LIMIT = 50;                  // max drinks returned by API
export const PRESET_NAME_MAX_LEN = 100;                 // preset name character limit
export const QUICK_DRINK_MIN = 350;                     // minimum ml for "quick drink" suggestion
export const QUICK_DRINK_DEFAULT_ABV = 5.0;             // default ABV percentage for quick drinks

// Profile defaults (unified across frontend, server, and Supabase Edge Functions)
export const DEFAULT_WEIGHT_KG = 75;
export const DEFAULT_HEIGHT_CM = 175;
export const DEFAULT_AGE_YEARS = 30;
export const DEFAULT_METABOLISM_RATE = 0.015;           // % BAC reduction per hour (average)
export const DEFAULT_DISPLAY_UNIT = '%' as const;        // default display unit

// Absorption kinetics (first-order exponential)
// Higher k = faster absorption (empty stomach ~0.15-0.25, with food ~0.05-0.10)
export const DEFAULT_ABSORPTION_RATE_K = 0.15;          // min⁻¹ (~63% at 7 min, ~95% at 20 min)

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const UNABSORBED_EPSILON_G = 0.01;
const BAC_EPSILON = 0.0001;

export interface Drink {
  id: string;
  timestamp: number; // ms
  volume: number; // ml
  abv: number; // percentage (e.g. 5.0)
  name?: string;
  calories?: number; // calories in kcal
  inventoryItemId?: string; // optional link to inventory item
}

export interface Profile {
  weight: number; // kg
  gender: 'male' | 'female';
  metabolismRate: number; // BAC % reduction per hour, default ~0.015
  displayUnit: '%' | '‰';
  height: number; // cm
  age: number; // years
  absorptionModel?: 'instant' | 'physiological'; // default instant (standard Widmark baseline)
  appMode?: 'normal' | 'inventory'; // app mode (normal or inventory-based stock tracking)
  quickDrink?: {
    name: string;
    volume: number;
    abv: number;
    calories?: number;
  };
  inventory?: InventoryItem[];
  shotSize?: number; // custom standard shot size in ml
}

export interface InventoryItem {
  id: string;
  name: string;
  abv: number;
  type: 'container' | 'individual'; // container: spirits/wine; individual: beer cans/bottles
  unitVolume: number; // volume per unit (e.g. 1125ml or 375ml)
  quantity: number; // count of whole unopened units remaining
  remainingVolume: number; // ml remaining in the active container
  calories?: number; // optional kcal
  bottles?: number[]; // volumes of unopened bottles/units
  activeContainerVolume?: number; // volume of current active container
}

export interface Session {
  id: string;
  drinks: Drink[];
  startTime: number;
  endTime: number;
  totalAlcoholGrams: number;
  peakBAC: number;
}

interface NormalizedDrink {
  timestamp: number;
  alcoholGrams: number;
}

/**
 * Safely parses a numeric or ISO-string timestamp to epoch milliseconds.
 */
export function normalizeTimestamp(ts: number | string): number | null {
  if (typeof ts === 'number') {
    return Number.isFinite(ts) ? ts : null;
  }
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Estimates the calories of a drink (in kcal) based on its volume and ABV.
 * - Spirits (ABV >= 35%): Alcohol calories only (7 kcal/g)
 * - Wine (10% <= ABV < 35%): Alcohol calories * 1.2 (for residual sugar)
 * - Beer (ABV < 10%): Alcohol calories * 1.5 (for residual carbs)
 */
export function estimateCalories(volume: number, abv: number): number {
  const safeVol = Number.isFinite(volume) && volume > 0 ? volume : 0;
  const safeAbv = Number.isFinite(abv) && abv > 0 ? Math.min(abv, 100) : 0;
  const alcoholGrams = safeVol * (safeAbv / 100) * ETHANOL_DENSITY;
  const alcoholCalories = alcoholGrams * 7;

  if (safeAbv >= 35) {
    return Math.round(alcoholCalories);
  } else if (safeAbv >= 10) {
    return Math.round(alcoholCalories * 1.2);
  } else {
    return Math.round(alcoholCalories * 1.5);
  }
}

export function calculateWidmarkR(profile: Profile): number {
  const safeWeight = Number.isFinite(profile.weight) && profile.weight > 0 ? profile.weight : DEFAULT_WEIGHT_KG;
  const safeHeight = Number.isFinite(profile.height) && profile.height > 0 ? profile.height : DEFAULT_HEIGHT_CM;
  const safeAge = Number.isFinite(profile.age) && profile.age > 0 ? profile.age : DEFAULT_AGE_YEARS;
  const gender = profile.gender === 'female' ? 'female' : 'male';

  if (gender === 'male') {
    const tbw = WATSON_COEFF_MALE_TBW.intercept +
                (WATSON_COEFF_MALE_TBW.age * safeAge) +
                (WATSON_COEFF_MALE_TBW.height * safeHeight) +
                (WATSON_COEFF_MALE_TBW.weight * safeWeight);
    const r = tbw / (safeWeight * 0.8);
    return Math.min(Math.max(r, R_MIN_MALE), R_MAX_MALE);
  } else {
    const tbw = WATSON_COEFF_FEMALE_TBW.intercept +
                (WATSON_COEFF_FEMALE_TBW.height * safeHeight) +
                (WATSON_COEFF_FEMALE_TBW.weight * safeWeight);
    const r = tbw / (safeWeight * 0.8);
    return Math.min(Math.max(r, R_MIN_FEMALE), R_MAX_FEMALE);
  }
}

function getSafeMetabolism(profile: Profile): number {
  return Number.isFinite(profile.metabolismRate) && profile.metabolismRate > 0
    ? profile.metabolismRate
    : DEFAULT_METABOLISM_RATE;
}

function getSafeWeightGrams(profile: Profile): number {
  const safeWeight = Number.isFinite(profile.weight) && profile.weight > 0 ? profile.weight : DEFAULT_WEIGHT_KG;
  return safeWeight * 1000;
}

function normalizeAndSortDrinks(drinks: Drink[], upToTime?: number): NormalizedDrink[] {
  const result: NormalizedDrink[] = [];
  for (const d of drinks) {
    const ts = normalizeTimestamp(d.timestamp as number | string);
    if (ts === null) continue;
    if (upToTime !== undefined && ts > upToTime) continue;
    const vol = Number.isFinite(d.volume) && d.volume > 0 ? d.volume : 0;
    const abv = Number.isFinite(d.abv) && d.abv > 0 ? Math.min(d.abv, 100) : 0;
    if (vol <= 0 || abv <= 0) continue;
    result.push({
      timestamp: ts,
      alcoholGrams: vol * (abv / 100) * ETHANOL_DENSITY,
    });
  }
  result.sort((a, b) => a.timestamp - b.timestamp);
  return result;
}

interface PhysiologicalState {
  bac: number;
  giPoolGrams: number;
}

/**
 * Advances physiological two-compartment state (GI tract -> bloodstream -> zero-order elimination)
 * by `durationMs` using 1-minute sub-steps, short-circuiting immediately when both pools empty.
 */
function advancePhysiologicalState(
  state: PhysiologicalState,
  durationMs: number,
  weightInGrams: number,
  r: number,
  safeMetabolism: number,
): void {
  if (durationMs <= 0) return;
  if (state.bac <= 0 && state.giPoolGrams <= 0) return;

  const totalMinutes = durationMs / MS_PER_MINUTE;
  const maxMinutes = MAX_SIMULATION_HOURS * 60;
  let remainingMinutes = Math.min(totalMinutes, maxMinutes);
  const bacPerGram = 100 / (weightInGrams * r);
  const metabPerMin = safeMetabolism / 60;

  while (remainingMinutes > 0) {
    if (state.giPoolGrams < 1e-6 && state.bac <= 0) {
      state.giPoolGrams = 0;
      state.bac = 0;
      return;
    }

    const dt = remainingMinutes >= 1 ? 1 : remainingMinutes;
    const absorbedGrams = state.giPoolGrams * (1 - Math.exp(-DEFAULT_ABSORPTION_RATE_K * dt));
    state.giPoolGrams -= absorbedGrams;
    state.bac = Math.max(0, state.bac + absorbedGrams * bacPerGram - metabPerMin * dt);
    remainingMinutes -= dt;
  }

  // If duration exceeded the cap and anything remained, treat as metabolized over long gap
  if (totalMinutes > maxMinutes) {
    const extraHours = (totalMinutes - maxMinutes) / 60;
    const remainingAsBac = state.giPoolGrams * bacPerGram;
    state.giPoolGrams = 0;
    state.bac = Math.max(0, state.bac + remainingAsBac - safeMetabolism * extraHours);
  }
}

/**
 * Evaluates BAC and remaining unabsorbed GI alcohol at `currentTime` for pre-sorted normalized drinks.
 */
function evaluateStateAtTime(
  sortedDrinks: NormalizedDrink[],
  profile: Profile,
  weightInGrams: number,
  r: number,
  currentTime: number,
): PhysiologicalState {
  if (sortedDrinks.length === 0) return { bac: 0, giPoolGrams: 0 };

  const safeMetabolism = getSafeMetabolism(profile);
  const isPhysiological = profile.absorptionModel === 'physiological';

  if (!isPhysiological) {
    let currentBAC = 0;
    let lastTime: number | null = null;

    for (const drink of sortedDrinks) {
      if (drink.timestamp > currentTime) break;
      if (lastTime !== null) {
        const hoursPassed = (drink.timestamp - lastTime) / MS_PER_HOUR;
        currentBAC = Math.max(0, currentBAC - safeMetabolism * hoursPassed);
      }
      currentBAC += (drink.alcoholGrams / (weightInGrams * r)) * 100;
      lastTime = drink.timestamp;
    }

    if (lastTime === null) return { bac: 0, giPoolGrams: 0 };
    const finalHoursPassed = (currentTime - lastTime) / MS_PER_HOUR;
    return {
      bac: Math.max(0, currentBAC - safeMetabolism * finalHoursPassed),
      giPoolGrams: 0,
    };
  }

  const state: PhysiologicalState = { bac: 0, giPoolGrams: 0 };
  let lastTime: number | null = null;

  for (const drink of sortedDrinks) {
    if (drink.timestamp > currentTime) break;
    if (lastTime !== null) {
      advancePhysiologicalState(state, drink.timestamp - lastTime, weightInGrams, r, safeMetabolism);
    }
    state.giPoolGrams += drink.alcoholGrams;
    lastTime = drink.timestamp;
  }

  if (lastTime === null) return { bac: 0, giPoolGrams: 0 };
  advancePhysiologicalState(state, currentTime - lastTime, weightInGrams, r, safeMetabolism);

  return {
    bac: Math.max(0, state.bac),
    giPoolGrams: Math.max(0, state.giPoolGrams),
  };
}

function estimateTimeToZeroFromState(
  state: PhysiologicalState,
  weightInGrams: number,
  r: number,
  safeMetabolism: number,
  isPhysiological: boolean,
): number {
  if (!isPhysiological) {
    return state.bac <= 0 ? 0 : state.bac / safeMetabolism;
  }

  if (state.bac <= BAC_EPSILON && state.giPoolGrams < UNABSORBED_EPSILON_G) {
    return 0;
  }

  const sim: PhysiologicalState = { bac: state.bac, giPoolGrams: state.giPoolGrams };
  const bacPerGram = 100 / (weightInGrams * r);
  const metabPerMin = safeMetabolism / 60;
  const maxMinutes = MAX_SIMULATION_HOURS * 60;
  let minutes = 0;

  while (minutes < maxMinutes && (sim.bac > BAC_EPSILON || sim.giPoolGrams >= UNABSORBED_EPSILON_G)) {
    const absorbed = sim.giPoolGrams * (1 - Math.exp(-DEFAULT_ABSORPTION_RATE_K));
    sim.giPoolGrams -= absorbed;
    sim.bac = Math.max(0, sim.bac + absorbed * bacPerGram - metabPerMin);
    minutes += 1;
  }

  return minutes / 60;
}

export function calculateBAC(drinks: Drink[], profile: Profile, currentTime: number = Date.now()): number {
  if (drinks.length === 0) return 0;

  const sortedDrinks = normalizeAndSortDrinks(drinks, currentTime);
  if (sortedDrinks.length === 0) return 0;

  const weightInGrams = getSafeWeightGrams(profile);
  const r = calculateWidmarkR(profile);

  return evaluateStateAtTime(sortedDrinks, profile, weightInGrams, r, currentTime).bac;
}

/**
 * Calculates time until both blood alcohol AND unabsorbed stomach alcohol reach zero (in hours).
 */
export function calculateTimeToZero(drinks: Drink[], profile: Profile, currentTime: number = Date.now()): number {
  if (drinks.length === 0) return 0;

  const sortedDrinks = normalizeAndSortDrinks(drinks, currentTime);
  if (sortedDrinks.length === 0) return 0;

  const weightInGrams = getSafeWeightGrams(profile);
  const r = calculateWidmarkR(profile);
  const safeMetabolism = getSafeMetabolism(profile);
  const isPhysiological = profile.absorptionModel === 'physiological';

  const state = evaluateStateAtTime(sortedDrinks, profile, weightInGrams, r, currentTime);
  return estimateTimeToZeroFromState(state, weightInGrams, r, safeMetabolism, isPhysiological);
}

/**
 * Returns true only when both current BAC and any unabsorbed alcohol have cleared.
 */
export function isUserSober(drinks: Drink[], profile: Profile, currentTime: number = Date.now()): boolean {
  return calculateTimeToZero(drinks, profile, currentTime) === 0;
}

/**
 * Generates data points for a BAC graph.
 */
export function generateBACGraphData(drinks: Drink[], profile: Profile, now: number = Date.now()): { time: number; label: string; bac: number }[] {
  if (drinks.length === 0) return [];

  const sortedDrinks = normalizeAndSortDrinks(drinks, now);
  if (sortedDrinks.length === 0) return [];

  const weightInGrams = getSafeWeightGrams(profile);
  const safeMetabolism = getSafeMetabolism(profile);
  const r = calculateWidmarkR(profile);
  const isPhysiological = profile.absorptionModel === 'physiological';

  const startTime = sortedDrinks[0].timestamp;
  const lastDrinkTime = sortedDrinks[sortedDrinks.length - 1].timestamp;

  const stateAtLastDrink = evaluateStateAtTime(sortedDrinks, profile, weightInGrams, r, lastDrinkTime);
  const timeToZeroFromLast = estimateTimeToZeroFromState(stateAtLastDrink, weightInGrams, r, safeMetabolism, isPhysiological);
  let endTime = lastDrinkTime + timeToZeroFromLast * MS_PER_HOUR;

  const stateAtNow = evaluateStateAtTime(sortedDrinks, profile, weightInGrams, r, now);
  const timeToZeroFromNow = estimateTimeToZeroFromState(stateAtNow, weightInGrams, r, safeMetabolism, isPhysiological);
  if (now + timeToZeroFromNow * MS_PER_HOUR > endTime) {
    endTime = now + timeToZeroFromNow * MS_PER_HOUR;
  }

  const graphStart = startTime - GRAPH_PRE_FIRST_DRINK_MS;
  let graphEnd = endTime + GRAPH_POST_SOBER_MS;

  if (now > startTime && now < graphEnd + GRAPH_DYNAMICTHRESHOLD_MS) {
    graphEnd = Math.max(graphEnd, now + GRAPH_NOW_BUFFER_MS);
  }

  // Cap total graph span to prevent pathological UI freezes
  const maxEnd = graphStart + MAX_SIMULATION_HOURS * MS_PER_HOUR;
  if (graphEnd > maxEnd) {
    graphEnd = maxEnd;
  }

  const data: { time: number; label: string; bac: number }[] = [];
  const step = GRAPH_INTERVAL_MS;
  let nowIncluded = false;

  for (let t = graphStart; t <= graphEnd; t += step) {
    if (t === now) {
      data.push({
        time: now,
        label: 'Now',
        bac: parseFloat(stateAtNow.bac.toFixed(4)),
      });
      nowIncluded = true;
      continue;
    }

    const bac = evaluateStateAtTime(sortedDrinks, profile, weightInGrams, r, t).bac;
    data.push({
      time: t,
      label: new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      bac: parseFloat(bac.toFixed(4)),
    });

    if (!nowIncluded && t < now && t + step > now && now <= graphEnd) {
      data.push({
        time: now,
        label: 'Now',
        bac: parseFloat(stateAtNow.bac.toFixed(4)),
      });
      nowIncluded = true;
    }
  }

  return data;
}

/**
 * Returns only the most recent drinking session without recomputing peak BAC for older history.
 */
export function getLatestSession(drinks: Drink[], profile: Profile): Session | null {
  if (drinks.length === 0) return null;

  const validDrinks = drinks
    .map(d => {
      const ts = normalizeTimestamp(d.timestamp as number | string);
      return ts === null ? null : { ...d, timestamp: ts };
    })
    .filter((d): d is Drink => d !== null)
    .sort((a, b) => a.timestamp - b.timestamp);

  if (validDrinks.length === 0) return null;

  let splitIdx = 0;
  for (let i = validDrinks.length - 1; i > 0; i--) {
    if (validDrinks[i].timestamp - validDrinks[i - 1].timestamp > SESSION_GAP_MS) {
      splitIdx = i;
      break;
    }
  }

  return createSessionObject(validDrinks.slice(splitIdx), profile);
}

/**
 * Groups drinks into logical sessions based on a 12-hour gap threshold.
 */
export function groupIntoSessions(drinks: Drink[], profile: Profile): Session[] {
  if (drinks.length === 0) return [];

  const validDrinks = drinks
    .map(d => {
      const ts = normalizeTimestamp(d.timestamp as number | string);
      return ts === null ? null : { ...d, timestamp: ts };
    })
    .filter((d): d is Drink => d !== null)
    .sort((a, b) => a.timestamp - b.timestamp);

  if (validDrinks.length === 0) return [];

  const sessions: Session[] = [];
  let currentSessionDrinks: Drink[] = [validDrinks[0]];

  for (let i = 1; i < validDrinks.length; i++) {
    const prevDrink = validDrinks[i - 1];
    const currentDrink = validDrinks[i];
    const gap = currentDrink.timestamp - prevDrink.timestamp;

    if (gap > SESSION_GAP_MS) {
      sessions.push(createSessionObject(currentSessionDrinks, profile));
      currentSessionDrinks = [currentDrink];
    } else {
      currentSessionDrinks.push(currentDrink);
    }
  }

  sessions.push(createSessionObject(currentSessionDrinks, profile));

  return sessions.sort((a, b) => b.startTime - a.startTime);
}

function createSessionObject(drinks: Drink[], profile: Profile): Session {
  const sortedDrinks = [...drinks].sort((a, b) => a.timestamp - b.timestamp);
  const normalized = normalizeAndSortDrinks(sortedDrinks);
  const totalAlcoholGrams = normalized.reduce((sum, d) => sum + d.alcoholGrams, 0);

  const weightInGrams = getSafeWeightGrams(profile);
  const safeMetabolism = getSafeMetabolism(profile);
  const r = calculateWidmarkR(profile);
  const isPhysiological = profile.absorptionModel === 'physiological';

  const startTime = sortedDrinks[0].timestamp;
  const lastDrinkTime = sortedDrinks[sortedDrinks.length - 1].timestamp;
  const stateAtLast = evaluateStateAtTime(normalized, profile, weightInGrams, r, lastDrinkTime);
  const timeToZero = estimateTimeToZeroFromState(stateAtLast, weightInGrams, r, safeMetabolism, isPhysiological);
  const endTime = lastDrinkTime + Math.min(timeToZero, MAX_SIMULATION_HOURS) * MS_PER_HOUR;

  let peakBAC = 0;

  // Sample exact drink timestamps (captures instant peaks) AND 15-minute intervals (captures physiological peaks)
  const sampleTimes = new Set<number>();
  for (const d of normalized) {
    sampleTimes.add(d.timestamp);
    if (isPhysiological) {
      sampleTimes.add(Math.min(endTime, d.timestamp + 15 * MS_PER_MINUTE));
      sampleTimes.add(Math.min(endTime, d.timestamp + 25 * MS_PER_MINUTE));
    }
  }
  for (let t = startTime; t <= endTime; t += PEAK_BAC_SAMPLE_MS) {
    sampleTimes.add(t);
  }
  sampleTimes.add(endTime);

  for (const t of sampleTimes) {
    const bac = evaluateStateAtTime(normalized, profile, weightInGrams, r, t).bac;
    if (bac > peakBAC) peakBAC = bac;
  }

  return {
    id: `session-${startTime}`,
    drinks: [...sortedDrinks].sort((a, b) => b.timestamp - a.timestamp),
    startTime,
    endTime,
    totalAlcoholGrams,
    peakBAC,
  };
}

/**
 * Formats BAC to a standard display based on unit.
 */
export function formatBAC(bac: number, unit: '%' | '‰' = '%'): string {
  const safe = Number.isFinite(bac) ? bac : 0;
  if (unit === '‰') {
    return (safe * 10).toFixed(2);
  }
  return safe.toFixed(3);
}

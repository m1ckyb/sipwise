/**
 * Shared BAC calculation utilities for Supabase Edge Functions.
 * Kept in strict parity with src/utils/bac.ts and server/src/utils/bac.ts.
 */

export const GENDER_CONSTANTS = {
  male: 0.68,
  female: 0.55,
} as const;

export const ETHANOL_DENSITY = 0.789; // g/ml

const WATSON_COEFF_MALE_TBW = { intercept: 2.447, age: -0.09156, height: 0.1074, weight: 0.3362 };
const WATSON_COEFF_FEMALE_TBW = { intercept: -2.097, height: 0.1069, weight: 0.2466 };

const R_MIN_MALE = 0.5;
const R_MAX_MALE = 0.9;
const R_MIN_FEMALE = 0.4;
const R_MAX_FEMALE = 0.8;

export const DEFAULT_DRINK_LIMIT = 50;
export const DEFAULT_WEIGHT_KG = 75;
export const DEFAULT_HEIGHT_CM = 175;
export const DEFAULT_AGE_YEARS = 30;
export const DEFAULT_METABOLISM_RATE = 0.015;
export const DEFAULT_DISPLAY_UNIT = '%' as const;

const DEFAULT_ABSORPTION_RATE_K = 0.15;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MAX_SIMULATION_HOURS = 72;
const UNABSORBED_EPSILON_G = 0.01;
const BAC_EPSILON = 0.0001;

export interface Drink {
  id: string;
  timestamp: number | string; // ms or ISO string
  volume: number; // ml
  abv: number; // percentage
  name?: string;
  calories?: number;
  inventoryItemId?: string;
}

export interface Profile {
  weight: number; // kg
  gender: 'male' | 'female';
  metabolismRate: number;
  displayUnit: '%' | '‰';
  height: number; // cm
  age: number; // years
  absorptionModel?: 'instant' | 'physiological';
  appMode?: 'normal' | 'inventory';
  inventory?: unknown[];
  shotSize?: number;
  quickDrink?: {
    name: string;
    volume: number;
    abv: number;
    calories?: number;
  };
}

interface NormalizedDrink {
  timestamp: number;
  alcoholGrams: number;
}

interface PhysiologicalState {
  bac: number;
  giPoolGrams: number;
}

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

export function estimateCalories(volume: number, abv: number): number {
  const safeVol = Number.isFinite(volume) && volume > 0 ? volume : 0;
  const safeAbv = Number.isFinite(abv) && abv > 0 ? Math.min(abv, 100) : 0;
  const alcoholGrams = safeVol * (safeAbv / 100) * ETHANOL_DENSITY;
  const alcoholCalories = alcoholGrams * 7;

  if (safeAbv >= 35) return Math.round(alcoholCalories);
  if (safeAbv >= 10) return Math.round(alcoholCalories * 1.2);
  return Math.round(alcoholCalories * 1.5);
}

export function calculateWidmarkR(profile: Profile): number {
  const weight = Number.isFinite(profile.weight) && profile.weight > 0 ? profile.weight : DEFAULT_WEIGHT_KG;
  const height = Number.isFinite(profile.height) && profile.height > 0 ? profile.height : DEFAULT_HEIGHT_CM;
  const age = Number.isFinite(profile.age) && profile.age > 0 ? profile.age : DEFAULT_AGE_YEARS;
  const gender = profile.gender === 'female' ? 'female' : 'male';

  if (gender === 'male') {
    const tbw = WATSON_COEFF_MALE_TBW.intercept +
                (WATSON_COEFF_MALE_TBW.age * age) +
                (WATSON_COEFF_MALE_TBW.height * height) +
                (WATSON_COEFF_MALE_TBW.weight * weight);
    return Math.min(Math.max(tbw / (weight * 0.8), R_MIN_MALE), R_MAX_MALE);
  }
  const tbw = WATSON_COEFF_FEMALE_TBW.intercept +
              (WATSON_COEFF_FEMALE_TBW.height * height) +
              (WATSON_COEFF_FEMALE_TBW.weight * weight);
  return Math.min(Math.max(tbw / (weight * 0.8), R_MIN_FEMALE), R_MAX_FEMALE);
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

function normalizeAndSortDrinks(drinks: Drink[], upToTime: number): NormalizedDrink[] {
  const result: NormalizedDrink[] = [];
  for (const d of drinks) {
    const ts = normalizeTimestamp(d.timestamp);
    if (ts === null || ts > upToTime) continue;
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

  if (totalMinutes > maxMinutes) {
    const extraHours = (totalMinutes - maxMinutes) / 60;
    const remainingAsBac = state.giPoolGrams * bacPerGram;
    state.giPoolGrams = 0;
    state.bac = Math.max(0, state.bac + remainingAsBac - safeMetabolism * extraHours);
  }
}

function evaluateState(
  drinks: Drink[],
  profile: Profile,
  currentTime: number,
): { state: PhysiologicalState; weightInGrams: number; r: number; safeMetabolism: number; isPhysiological: boolean } {
  const weightInGrams = getSafeWeightGrams(profile);
  const r = calculateWidmarkR(profile);
  const safeMetabolism = getSafeMetabolism(profile);
  const isPhysiological = profile.absorptionModel === 'physiological';

  const sortedDrinks = normalizeAndSortDrinks(drinks, currentTime);
  if (sortedDrinks.length === 0) {
    return { state: { bac: 0, giPoolGrams: 0 }, weightInGrams, r, safeMetabolism, isPhysiological };
  }

  if (!isPhysiological) {
    let currentBAC = 0;
    let lastTime = sortedDrinks[0].timestamp;
    for (const drink of sortedDrinks) {
      const hoursPassed = (drink.timestamp - lastTime) / MS_PER_HOUR;
      currentBAC = Math.max(0, currentBAC - safeMetabolism * hoursPassed);
      currentBAC += (drink.alcoholGrams / (weightInGrams * r)) * 100;
      lastTime = drink.timestamp;
    }
    const finalHoursPassed = (currentTime - lastTime) / MS_PER_HOUR;
    return {
      state: { bac: Math.max(0, currentBAC - safeMetabolism * finalHoursPassed), giPoolGrams: 0 },
      weightInGrams,
      r,
      safeMetabolism,
      isPhysiological,
    };
  }

  const state: PhysiologicalState = { bac: 0, giPoolGrams: 0 };
  let lastTime = sortedDrinks[0].timestamp;
  for (const drink of sortedDrinks) {
    advancePhysiologicalState(state, drink.timestamp - lastTime, weightInGrams, r, safeMetabolism);
    state.giPoolGrams += drink.alcoholGrams;
    lastTime = drink.timestamp;
  }
  advancePhysiologicalState(state, currentTime - lastTime, weightInGrams, r, safeMetabolism);
  return {
    state: { bac: Math.max(0, state.bac), giPoolGrams: Math.max(0, state.giPoolGrams) },
    weightInGrams,
    r,
    safeMetabolism,
    isPhysiological,
  };
}

export function calculateBAC(drinks: Drink[], profile: Profile, currentTime: number = Date.now()): number {
  return evaluateState(drinks, profile, currentTime).state.bac;
}

export function calculateTimeToZero(drinks: Drink[], profile: Profile, currentTime: number = Date.now()): number {
  const { state, weightInGrams, r, safeMetabolism, isPhysiological } = evaluateState(drinks, profile, currentTime);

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

export function isUserSober(drinks: Drink[], profile: Profile, currentTime: number = Date.now()): boolean {
  return calculateTimeToZero(drinks, profile, currentTime) === 0;
}

import { describe, it, expect } from 'vitest';
import { calculateBAC, calculateTimeToZero, calculateWidmarkR, estimateCalories, isUserSober } from './bac.js';
import type { Drink, Profile } from './bac.js';

describe('Server BAC Utility', () => {
  const maleProfile: Profile = {
    gender: 'male',
    weight: 80,
    height: 180,
    age: 25,
    metabolismRate: 0.015,
    displayUnit: '%',
  };

  it('uses unified fallback defaults (75kg/175cm/male)', () => {
    const r = calculateWidmarkR({
      gender: 'invalid' as 'male',
      weight: 0,
      height: 0,
      age: 0,
      metabolismRate: 0,
      displayUnit: '%',
    });
    expect(r).toBeCloseTo(0.7285, 3);
  });

  it('normalizes ISO string timestamps when calculating BAC', () => {
    const now = Date.parse('2026-12-31T00:00:00.000Z');
    const drinks: Drink[] = [
      { id: '1', timestamp: '2026-12-31T00:00:00.000Z', volume: 500, abv: 5 },
    ];
    expect(calculateBAC(drinks, maleProfile, now)).toBeCloseTo(0.034, 3);
  });

  it('does not report sober immediately after a drink in physiological mode', () => {
    const now = Date.now();
    const phys: Profile = { ...maleProfile, absorptionModel: 'physiological' };
    const drinks: Drink[] = [{ id: '1', timestamp: now, volume: 500, abv: 5 }];
    expect(calculateBAC(drinks, phys, now)).toBe(0);
    expect(calculateTimeToZero(drinks, phys, now)).toBeGreaterThan(2.0);
    expect(isUserSober(drinks, phys, now)).toBe(false);
    expect(isUserSober(drinks, phys, now + 4 * 3_600_000)).toBe(true);
  });

  it('estimates calories safely', () => {
    expect(estimateCalories(500, 5)).toBe(207);
    expect(estimateCalories(-100, 5)).toBe(0);
  });
});

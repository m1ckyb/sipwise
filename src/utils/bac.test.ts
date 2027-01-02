import { describe, it, expect } from 'vitest';
import {
  calculateWidmarkR,
  calculateBAC,
  calculateTimeToZero,
  isUserSober,
  generateBACGraphData,
  getLatestSession,
  groupIntoSessions,
  estimateCalories,
  formatBAC,
} from './bac';
import type { Drink, Profile } from './bac';

describe('BAC Calculation Utility Tests', () => {
  const maleProfile: Profile = {
    gender: 'male',
    weight: 80, // kg
    height: 180, // cm
    age: 25, // years
    metabolismRate: 0.015,
    displayUnit: '%',
  };

  const femaleProfile: Profile = {
    gender: 'female',
    weight: 60, // kg
    height: 165, // cm
    age: 25, // years
    metabolismRate: 0.015,
    displayUnit: '%',
  };

  describe('calculateWidmarkR', () => {
    it('should calculate Watson TBW and return Widmark r within male bounds (0.5 to 0.9)', () => {
      const r = calculateWidmarkR(maleProfile);
      expect(r).toBeGreaterThanOrEqual(0.5);
      expect(r).toBeLessThanOrEqual(0.9);
      expect(r).toBeCloseTo(0.725, 3);
    });

    it('should calculate Watson TBW and return Widmark r within female bounds (0.4 to 0.8)', () => {
      const r = calculateWidmarkR(femaleProfile);
      expect(r).toBeGreaterThanOrEqual(0.4);
      expect(r).toBeLessThanOrEqual(0.8);
      expect(r).toBeCloseTo(0.632, 3);
    });
  });

  describe('estimateCalories', () => {
    it('should estimate beer calories using 1.5x alcohol calories heuristic', () => {
      expect(estimateCalories(500, 5)).toBe(207);
    });

    it('should estimate wine calories using 1.2x alcohol calories heuristic', () => {
      expect(estimateCalories(150, 12)).toBe(119);
    });

    it('should estimate spirit calories using 1.0x alcohol calories heuristic', () => {
      expect(estimateCalories(40, 40)).toBe(88);
    });

    it('should clamp negative or NaN values safely to 0', () => {
      expect(estimateCalories(NaN, 5)).toBe(0);
      expect(estimateCalories(-500, 5)).toBe(0);
    });
  });

  describe('calculateBAC', () => {
    it('should return 0 when no drinks are provided', () => {
      expect(calculateBAC([], maleProfile)).toBe(0);
    });

    it('should return 0 if drinks are in the future', () => {
      const now = Date.now();
      const futureDrinks: Drink[] = [
        { id: '1', timestamp: now + 100000, volume: 500, abv: 5 },
      ];
      expect(calculateBAC(futureDrinks, maleProfile, now)).toBe(0);
    });

    it('should calculate BAC correctly right after a drink (instant absorption)', () => {
      const now = Date.now();
      const drinks: Drink[] = [
        { id: '1', timestamp: now, volume: 500, abv: 5 },
      ];
      const bac = calculateBAC(drinks, maleProfile, now);
      expect(bac).toBeCloseTo(0.034, 3);
    });

    it('should model causal physiological absorption ramp properly', () => {
      const now = Date.now();
      const drinks: Drink[] = [
        { id: '1', timestamp: now, volume: 500, abv: 5 },
      ];
      const physProfile = { ...maleProfile, absorptionModel: 'physiological' as const };
      expect(calculateBAC(drinks, physProfile, now)).toBe(0);

      // After 15 mins (~90% absorbed)
      const bac15m = calculateBAC(drinks, physProfile, now + 15 * 60_000);
      expect(bac15m).toBeGreaterThan(0.02);

      // After 30 mins (~99% absorbed minus metabolism)
      const bac30m = calculateBAC(drinks, physProfile, now + 30 * 60_000);
      expect(bac30m).toBeGreaterThan(0);
      expect(bac30m).toBeCloseTo(0.026, 2);
    });

    it('should metabolize BAC over time', () => {
      const now = Date.now();
      const drinks: Drink[] = [
        { id: '1', timestamp: now - 3600_000, volume: 500, abv: 5 },
      ];
      const bac = calculateBAC(drinks, maleProfile, now);
      expect(bac).toBeCloseTo(0.019, 3);
    });

    it('should not go below 0 BAC and ignore invalid timestamps/NaN volumes', () => {
      const now = Date.now();
      const drinks: Drink[] = [
        { id: '1', timestamp: now - 10 * 3600_000, volume: 500, abv: 5 },
        { id: '2', timestamp: NaN, volume: 500, abv: 5 },
        { id: '3', timestamp: now, volume: NaN, abv: 5 },
      ];
      expect(calculateBAC(drinks, maleProfile, now)).toBe(0);
    });
  });

  describe('calculateTimeToZero & isUserSober', () => {
    it('should return 0 if BAC is 0', () => {
      expect(calculateTimeToZero([], maleProfile)).toBe(0);
      expect(isUserSober([], maleProfile)).toBe(true);
    });

    it('should return correct hours to reach 0 BAC (instant)', () => {
      const now = Date.now();
      const drinks: Drink[] = [
        { id: '1', timestamp: now, volume: 500, abv: 5 },
      ];
      const hours = calculateTimeToZero(drinks, maleProfile, now);
      expect(hours).toBeCloseTo(2.268, 3);
      expect(isUserSober(drinks, maleProfile, now)).toBe(false);
    });

    it('should NOT report sober or 0h immediately after drinking in physiological mode', () => {
      const now = Date.now();
      const drinks: Drink[] = [
        { id: '1', timestamp: now, volume: 500, abv: 5 },
      ];
      const physProfile = { ...maleProfile, absorptionModel: 'physiological' as const };
      const hours = calculateTimeToZero(drinks, physProfile, now);
      expect(hours).toBeGreaterThan(2.0);
      expect(hours).toBeLessThan(2.5);
      expect(isUserSober(drinks, physProfile, now)).toBe(false);
      expect(isUserSober(drinks, physProfile, now + 4 * 3600_000)).toBe(true);
    });
  });

  describe('generateBACGraphData', () => {
    it('should include a Now point even when now aligns on a 30m grid boundary', () => {
      const base = 1_700_000_000_000;
      const drinks: Drink[] = [{ id: '1', timestamp: base, volume: 500, abv: 5 }];
      const now = base + 30 * 60_000;
      const points = generateBACGraphData(drinks, maleProfile, now);
      expect(points.some(p => p.label === 'Now' && p.time === now)).toBe(true);
    });

    it('should generate a full sobriety curve for a 1-drink session in physiological mode', () => {
      const now = 1_700_000_000_000;
      const physProfile = { ...maleProfile, absorptionModel: 'physiological' as const };
      const drinks: Drink[] = [{ id: '1', timestamp: now, volume: 500, abv: 5 }];
      const points = generateBACGraphData(drinks, physProfile, now);
      expect(points.length).toBeGreaterThan(4);
      expect(Math.max(...points.map(p => p.bac))).toBeGreaterThan(0.02);
    });
  });

  describe('groupIntoSessions & getLatestSession', () => {
    it('should return empty list / null when no drinks', () => {
      expect(groupIntoSessions([], maleProfile)).toEqual([]);
      expect(getLatestSession([], maleProfile)).toBeNull();
    });

    it('should group drinks within 12 hours into one session', () => {
      const now = Date.now();
      const drinks: Drink[] = [
        { id: '1', timestamp: now - 2 * 3600_000, volume: 330, abv: 5 },
        { id: '2', timestamp: now, volume: 330, abv: 5 },
      ];
      const sessions = groupIntoSessions(drinks, maleProfile);
      expect(sessions.length).toBe(1);
      expect(sessions[0].drinks.length).toBe(2);
      expect(getLatestSession(drinks, maleProfile)?.id).toBe(sessions[0].id);
    });

    it('should split drinks separated by more than 12 hours into separate sessions', () => {
      const now = Date.now();
      const drinks: Drink[] = [
        { id: '1', timestamp: now - 15 * 3600_000, volume: 330, abv: 5 },
        { id: '2', timestamp: now, volume: 330, abv: 5 },
      ];
      const sessions = groupIntoSessions(drinks, maleProfile);
      expect(sessions.length).toBe(2);
      expect(sessions[0].drinks.length).toBe(1);
      expect(sessions[1].drinks.length).toBe(1);
    });

    it('should compute non-zero peakBAC for a 1-drink physiological session', () => {
      const now = Date.now();
      const physProfile = { ...maleProfile, absorptionModel: 'physiological' as const };
      const drinks: Drink[] = [{ id: '1', timestamp: now, volume: 500, abv: 5 }];
      const session = getLatestSession(drinks, physProfile);
      expect(session).not.toBeNull();
      expect(session!.peakBAC).toBeGreaterThan(0.02);
    });
  });

  describe('formatBAC', () => {
    it('formats % and ‰ correctly', () => {
      expect(formatBAC(0.0523, '%')).toBe('0.052');
      expect(formatBAC(0.0523, '‰')).toBe('0.52');
      expect(formatBAC(NaN, '%')).toBe('0.000');
    });
  });
});

import { describe, it, expect } from 'vitest';
import { sanitizeRestorePayload, sanitizeProfile } from './sanitize';

describe('Sanitizer & Backup Restore Validation', () => {
  it('rejects malformed profile.inventory that would crash app boot', () => {
    const clean = sanitizeProfile({
      weight: 80,
      gender: 'male',
      height: 180,
      age: 30,
      metabolismRate: 0.015,
      inventory: 'not-an-array',
    });
    expect(clean).not.toBeNull();
    expect(clean?.inventory).toBeUndefined();
  });

  it('strips prototype-pollution keys and unknown fields from backups', () => {
    const raw = JSON.parse(
      '{"__proto__":{"polluted":true},"profile":{"weight":75,"gender":"male","height":175,"age":30,"metabolismRate":0.015,"extraField":"evil"},"drinks":[{"id":"not-a-uuid","timestamp":1700000000000,"volume":330,"abv":5,"name":"Beer"}]}',
    );
    const sanitized = sanitizeRestorePayload(raw);
    expect(sanitized).not.toBeNull();
    expect((sanitized?.profile as unknown as Record<string, unknown>)?.extraField).toBeUndefined();
    expect(sanitized?.drinks?.[0].id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects drinks with volume <= 0 or NaN timestamp', () => {
    expect(
      sanitizeRestorePayload({
        drinks: [{ id: '1', timestamp: Date.now(), volume: 0, abv: 5 }],
      }),
    ).toBeNull();
    expect(
      sanitizeRestorePayload({
        drinks: [{ id: '1', timestamp: NaN, volume: 330, abv: 5 }],
      }),
    ).toBeNull();
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSendNotification = vi.fn();

vi.mock('../db.js', () => ({
  db: { query: vi.fn(), connect: vi.fn() },
}));
vi.mock('../utils/vapid.js', () => ({
  vapidConfigured: true,
  webpush: { sendNotification: (...args: unknown[]) => mockSendNotification(...args) },
}));
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { checkAlertsInternal } from './checkAlerts.js';
import { db } from '../db.js';
import { encryptData } from '../utils/crypto.js';

const mockDb = db as unknown as { query: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn> };
const USER_ID = '99999999-9999-4999-8999-999999999999';

describe('checkAlerts Cron Worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('skips execution cleanly when advisory lock is held by another instance', async () => {
    const lockQuery = vi.fn().mockResolvedValueOnce({ rows: [{ acquired: false }] });
    const lockRelease = vi.fn();
    mockDb.connect.mockResolvedValueOnce({ query: lockQuery, release: lockRelease });

    await checkAlertsInternal();
    expect(mockDb.query).not.toHaveBeenCalled();
    expect(lockRelease).toHaveBeenCalled();
  });

  it('skips unsafe SSRF endpoints, sends valid pushes with timeout, batch-deletes expired endpoints, and updates is_sober with updated_at guard', async () => {
    const lockQuery = vi.fn()
      .mockResolvedValueOnce({ rows: [{ acquired: true }] }) // acquire lock
      .mockResolvedValueOnce({ rows: [] }); // unlock
    const lockRelease = vi.fn();
    mockDb.connect.mockResolvedValueOnce({ query: lockQuery, release: lockRelease });

    const profile = { weight: 80, gender: 'male', metabolismRate: 0.015, displayUnit: '%', height: 180, age: 30 };
    const oldDrink = [{ id: '12345678-1234-4123-8123-123456789012', timestamp: Date.now() - 10 * 3_600_000, volume: 330, abv: 5 }];
    const updatedAt = '2026-12-31T00:00:00.000Z';

    const validEndpoint = 'https://fcm.googleapis.com/fcm/send/valid-1';
    const unsafeEndpoint = 'http://127.0.0.1:3000/api/metrics';

    mockDb.query
      .mockResolvedValueOnce({
        rows: [{
          id: USER_ID,
          profile: encryptData(profile, USER_ID, 'profile'),
          drinks: encryptData(oldDrink, USER_ID, 'drinks'),
          is_sober: false,
          updated_at: updatedAt,
        }],
      }) // user batch
      .mockResolvedValueOnce({
        rows: [
          { user_id: USER_ID, endpoint: unsafeEndpoint, subscription: { endpoint: unsafeEndpoint } },
          { user_id: USER_ID, endpoint: validEndpoint, subscription: { endpoint: validEndpoint } },
        ],
      }) // subscriptions
      .mockResolvedValueOnce({ rows: [] }) // batch delete unsafe endpoint
      .mockResolvedValueOnce({ rows: [] }); // optimistic UPDATE is_sober = true

    mockSendNotification.mockResolvedValueOnce({ statusCode: 201 });

    await checkAlertsInternal();

    // Only the valid allowlisted HTTPS endpoint should be called, with 10s timeout
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0].endpoint).toBe(validEndpoint);
    expect(mockSendNotification.mock.calls[0][2]).toEqual({ timeout: 10_000 });

    // Unsafe endpoint was queued for batch deletion
    const deleteCall = mockDb.query.mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('DELETE FROM sipwise_push_subscriptions'));
    expect(deleteCall?.[1][0]).toEqual([unsafeEndpoint]);

    // Optimistic update checks updated_at
    const updateCall = mockDb.query.mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('SET is_sober = true'));
    expect(updateCall?.[0]).toContain('AND updated_at = $2');
    expect(updateCall?.[1]).toEqual([USER_ID, updatedAt]);
    expect(lockRelease).toHaveBeenCalled();
  });
});

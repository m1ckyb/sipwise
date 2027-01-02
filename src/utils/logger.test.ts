import { describe, it, expect, vi } from 'vitest';

vi.mock('./supabase', () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
    },
    from: vi.fn(() => ({
      insert: vi.fn().mockResolvedValue({ error: null }),
    })),
  },
}));

import { logger } from './logger';

describe('Logger Utility Tests', () => {
  it('should format info log payloads correctly', () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    logger.info('Test info message', { userId: '123' });
    expect(consoleSpy).toHaveBeenCalled();
    const logArg = consoleSpy.mock.calls[0][0];
    const parsed = JSON.parse(logArg);
    expect(parsed.message).toBe('Test info message');
    expect(parsed.level).toBe('info');
    expect(parsed.context?.userId).toBe('123');
    consoleSpy.mockRestore();
  });

  it('should format error log payloads and redact PII/secrets', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logger.error('Failure for alice@example.com with Bearer secret-jwt', { code: 500, token: 'abc' });
    expect(consoleSpy).toHaveBeenCalled();
    const logArg = consoleSpy.mock.calls[0][0];
    const parsed = JSON.parse(logArg);
    expect(parsed.message).toContain('[REDACTED_EMAIL]');
    expect(parsed.message).toContain('Bearer [REDACTED]');
    expect(parsed.level).toBe('error');
    expect(parsed.context?.code).toBe(500);
    expect(parsed.context?.token).toBe('[REDACTED]');
    consoleSpy.mockRestore();
  });
});

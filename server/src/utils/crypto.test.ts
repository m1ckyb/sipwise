import { describe, it, expect } from 'vitest';
import { encryptData, decryptData, DecryptionError } from './crypto.js';

describe('AES-256-GCM Crypto Utility', () => {
  const userId = '55555555-5555-4555-8555-555555555555';

  it('encrypts and decrypts with AAD binding (v2)', () => {
    const payload = encryptData({ weight: 75 }, userId, 'profile');
    expect(payload?.v).toBe(2);
    expect(decryptData(payload, userId, 'profile')).toEqual({ weight: 75 });
  });

  it('rejects cross-column ciphertext transplantation when AAD mismatches', () => {
    const payload = encryptData({ weight: 75 }, userId, 'profile');
    expect(() => decryptData(payload, userId, 'drinks')).toThrow(DecryptionError);
  });

  it('remains backward-compatible with v1 ciphertexts without AAD', () => {
    const legacyPayload = encryptData([1, 2, 3], userId);
    expect(legacyPayload?.v).toBeUndefined();
    expect(decryptData(legacyPayload, userId, 'drinks')).toEqual([1, 2, 3]);
  });
});

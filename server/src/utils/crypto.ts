import crypto from 'node:crypto';
import { logger } from './logger.js';

const PLACEHOLDER_PATTERNS = [
  /^change[-_ ]?me/i,
  /^dev_secret_/i,
  /^your[-_ ]/i,
  /^replace[-_ ]?me/i,
];

const ENCRYPTION_SECRET = process.env.ENCRYPTION_SECRET;

if (process.env.NODE_ENV !== 'test') {
  if (!ENCRYPTION_SECRET) {
    logger.fatal('ENCRYPTION_SECRET environment variable is not set. Refusing to start.');
    process.exit(1);
  }
  if (ENCRYPTION_SECRET.length < 32) {
    logger.fatal('ENCRYPTION_SECRET must be at least 32 characters. Refusing to start.');
    process.exit(1);
  }
  if (PLACEHOLDER_PATTERNS.some((p) => p.test(ENCRYPTION_SECRET))) {
    logger.fatal('ENCRYPTION_SECRET appears to be an insecure placeholder. Refusing to start.');
    process.exit(1);
  }
} else if (ENCRYPTION_SECRET && ENCRYPTION_SECRET.length < 32) {
  logger.fatal('ENCRYPTION_SECRET must be at least 32 characters. Refusing to start.');
  process.exit(1);
}

// Fallback secret strictly for NODE_ENV=test
const activeSecret = ENCRYPTION_SECRET || 'test_only_ephemeral_sipwise_encryption_key_32chars';

function getUserKey(userId: string): Buffer {
  return crypto.createHmac('sha256', activeSecret).update(userId).digest();
}

export interface EncryptedPayload {
  v?: number;
  iv: string;
  tag: string;
  encryptedData: string;
}

/**
 * Thrown when AES-256-GCM authentication tag verification fails or the ciphertext
 * cannot be decrypted. Callers must surface this as a 422 to the client — showing
 * empty state silently is not acceptable.
 */
export class DecryptionError extends Error {
  constructor(cause?: unknown) {
    super('Data decryption failed — the encryption key may have changed or data may be corrupt');
    this.name = 'DecryptionError';
    if (cause instanceof Error) {
      this.cause = cause;
    }
  }
}

export function encryptData(data: unknown, userId: string, aadContext?: string): EncryptedPayload | null {
  if (data === null || data === undefined) return null;

  const key = getUserKey(userId);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aadContext) {
    cipher.setAAD(Buffer.from(`${userId}:${aadContext}`, 'utf8'));
  }

  const text = JSON.stringify(data);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');

  const tag = cipher.getAuthTag().toString('hex');

  return {
    ...(aadContext ? { v: 2 } : {}),
    iv: iv.toString('hex'),
    tag,
    encryptedData: encrypted,
  };
}

export function decryptData(payload: unknown, userId: string, aadContext?: string): unknown {
  if (!payload || typeof payload !== 'object') return payload;

  const p = payload as Record<string, unknown>;
  if (typeof p.iv !== 'string' || typeof p.tag !== 'string' || typeof p.encryptedData !== 'string') {
    // Return payload directly for backwards compatibility with plaintext columns
    return payload;
  }

  try {
    const key = getUserKey(userId);
    const iv = Buffer.from(p.iv, 'hex');
    const tag = Buffer.from(p.tag, 'hex');
    if (iv.length !== 12 || tag.length !== 16) {
      throw new Error('Invalid AES-256-GCM IV or auth tag length');
    }
    const encryptedText = Buffer.from(p.encryptedData, 'hex');

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    if (p.v === 2 && aadContext) {
      decipher.setAAD(Buffer.from(`${userId}:${aadContext}`, 'utf8'));
    }
    decipher.setAuthTag(tag);

    let decrypted = decipher.update(encryptedText);
    decrypted = Buffer.concat([decrypted, decipher.final()]);

    return JSON.parse(decrypted.toString('utf8'));
  } catch (err) {
    throw new DecryptionError(err);
  }
}

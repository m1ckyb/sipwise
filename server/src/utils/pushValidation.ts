/**
 * Strict SSRF-safe validation for Web Push subscription endpoints.
 */

const ALLOWED_PUSH_HOST_PATTERNS: RegExp[] = [
  /(^|\.)fcm\.googleapis\.com$/i,
  /(^|\.)android\.googleapis\.com$/i,
  /(^|\.)push\.services\.mozilla\.com$/i,
  /(^|\.)web\.push\.apple\.com$/i,
  /(^|\.)notify\.windows\.com$/i,
  /(^|\.)push\.apple\.com$/i,
];

export const MAX_PUSH_ENDPOINT_LENGTH = 2048;

export function isValidPushEndpoint(raw: string): boolean {
  if (!raw || raw.length > MAX_PUSH_ENDPOINT_LENGTH) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;
    return ALLOWED_PUSH_HOST_PATTERNS.some((pattern) => pattern.test(parsed.hostname));
  } catch {
    return false;
  }
}

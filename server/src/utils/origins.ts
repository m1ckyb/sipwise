/**
 * Centralized, normalized origin parsing shared by CORS and CSRF middleware.
 */
export function getAllowedOrigins(): string[] {
  const raw = process.env.ALLOWED_ORIGINS || '';
  const origins: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      origins.push(new URL(trimmed).origin);
    } catch {
      // Ignore malformed entries rather than matching raw strings inconsistently
    }
  }
  return Array.from(new Set(origins));
}

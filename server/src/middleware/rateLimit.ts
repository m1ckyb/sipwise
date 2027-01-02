import type { Context } from 'hono';
import { db } from '../db.js';
import { getConnInfo } from '@hono/node-server/conninfo';
import { logger } from '../utils/logger.js';

export function getClientIp(c: Context): string {
  if (process.env.TRUST_PROXY === 'true') {
    const xRealIp = c.req.header('x-real-ip')?.trim();
    if (xRealIp) return xRealIp;

    // Take the rightmost entry (appended by the trusted edge proxy) rather than
    // the leftmost entry, which clients can spoof freely.
    const xffHeader = c.req.header('x-forwarded-for');
    if (xffHeader) {
      const hops = xffHeader.split(',').map((s) => s.trim()).filter(Boolean);
      const trustedHops = Math.max(1, parseInt(process.env.TRUSTED_PROXY_HOPS || '1', 10) || 1);
      const targetIndex = Math.max(0, hops.length - trustedHops);
      if (hops[targetIndex]) return hops[targetIndex];
    }
  }

  try {
    const connInfo = getConnInfo(c);
    if (connInfo.remote.address) {
      return connInfo.remote.address;
    }
  } catch {
    /* ignore */
  }

  return 'anon';
}

// In-Memory Fallback Implementation (bounded to prevent OOM under 200MB heap cap)
interface RateLimitEntry {
  count: number;
  resetAt: number;
}
const memoryStore = new Map<string, RateLimitEntry>();
const MAX_MEMORY_ENTRIES = 10_000;
const CLEANUP_INTERVAL_MS = 60_000;
let lastCleanup = Date.now();
let lastFallbackWarn = 0;

function purgeExpiredEntries() {
  const now = Date.now();
  if (now - lastCleanup < CLEANUP_INTERVAL_MS && memoryStore.size < MAX_MEMORY_ENTRIES) return;
  lastCleanup = now;
  for (const [k, entry] of memoryStore.entries()) {
    if (entry.resetAt <= now) {
      memoryStore.delete(k);
    }
  }
  // If still at capacity, evict oldest entries (Map preserves insertion order)
  if (memoryStore.size >= MAX_MEMORY_ENTRIES) {
    const excess = memoryStore.size - Math.floor(MAX_MEMORY_ENTRIES * 0.9);
    let evicted = 0;
    for (const k of memoryStore.keys()) {
      memoryStore.delete(k);
      evicted += 1;
      if (evicted >= excess) break;
    }
  }
}

function checkRateLimitInMemory(
  key: string,
  maxRequests = 60,
  windowSeconds = 60,
): { allowed: boolean; count: number; max: number; remaining: number; resetAt: number } {
  purgeExpiredEntries();
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const entry = memoryStore.get(key);

  if (!entry || entry.resetAt <= now) {
    const newEntry = { count: 1, resetAt: now + windowMs };
    memoryStore.delete(key);
    memoryStore.set(key, newEntry);
    return { allowed: true, count: 1, max: maxRequests, remaining: Math.max(0, maxRequests - 1), resetAt: newEntry.resetAt };
  }

  entry.count += 1;
  const remaining = Math.max(0, maxRequests - entry.count);
  return { allowed: entry.count <= maxRequests, count: entry.count, max: maxRequests, remaining, resetAt: entry.resetAt };
}

export async function checkRateLimit(
  key: string,
  maxRequests = 60,
  windowSeconds = 60,
): Promise<{ allowed: boolean; count: number; max: number; remaining: number; resetAt: number }> {
  try {
    // Use Postgres now() consistently to eliminate Node/DB clock skew
    const { rows } = await db.query(
      `INSERT INTO sipwise_rate_limits (key, request_count, window_start)
       VALUES ($1, 1, now())
       ON CONFLICT (key) DO UPDATE SET
         request_count = CASE
           WHEN sipwise_rate_limits.window_start < now() - make_interval(secs => $2) THEN 1
           ELSE sipwise_rate_limits.request_count + 1
         END,
         window_start = CASE
           WHEN sipwise_rate_limits.window_start < now() - make_interval(secs => $2) THEN now()
           ELSE sipwise_rate_limits.window_start
         END
       RETURNING request_count, window_start`,
      [key, windowSeconds],
    );

    if (memoryStore.size > 0) {
      memoryStore.clear();
    }

    const count = rows[0]?.request_count || 1;
    const windowStart = new Date(rows[0]?.window_start || Date.now());
    const resetAt = windowStart.getTime() + windowSeconds * 1000;
    const remaining = Math.max(0, maxRequests - count);

    return { allowed: count <= maxRequests, count, max: maxRequests, remaining, resetAt };
  } catch (err) {
    const now = Date.now();
    if (now - lastFallbackWarn > 60_000) {
      lastFallbackWarn = now;
      logger.warn({ err }, 'Rate limiter DB query failed; falling back to bounded in-memory store');
    }
    return checkRateLimitInMemory(key, maxRequests, windowSeconds);
  }
}

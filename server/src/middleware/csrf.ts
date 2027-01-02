import type { MiddlewareHandler } from 'hono/types';
import { getAllowedOrigins } from '../utils/origins.js';

export const csrfProtection: MiddlewareHandler = async (c, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    return next();
  }

  // Non-browser API-key clients calling /api/v1/bac do not use cookie auth or send Origin/Referer
  if (c.req.path.startsWith('/api/v1/bac') && c.req.header('x-api-key')) {
    return next();
  }

  const allowedOrigins = getAllowedOrigins();

  if (allowedOrigins.length === 0) {
    // Fail closed unless explicitly running in development/test
    if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') {
      return c.json({ error: 'CSRF validation failed: server is misconfigured (ALLOWED_ORIGINS not set)' }, 403);
    }
    return next();
  }

  const origin = c.req.header('origin');
  const referer = c.req.header('referer');

  if (!origin && !referer) {
    return c.json({ error: 'CSRF validation failed: missing Origin and Referer headers' }, 403);
  }

  if (origin) {
    try {
      const originUrl = new URL(origin);
      if (!allowedOrigins.includes(originUrl.origin)) {
        return c.json({ error: 'CSRF validation failed: invalid origin' }, 403);
      }
    } catch {
      return c.json({ error: 'CSRF validation failed: malformed origin' }, 403);
    }
  }

  if (referer) {
    try {
      const refererUrl = new URL(referer);
      if (!allowedOrigins.includes(refererUrl.origin)) {
        return c.json({ error: 'CSRF validation failed: invalid referer' }, 403);
      }
    } catch {
      return c.json({ error: 'CSRF validation failed: malformed referer' }, 403);
    }
  }

  await next();
};

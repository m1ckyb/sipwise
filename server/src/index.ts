import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { routePath } from 'hono/route';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { Registry, collectDefaultMetrics, Counter, Histogram } from 'prom-client';

import authRoutes from './routes/auth.js';
import dataRoutes from './routes/data.js';
import pushRoutes from './routes/push.js';
import logsRoutes from './routes/logs.js';
import apiRoutes from './routes/api.js';
import apiKeysRoutes from './routes/apiKeys.js';
import { startCron, stopCron } from './cron/checkAlerts.js';
import { db, runMigrations } from './db.js';
import { logger } from './utils/logger.js';
import { getAllowedOrigins } from './utils/origins.js';
import { requestId } from './middleware/requestId.js';
import { csrfProtection } from './middleware/csrf.js';
import type { Env } from './types.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version?: string };
const APP_VERSION = pkg.version || '0.0.0';

const register = new Registry();
collectDefaultMetrics({ register });

const httpRequestsTotal = new Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status'],
  registers: [register],
});

const httpRequestDurationMs = new Histogram({
  name: 'http_request_duration_ms',
  help: 'Duration of HTTP requests in ms',
  labelNames: ['method', 'route', 'status'],
  buckets: [10, 50, 100, 500, 1000, 5000],
  registers: [register],
});

const app = new Hono<Env>();

// Middleware — order matters
app.use('*', requestId);

app.use('*', async (c, next) => {
  if (c.req.path === '/api/metrics' || c.req.path === '/api/health') return next();
  const start = performance.now();
  await next();
  const duration = performance.now() - start;
  const status = c.res.status;
  // Use Hono's matched route pattern and collapse 404s to avoid unbounded Prometheus cardinality
  const route = status === 404 ? '__unmatched__' : (routePath(c, -1) || '__unmatched__');

  httpRequestsTotal.inc({ method: c.req.method, route, status });
  httpRequestDurationMs.observe({ method: c.req.method, route, status }, duration);
  logger.info(
    { requestId: c.get('requestId'), method: c.req.method, route, status, durationMs: Math.round(duration) },
    'HTTP request',
  );
});

app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none';");
  await next();
});

app.use('*', cors({
  origin: (origin) => {
    const allowed = getAllowedOrigins();
    if (allowed.length === 0) {
      return origin === 'http://localhost:8080' || origin === 'https://localhost' ? origin : '';
    }
    return allowed.includes(origin) ? origin : '';
  },
  allowHeaders: ['Authorization', 'Content-Type', 'X-API-Key', 'X-Idempotency-Key', 'X-Request-Id'],
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  credentials: true,
}));

app.use('*', bodyLimit({ maxSize: 1024 * 1024 }));
app.use('*', csrfProtection);

// Health check — verifies DB connectivity
app.get('/api/health', async (c) => {
  try {
    await db.query('SELECT 1');
    return c.json({ status: 'ok', db: 'ok', version: APP_VERSION });
  } catch (err) {
    logger.error({ err, requestId: c.get('requestId') }, 'Health check failed');
    return c.json({ status: 'degraded', db: 'error', version: APP_VERSION }, 503);
  }
});

// Prometheus metrics — optionally guarded by METRICS_TOKEN (also blocked externally by edge proxy)
app.get('/api/metrics', async (c) => {
  const metricsToken = process.env.METRICS_TOKEN;
  if (metricsToken) {
    const authHeader = c.req.header('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const a = crypto.createHash('sha256').update(token).digest();
    const b = crypto.createHash('sha256').update(metricsToken).digest();
    if (!crypto.timingSafeEqual(a, b)) {
      return c.json({ error: 'Forbidden' }, 403);
    }
  }
  c.header('Content-Type', register.contentType);
  return c.body(await register.metrics());
});

// Routes
app.route('/api/v1/auth', authRoutes);
app.route('/api/v1/data', dataRoutes);
app.route('/api/v1/push-subscriptions', pushRoutes);
app.route('/api/v1/logs', logsRoutes);
app.route('/api/v1/bac', apiRoutes);
app.route('/api/v1/keys', apiKeysRoutes);

// 404 fallback
app.notFound((c) => c.json({ error: 'Not found' }, 404));

// Error handler
app.onError((err, c) => {
  logger.error({ err, requestId: c.get('requestId'), path: c.req.path }, 'Unhandled error');
  return c.json({ error: 'Internal server error' }, 500);
});

const parsedPort = parseInt(process.env.PORT || '3000', 10);
const port = Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 3000;

let server: ServerType | null = null;

async function start() {
  try {
    await runMigrations();
  } catch (err) {
    logger.fatal({ err }, 'Database migration failed on startup');
    process.exit(1);
  }

  server = serve({ fetch: app.fetch, port }, (info) => {
    logger.info({ port: info.port, version: APP_VERSION }, 'SipWise API server started');
    startCron();
  });
}

void start();

// Graceful shutdown
let shuttingDown = false;

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down gracefully...');

  await stopCron();

  const finalize = () => {
    db.end().then(() => {
      logger.info('Database pool closed');
      process.exit(0);
    }).catch((err) => {
      logger.error({ err }, 'Error closing database pool');
      process.exit(1);
    });
  };

  if (server) {
    server.close(() => {
      logger.info('HTTP server closed');
      finalize();
    });
    // Close idle keep-alive sockets immediately so shutdown doesn't stall until the 10s force-kill
    if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
  } else {
    finalize();
  }

  // Force shutdown after 10s
  setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled Promise Rejection');
});

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught Exception');
  process.exit(1);
});

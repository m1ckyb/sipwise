import crypto from 'node:crypto';
import type { MiddlewareHandler } from 'hono/types';
import type { Env } from '../types.js';

const SAFE_REQUEST_ID = /^[a-zA-Z0-9._-]{1,64}$/;

export const requestId: MiddlewareHandler<Env> = async (c, next) => {
  const incoming = c.req.header('x-request-id');
  const id = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
  c.set('requestId', id);
  c.header('x-request-id', id);
  await next();
};

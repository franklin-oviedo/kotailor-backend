import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { normalizeIp } from '@nestjs/throttler/dist/ip.js';
import type { MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { createDatabase } from '../database.js';
import type { WorkerBindings } from '../index.js';
import type { SqlClient } from '../workshops/service.js';

export type ProtectionDatabase = SqlClient & { $disconnect(): Promise<void> };
export type ProtectionDatabaseFactory = (url: string) => ProtectionDatabase;
export const protectionDatabase: ProtectionDatabaseFactory = createDatabase;
type Env = { Bindings: WorkerBindings };
type Result = { hits: number; reset: number; blocked: boolean; retry: number };

const sensitiveRoutes = new Set([
  'GET /api/auth/google',
  'GET /api/auth/google/client',
  'POST /api/admin/invitations',
  'POST /api/workshops/:workshopId/administrator-invitations',
  'POST /api/workshops/:workshopId/staff-invitations',
  'POST /api/workshops/:workshopId/employees/:employeeId/remove',
  'POST /api/workshops/:workshopId/customer-invitations',
  'POST /api/workshops/:workshopId/customers/:customerId/customer-invitations/revoke',
  'POST /api/workshops/:workshopId/customers/:customerId/portal-access/:action',
  'POST /api/workshops/:workshopId/customers/:customerId/email-change',
  'POST /api/invitations/stage',
  'POST /api/public/requests',
]);
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export function rateLimit(factory: ProtectionDatabaseFactory = protectionDatabase): MiddlewareHandler<Env> {
  return async (c, next) => {
    let db: ProtectionDatabase | undefined;
    let result: Result;
    let limit: number;
    try {
      const url = c.env.DATABASE_URL?.trim();
      const secret = c.env.SESSION_SECRET?.trim();
      if (!url || !secret || secret.length < 32) throw new Error('Missing protection configuration');
      let address = c.req.header('CF-Connecting-IP');
      if (!address && c.env.ENVIRONMENT === 'development' && new URL(c.req.url).hostname === 'localhost') {
        address = '127.0.0.1';
      }
      if (!address || !isIP(address) || address.includes('%')) throw new Error('Missing trusted client address');
      const route = matchedRoutes(c).findLast((entry) => entry.method !== 'ALL');
      const requestedMethod = c.req.method === 'HEAD' ? 'GET' : c.req.method;
      const method = methods.has(requestedMethod) ? requestedMethod : 'OTHER';
      const scope = `${method} ${route?.path ?? 'unmatched'}`;
      limit = sensitiveRoutes.has(scope) ? 15 : 120;
      const bucket = createHmac('sha256', secret).update(`rate:v1\0${scope}\0${normalizeIp(address)}`).digest('hex');
      db = factory(url);
      const rows = await db.$queryRaw<Result[]>`
        SELECT total_hits AS hits, reset_seconds AS reset, blocked, retry_seconds AS retry
        FROM consume_worker_rate_limit(${bucket}::text, ${limit}::integer)
      `;
      result = rows[0];
      if (!result || !Number.isInteger(result.hits) || result.hits < 1 || result.hits > limit + 1 ||
          !Number.isInteger(result.reset) || result.reset < 1 || result.reset > 60 ||
          typeof result.blocked !== 'boolean' || !Number.isInteger(result.retry) ||
          result.retry < (result.blocked ? 1 : 0) || result.retry > 60 ||
          result.blocked !== (result.hits > limit)) {
        throw new Error('Invalid rate limit result');
      }
    } catch (error) {
      console.error('Worker rate limiter unavailable', error instanceof Error ? error.name : 'UnknownError');
      c.header('Cache-Control', 'no-store');
      return c.json({ statusCode: 503, message: 'Request protection temporarily unavailable' }, 503);
    } finally {
      if (db) {
        try {
          await db.$disconnect();
        } catch (error) {
          console.error('Worker rate limiter cleanup failed', error instanceof Error ? error.name : 'UnknownError');
        }
      }
    }
    if (result.blocked) {
      c.header('Cache-Control', 'no-store');
      c.header('Retry-After', String(result.retry));
      return c.json({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }, 429);
    }
    c.header('X-RateLimit-Limit', String(limit));
    c.header('X-RateLimit-Remaining', String(Math.max(0, limit - result.hits)));
    c.header('X-RateLimit-Reset', String(result.reset));
    await next();
  };
}

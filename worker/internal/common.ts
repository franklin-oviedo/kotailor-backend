import { getCookie } from 'hono/cookie';
import type { Context } from 'hono';
import { readAuthConfig } from '../auth/config.js';
import { readSessionId } from '../auth/cookie.js';
import { SESSION_COOKIE, SESSION_DURATION_MS, type SessionData } from '../auth/types.js';
import { createDatabase } from '../database.js';
import type { WorkerBindings } from '../index.js';
import type { WorkshopsDatabase } from '../workshops/service.js';
import { isPrivacyReviewWrite } from '../../src/subscriptions/subscription-write-policy.js';

export type Env = { Bindings: WorkerBindings };
export type Database = WorkshopsDatabase;
export type DatabaseFactory = (url: string) => Database;
export const defaultFactory: DatabaseFactory = (url) => createDatabase(url) as unknown as Database;

export class HttpError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 503, message: string) { super(message); }
}
export function fail(status: HttpError['status'], message: string): never { throw new HttpError(status, message); }
export function errorResponse(c: Context<Env>, error: HttpError): Response {
  const label = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 503: 'Service Unavailable' }[error.status];
  return c.json({ message: error.message, error: label, statusCode: error.status }, error.status);
}
export function id(c: Context<Env>, name: string): string {
  const value = c.req.param(name);
  if (!value || !/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i.test(value)) {
    return fail(400, 'Validation failed (uuid is expected)');
  }
  return value;
}
export function query(c: Context<Env>, name: string): string | string[] | undefined {
  const values = c.req.queries(name);
  return values?.length === 1 ? values[0] : values;
}
export function pageOptions(page: unknown, pageSize: unknown): { page: number; size: number } {
  const requested = page === undefined ? 1 : Number(page);
  const size = pageSize === undefined ? 100 : Number(pageSize);
  if ((page !== undefined && (typeof page !== 'string' || !/^[1-9]\d*$/.test(page)))
    || (pageSize !== undefined && typeof pageSize !== 'string')
    || !Number.isSafeInteger(requested) || (pageSize !== undefined && ![10, 25, 50, 100].includes(size))) {
    return fail(400, 'Invalid pagination');
  }
  return { page: requested, size };
}
export function searchTerm(search: unknown): string {
  if (search !== undefined && (typeof search !== 'string' || search.length > 120)) return fail(400, 'Invalid search');
  return `%${typeof search === 'string' ? search.trim().replace(/[\\%_]/g, '\\$&') : ''}%`;
}
export type PageRow<T> = { rows: T[]; total: number; page: number };
export function pageResult<T>(row: PageRow<T>, size: number) {
  return { pagination: { page: row.page, pageSize: size, total: row.total }, hasMore: row.page * size < row.total };
}
export async function membership(db: Database, user: string, workshop: string): Promise<void> {
  const rows = await db.$queryRaw<unknown[]>`
    SELECT 1 FROM workshop_memberships WHERE user_id = ${user}::uuid AND workshop_id = ${workshop}::uuid
  `;
  if (!rows.length) fail(403, 'Workshop access denied');
}
export async function withSession(
  c: Context<Env>, factory: DatabaseFactory,
  handler: (db: Database, user: string, origin: string, sessionId: string) => Promise<Response>,
  allowCustomer = false,
): Promise<Response> {
  c.header('Cache-Control', 'no-store');
  let db: Database | undefined;
  try {
    const config = readAuthConfig(c.env);
    db = factory(config.databaseUrl);
    const sid = readSessionId(getCookie(c, SESSION_COOKIE), config.sessionSecret);
    const rows = sid ? await db.$queryRaw<{ sess: SessionData }[]>`
      SELECT sess FROM sessions WHERE sid = ${sid} AND expire >= to_timestamp(${Math.floor(Date.now() / 1000)})
      AND (sess->>'authDestination' IS DISTINCT FROM 'client_portal' OR EXISTS (
        SELECT 1 FROM app_users u WHERE u.id::text = sess->>'userId'
          AND CASE WHEN json_typeof(sess->'authenticatedUntil') = 'number'
            THEN (sess->>'authenticatedUntil')::numeric - ${SESSION_DURATION_MS} > u.portal_sessions_revoked_at_ms
            ELSE false END
      ))
      AND (
        EXISTS (SELECT 1 FROM workshop_memberships m WHERE m.user_id::text = sess->>'userId')
        OR (${allowCustomer}::boolean AND EXISTS (
          SELECT 1 FROM customer_account_links l WHERE l.user_id::text = sess->>'userId' AND l.suspended_at IS NULL
        ))
      )
    ` : [];
    const session = rows[0]?.sess;
    if (!sid || !session?.userId || !session.authenticatedUntil || session.authenticatedUntil <= Date.now()) {
      return fail(401, 'Sign in with Google to continue');
    }
    const workshopId = c.req.param('workshopId');
    const subscriptionControl = c.req.path.includes('/subscription/');
    if (workshopId && ['POST','PUT','PATCH','DELETE'].includes(c.req.method) && !subscriptionControl
      && !isPrivacyReviewWrite(c.req.method, c.req.path)) {
      const writable = await db.$queryRaw<{ writable: boolean }[]>`
        SELECT COALESCE(workshop_subscription_can_write(${workshopId}::uuid), false) AS writable
      `;
      if (!writable[0]?.writable) {
        return fail(409, 'Subscription is expired or read-only');
      }
    }
    return await handler(db, session.userId, config.frontendOrigin, sid);
  } catch (error) {
    if (error instanceof HttpError) return errorResponse(c, error);
    const candidate = error as { code?: unknown; meta?: { code?: unknown } };
    const code = [candidate.code, candidate.meta?.code].find(
      (value): value is string => typeof value === 'string' && /^[A-Z0-9]+$/.test(value),
    );
    console.error('Worker internal handler failed', error instanceof Error ? error.name : 'UnknownError', code ?? '');
    return c.json({ statusCode: 500, message: 'Internal server error' }, 500);
  } finally {
    if (db) {
      try {
        await db.$disconnect();
      } catch (error) {
        console.error('Worker internal database cleanup failed', error instanceof Error ? error.name : 'UnknownError');
      }
    }
  }
}
export function withPortalSession(
  c: Context<Env>, factory: DatabaseFactory,
  handler: (db: Database, user: string, origin: string, sessionId: string) => Promise<Response>,
): Promise<Response> {
  return withSession(c, factory, handler, true);
}
export function origin(c: Context<Env>, allowed: string): void {
  if (c.req.header('Origin') !== allowed) fail(403, 'Invalid request origin');
}
export async function body(c: Context<Env>): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('Content-Type') ?? '')) return undefined;
  const text = await c.req.text();
  if (!text.length) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return fail(400, error.message);
    throw error;
  }
}

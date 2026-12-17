import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import {
  customerInvitationSchema, platformInvitationSchema, PlatformInviteKind, stageInvitationSchema, workshopSchema,
} from '../../src/workshops/invitation.schema.js';
import { readAuthConfig, type AuthConfig } from '../auth/config.js';
import { newSessionId, readSessionId, signSessionId } from '../auth/cookie.js';
import { SESSION_COOKIE, SESSION_DURATION_MS, type SessionData } from '../auth/types.js';
import { createDatabase } from '../database.js';
import type { WorkerBindings } from '../index.js';
import { hashToken, WorkshopError, WorkshopsService, type WorkshopsDatabase } from './service.js';

type Env = { Bindings: WorkerBindings };
type Session = { sid?: string; data?: SessionData };
export type WorkshopsDatabaseFactory = (databaseUrl: string) => WorkshopsDatabase;

const uuid = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;

function fail(status: 400 | 401 | 403 | 409, message: string): never {
  throw new WorkshopError(status, message);
}

function sendError(context: Context<Env>, status: 400 | 401 | 403 | 409, message: string): Response {
  const label = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 409: 'Conflict' }[status];
  return context.json({ message, error: label, statusCode: status }, status);
}

function workshopId(context: Context<Env>): string {
  const id = context.req.param('workshopId');
  if (!id || !uuid.test(id)) return fail(400, 'Validation failed (uuid is expected)');
  return id;
}

function requireOrigin(context: Context<Env>, config: AuthConfig): void {
  if (context.req.header('Origin') !== config.frontendOrigin) fail(403, 'Invalid request origin');
}

async function jsonBody(context: Context<Env>): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(context.req.header('Content-Type') ?? '')) return undefined;
  const text = await context.req.text();
  if (!text.length) return {};
  const index = text.split('').findIndex((char) => char !== ' ' && char !== '\t' && char !== '\n' && char !== '\r');
  if (index < 0 || (text[index] !== '{' && text[index] !== '[')) {
    const partial = index < 0 ? '' : text.substring(0, index) + '#'.repeat(text.length - index);
    try { JSON.parse(partial); } catch (error) {
      if (error instanceof SyntaxError) {
        throw new SyntaxError(error.message.replace(/#+/g, (placeholder) => text.substring(index, index + placeholder.length)));
      }
      throw error;
    }
  }
  return JSON.parse(text) as unknown;
}

async function getSession(context: Context<Env>, config: AuthConfig, db: WorkshopsDatabase): Promise<Session> {
  const sid = readSessionId(getCookie(context, SESSION_COOKIE), config.sessionSecret);
  if (!sid) return {};
  const rows = await db.$queryRaw<{ sess: SessionData }[]>`
    SELECT sess FROM sessions WHERE sid = ${sid} AND expire >= to_timestamp(${Math.floor(Date.now() / 1000)})
  `;
  return rows.length ? { sid, data: rows[0].sess } : {};
}

function requireUser(session: Session): string {
  if (!session.data?.userId || !session.data.authenticatedUntil || session.data.authenticatedUntil <= Date.now()) {
    return fail(401, 'Sign in with Google to continue');
  }
  return session.data.userId;
}

async function stageSession(context: Context<Env>, config: AuthConfig, db: WorkshopsDatabase, session: Session, hash: string): Promise<void> {
  if (session.sid) {
    const updated = await db.$queryRaw<{ sid: string }[]>`
      UPDATE sessions SET sess = jsonb_set(sess::jsonb, '{pendingInvitation}', to_jsonb(${hash}::text), true)::json
      WHERE sid = ${session.sid} AND expire >= to_timestamp(${Math.floor(Date.now() / 1000)}) RETURNING sid
    `;
    if (updated.length) return;
  }
  const sid = newSessionId();
  const expiresAt = Date.now() + SESSION_DURATION_MS;
  const data = JSON.stringify({
    cookie: { originalMaxAge: SESSION_DURATION_MS, expires: new Date(expiresAt).toISOString(),
      secure: config.production, httpOnly: true, path: '/', sameSite: 'lax' },
    pendingInvitation: hash,
  });
  await db.$queryRaw<{ sid: string }[]>`
    INSERT INTO sessions (sid, sess, expire)
    VALUES (${sid}, ${data}::json, to_timestamp(${Math.ceil(expiresAt / 1000)})) RETURNING sid
  `;
  setCookie(context, SESSION_COOKIE, signSessionId(sid, config.sessionSecret), {
    path: '/', httpOnly: true, secure: config.production, sameSite: 'Lax', expires: new Date(expiresAt),
  });
}

async function clearPending(db: WorkshopsDatabase, session: Session): Promise<void> {
  if (!session.sid || !session.data?.pendingInvitation) return;
  await db.$queryRaw<{ sid: string }[]>`
    UPDATE sessions SET sess = (sess::jsonb - 'pendingInvitation')::json
    WHERE sid = ${session.sid} AND sess->>'pendingInvitation' = ${session.data.pendingInvitation}
      AND expire >= to_timestamp(${Math.floor(Date.now() / 1000)}) RETURNING sid
  `;
}

export function createWorkshopsRoutes(
  factory: WorkshopsDatabaseFactory = (url) => createDatabase(url) as unknown as WorkshopsDatabase,
) {
  const routes = new Hono<Env>();
  const limit = bodyLimit({
    maxSize: 100 * 1024,
    onError: (context) => context.json({ statusCode: 413, message: 'request entity too large' }, 413),
  });
  routes.use('*', async (context, next) => {
    if (context.req.method === 'POST' && /^application\/json(?:\s*;|$)/i.test(context.req.header('Content-Type') ?? '')) {
      return limit(context, async () => {
        try { await jsonBody(context); } catch (error) {
          if (error instanceof SyntaxError) {
            context.res = sendError(context, 400, error.message);
            return;
          }
          throw error;
        }
        await next();
      });
    }
    return next();
  });

  async function handle(
    context: Context<Env>,
    handler: (service: WorkshopsService, config: AuthConfig, db: WorkshopsDatabase, session: Session) => Promise<Response>,
  ): Promise<Response> {
    context.header('Cache-Control', 'no-store');
    let db: WorkshopsDatabase | undefined;
    try {
      const config = readAuthConfig(context.env);
      db = factory(config.databaseUrl);
      const session = await getSession(context, config, db);
      return await handler(new WorkshopsService(db, config.frontendOrigin), config, db, session);
    } catch (error) {
      if (error instanceof WorkshopError) return sendError(context, error.status, error.message);
      console.error('Worker workshop handler failed', error instanceof Error ? error.name : 'UnknownError');
      return context.json({ statusCode: 500, message: 'Internal server error' }, 500);
    } finally {
      if (db) {
        try {
          await db.$disconnect();
        } catch (error) {
          console.error('Worker workshop database cleanup failed', error instanceof Error ? error.name : 'UnknownError');
        }
      }
    }
  }

  routes.post('/admin/invitations', (context) => handle(context, async (service, config, _db, session) => {
    const user = requireUser(session);
    requireOrigin(context, config);
    const input = platformInvitationSchema.safeParse(await jsonBody(context));
    if (!input.success) return fail(400, 'Invalid invitation');
    return context.json(await service.invitePlatform(user, input.data), 201);
  }));

  routes.post('/workshops/:workshopId/administrator-invitations', (context) => handle(context, async (service, config, _db, session) => {
    const user = requireUser(session);
    const id = workshopId(context);
    requireOrigin(context, config);
    const input = platformInvitationSchema.safeParse(await jsonBody(context));
    if (!input.success || input.data.kind !== PlatformInviteKind.AuthorizeCreator) return fail(400, 'Invalid invitation');
    return context.json(await service.inviteOwner(user, id, input.data.email), 201);
  }));

  routes.post('/workshops/:workshopId/customer-invitations', (context) => handle(context, async (service, config, _db, session) => {
    const user = requireUser(session);
    const id = workshopId(context);
    requireOrigin(context, config);
    const input = customerInvitationSchema.safeParse(await jsonBody(context));
    if (!input.success) return fail(400, 'Invalid invitation');
    return context.json(await service.inviteCustomer(user, id, input.data.email), 201);
  }));

  routes.post('/invitations/stage', (context) => handle(context, async (service, config, db, session) => {
    requireOrigin(context, config);
    const input = stageInvitationSchema.safeParse(await jsonBody(context));
    if (!input.success) return fail(400, 'Invalid invitation');
    const hash = hashToken(input.data.token);
    await service.checkInvitation(hash);
    await stageSession(context, config, db, session, hash);
    return context.json({ staged: true }, 201);
  }));

  routes.get('/invitations/pending', (context) => handle(context, async (service, _config, _db, session) => {
    const user = requireUser(session);
    return context.json(await service.pending(user, session.data?.pendingInvitation ?? null));
  }));

  routes.post('/invitations/accept', (context) => handle(context, async (service, config, db, session) => {
    const user = requireUser(session);
    requireOrigin(context, config);
    const result = await service.accept(user, session.data?.pendingInvitation ?? null, await jsonBody(context));
    await clearPending(db, session);
    return context.json(result, 201);
  }));

  routes.get('/workshops/creation-permission', (context) => handle(context, async (service, _config, _db, session) => {
    const user = requireUser(session);
    return context.json(await service.creationPermission(user));
  }));

  routes.post('/workshops', (context) => handle(context, async (service, config, _db, session) => {
    const user = requireUser(session);
    requireOrigin(context, config);
    const input = workshopSchema.safeParse(await jsonBody(context));
    if (!input.success) return fail(400, 'Invalid workshop');
    return context.json(await service.createWorkshop(user, input.data.name), 201);
  }));

  return routes;
}

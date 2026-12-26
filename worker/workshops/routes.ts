import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import {
  customerAcceptanceSchema, customerInvitationSchema, platformInvitationSchema, revokeCustomerInvitationsSchema,
  staffInvitationSchema, stageInvitationSchema, workshopAdministratorInvitationSchema, workshopSchema,
} from '../../src/workshops/invitation.schema.js';
import { readAuthConfig, type AuthConfig } from '../auth/config.js';
import { newSessionId, readSessionId, signSessionId } from '../auth/cookie.js';
import { SESSION_COOKIE, SESSION_DURATION_MS, type SessionData } from '../auth/types.js';
import { createDatabase } from '../database.js';
import type { WorkerBindings } from '../index.js';
import { hashToken, WorkshopError, WorkshopsService, type WorkshopsDatabase } from './service.js';
import { EmployeeError, EmployeesService } from '../../src/workshops/employees.service.js';
import { AuditHistoryForbidden, AuditHistoryService } from '../../src/workshops/audit-history.service.js';
import { deliverInvitation } from '../../src/workshops/invitation-delivery.js';
import { InvitationListForbidden, InvitationListService, invitationListFilterSchema } from '../../src/workshops/invitation-list.service.js';
import { PlatformInvitationResendError, PlatformInvitationResendService } from '../../src/workshops/platform-invitation-resend.service.js';
import { readMailConfig, ZohoMail } from '../../src/public-requests/zoho-mail.js';
import { HttpError, pageOptions, query } from '../internal/common.js';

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

function customerId(context: Context<Env>): string {
  const id = context.req.param('customerId');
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

async function getSession(context: Context<Env>, config: AuthConfig, db: WorkshopsDatabase, allowCustomer: boolean): Promise<Session> {
  const sid = readSessionId(getCookie(context, SESSION_COOKIE), config.sessionSecret);
  if (!sid) return {};
  const rows = await db.$queryRaw<{ sess: SessionData }[]>`
    SELECT sess FROM sessions WHERE sid = ${sid} AND expire >= to_timestamp(${Math.floor(Date.now() / 1000)})
    AND (sess->>'authDestination' IS DISTINCT FROM 'client_portal' OR sess->>'userId' IS NULL OR EXISTS (
      SELECT 1 FROM app_users u WHERE u.id::text = sess->>'userId'
        AND CASE WHEN json_typeof(sess->'authenticatedUntil') = 'number'
          THEN (sess->>'authenticatedUntil')::numeric - ${SESSION_DURATION_MS} > u.portal_sessions_revoked_at_ms
          ELSE false END
    ))
    AND (
      sess->>'userId' IS NULL OR EXISTS (
        SELECT 1 FROM workshop_memberships m WHERE m.user_id::text = sess->>'userId'
      )
      OR EXISTS (
        SELECT 1 FROM platform_administrators p WHERE p.user_id::text = sess->>'userId'
      )
      OR EXISTS (
        SELECT 1 FROM workshop_creation_grants g
        WHERE g.user_id::text = sess->>'userId' AND g.used_at IS NULL
      )
      OR EXISTS (
        SELECT 1 FROM administrator_invitations i
        JOIN app_users u ON u.id::text = sess->>'userId'
        WHERE i.token_hash = sess->>'pendingInvitation' AND i.kind IN ('workshop_creator', 'workshop_member')
          AND lower(i.recipient_email) = lower(u.email) AND i.expires_at > now()
          AND i.accepted_at IS NULL
          AND (
            (i.issued_by_platform AND EXISTS (
              SELECT 1 FROM platform_administrators p WHERE p.user_id = i.created_by
            ))
            OR (i.kind = 'workshop_member' AND NOT i.issued_by_platform AND EXISTS (
              SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = i.workshop_id
                AND m.user_id = i.created_by AND m.role = 'owner'
            ))
          )
      )
      OR (${allowCustomer}::boolean AND sess->>'authDestination' = 'client_portal' AND (
        EXISTS (SELECT 1 FROM customer_account_links l WHERE l.user_id::text = sess->>'userId' AND l.suspended_at IS NULL)
        OR EXISTS (
          SELECT 1 FROM customer_invitations i
          JOIN app_users u ON u.id::text = sess->>'userId'
          JOIN customers c ON c.id = i.customer_id AND c.workshop_id = i.workshop_id
          WHERE i.token_hash = sess->>'pendingInvitation' AND lower(i.recipient_email) = lower(u.email)
            AND lower(c.email) = lower(i.recipient_email) AND i.expires_at > now()
            AND i.accepted_at IS NULL AND i.revoked_at IS NULL
            AND EXISTS (SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = i.workshop_id
              AND m.user_id = i.created_by AND m.role IN ('owner', 'manager'))
        )
        OR EXISTS (
          SELECT 1 FROM customer_email_changes e
          JOIN app_users u ON u.id::text = sess->>'userId'
          JOIN customers c ON c.id = e.customer_id AND c.workshop_id = e.workshop_id
          WHERE e.token_hash = sess->>'pendingInvitation' AND lower(e.new_email) = lower(u.email)
            AND c.email IS NOT DISTINCT FROM e.previous_email
            AND e.expires_at > clock_timestamp() AND e.cancelled_at IS NULL AND e.verified_at IS NULL
            AND EXISTS (SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = e.workshop_id
              AND m.user_id = e.requested_by AND m.role IN ('owner', 'manager'))
        )
      ))
    )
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
    allowCustomer = false,
  ): Promise<Response> {
    context.header('Cache-Control', 'no-store');
    let db: WorkshopsDatabase | undefined;
    try {
      const config = readAuthConfig(context.env);
      db = factory(config.databaseUrl);
      const session = await getSession(context, config, db, allowCustomer);
      if (context.req.param('workshopId') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(context.req.method)) {
        requireUser(session);
        const writable = await db.$queryRaw<{ writable: boolean }[]>`
          SELECT COALESCE(workshop_subscription_can_write(${workshopId(context)}::uuid), false) AS writable
        `;
        if (!writable[0]?.writable) fail(409, 'Subscription is expired or read-only');
      }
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

  routes.post('/admin/invitations', (context) => handle(context, async (service, config, db, session) => {
    const user = requireUser(session);
    requireOrigin(context, config);
    const input = platformInvitationSchema.safeParse(await jsonBody(context));
    if (!input.success) return fail(400, 'Invalid invitation');
    const invitation = await service.invitePlatform(user, input.data);
    return context.json(await deliverInvitation(db, () => new ZohoMail(readMailConfig(context.env), db), invitation,
      input.data.kind === 'create_workshop' ? 'owner' : 'creator', (message) => console.warn(message)), 201);
  }));

  routes.get('/admin/invitations', (context) => handle(context, async (_service, _config, db, session) => {
    const filter = invitationListFilterSchema.safeParse({ status: query(context, 'status') });
    if (!filter.success) return fail(400, 'Invalid invitation filters');
    try {
      const { page, size } = pageOptions(query(context, 'page'), query(context, 'pageSize'));
      return context.json(await new InvitationListService(db)
        .listPlatform(requireUser(session), filter.data.status, page, size));
    } catch (error) {
      if (error instanceof InvitationListForbidden) throw new WorkshopError(403, error.message);
      if (error instanceof HttpError && error.status === 400) throw new WorkshopError(400, error.message);
      throw error;
    }
  }));

  routes.post('/admin/invitations/:invitationId/resend', (context) => handle(context, async (_service, config, db, session) => {
    const user = requireUser(session);
    requireOrigin(context, config);
    const id = context.req.param('invitationId');
    if (!id || !uuid.test(id)) return fail(400, 'Validation failed (uuid is expected)');
    if (!customerAcceptanceSchema.safeParse(await jsonBody(context)).success) return fail(400, 'Invalid request');
    try {
      const { audience, ...invitation } = await new PlatformInvitationResendService(db, config.frontendOrigin).resend(user, id);
      return context.json(await deliverInvitation(db, () => new ZohoMail(readMailConfig(context.env), db), invitation,
        audience, (message) => console.warn(message)), 201);
    } catch (error) {
      if (error instanceof PlatformInvitationResendError) throw new WorkshopError(error.status, error.message);
      throw error;
    }
  }));

  routes.post('/workshops/:workshopId/administrator-invitations', (context) => handle(context, async (service, config, db, session) => {
    const user = requireUser(session);
    const id = workshopId(context);
    requireOrigin(context, config);
    const input = workshopAdministratorInvitationSchema.safeParse(await jsonBody(context));
    if (!input.success) return fail(400, 'Invalid invitation');
    const invitation = await service.inviteOwner(user, id, input.data.email, input.data.resend);
    return context.json(await deliverInvitation(db, () => new ZohoMail(readMailConfig(context.env), db), invitation,
      'owner', (message) => console.warn(message)), 201);
  }));

  routes.post('/workshops/:workshopId/staff-invitations', (context) => handle(context, async (service, config, db, session) => {
    const user = requireUser(session);
    const id = workshopId(context);
    requireOrigin(context, config);
    const input = staffInvitationSchema.safeParse(await jsonBody(context));
    if (!input.success) return fail(400, 'Invalid invitation');
    const invitation = await service.inviteStaff(user, id, input.data.email, input.data.resend);
    return context.json(await deliverInvitation(db, () => new ZohoMail(readMailConfig(context.env), db), invitation,
      'staff', (message) => console.warn(message)), 201);
  }));

  routes.get('/workshops/:workshopId/employees', (context) => handle(context, async (_service, _config, db, session) => {
    try {
      const { page, size } = pageOptions(query(context, 'page'), query(context, 'pageSize'));
      return context.json(await new EmployeesService(db).list(workshopId(context), requireUser(session), page, size));
    }
    catch (error) {
      if (error instanceof EmployeeError) throw new WorkshopError(error.status, error.message);
      if (error instanceof HttpError && error.status === 400) throw new WorkshopError(400, error.message);
      throw error;
    }
  }));

  routes.get('/workshops/:workshopId/audit-events', (context) => handle(context, async (_service, _config, db, session) => {
    try {
      const { page, size } = pageOptions(query(context, 'page'), query(context, 'pageSize'));
      return context.json(await new AuditHistoryService(db).list(workshopId(context), requireUser(session), page, size));
    } catch (error) {
      if (error instanceof AuditHistoryForbidden) throw new WorkshopError(403, error.message);
      if (error instanceof HttpError && error.status === 400) throw new WorkshopError(400, error.message);
      throw error;
    }
  }));

  routes.get('/workshops/:workshopId/invitations', (context) => handle(context, async (_service, _config, db, session) => {
    const filter = invitationListFilterSchema.safeParse({ kind: query(context, 'kind'), status: query(context, 'status') });
    if (!filter.success) return fail(400, 'Invalid invitation filters');
    try {
      const { page, size } = pageOptions(query(context, 'page'), query(context, 'pageSize'));
      return context.json(await new InvitationListService(db)
        .list(workshopId(context), requireUser(session), filter.data, page, size));
    } catch (error) {
      if (error instanceof InvitationListForbidden) throw new WorkshopError(403, error.message);
      if (error instanceof HttpError && error.status === 400) throw new WorkshopError(400, error.message);
      throw error;
    }
  }));

  routes.post('/workshops/:workshopId/employees/:employeeId/remove', (context) => handle(context, async (_service, config, db, session) => {
    const user = requireUser(session);
    requireOrigin(context, config);
    const employee = context.req.param('employeeId');
    if (!employee || !uuid.test(employee)) return fail(400, 'Validation failed (uuid is expected)');
    if (!customerAcceptanceSchema.safeParse(await jsonBody(context)).success) return fail(400, 'Invalid request');
    try { return context.json(await new EmployeesService(db).remove(workshopId(context), user, employee), 201); }
    catch (error) {
      if (error instanceof EmployeeError) throw new WorkshopError(error.status, error.message);
      throw error;
    }
  }));

  routes.post('/workshops/:workshopId/customer-invitations', (context) => handle(context, async (service, config, db, session) => {
    const user = requireUser(session);
    const id = workshopId(context);
    requireOrigin(context, config);
    const input = customerInvitationSchema.safeParse(await jsonBody(context));
    if (!input.success) return fail(400, 'Invalid invitation');
    const invitation = await service.inviteCustomer(user, id, input.data.customerId, input.data.resend);
    return context.json(await deliverInvitation(db, () => new ZohoMail(readMailConfig(context.env), db), invitation,
      'customer', (message) => console.warn(message)), 201);
  }));

  routes.get('/workshops/:workshopId/customers/:customerId/customer-invitations', (context) => handle(context, async (service, _config, _db, session) => {
    const user = requireUser(session);
    return context.json(await service.customerInvitationStatus(user, workshopId(context), customerId(context)));
  }));

  routes.get('/workshops/:workshopId/customers/:customerId/portal-access', (context) => handle(context, async (service, _config, _db, session) => {
    const user = requireUser(session);
    return context.json(await service.customerPortalAccess(user, workshopId(context), customerId(context)));
  }));

  routes.post('/workshops/:workshopId/customers/:customerId/portal-access/:action', (context) => handle(context, async (service, config, _db, session) => {
    const user = requireUser(session);
    const workshop = workshopId(context);
    const customer = customerId(context);
    const action = context.req.param('action');
    requireOrigin(context, config);
    if ((action !== 'suspend' && action !== 'reactivate') || !revokeCustomerInvitationsSchema.safeParse(await jsonBody(context)).success) {
      return fail(400, 'Invalid request');
    }
    return context.json(await service.changeCustomerPortalAccess(user, workshop, customer, action), 201);
  }));

  routes.post('/workshops/:workshopId/customers/:customerId/customer-invitations/revoke', (context) => handle(context, async (service, config, _db, session) => {
    const user = requireUser(session);
    const id = workshopId(context);
    const customer = customerId(context);
    requireOrigin(context, config);
    if (!revokeCustomerInvitationsSchema.safeParse(await jsonBody(context)).success) return fail(400, 'Invalid request');
    return context.json(await service.revokeCustomerInvitations(user, id, customer), 201);
  }));

  routes.post('/invitations/stage', (context) => handle(context, async (service, config, db, session) => {
    requireOrigin(context, config);
    const input = stageInvitationSchema.safeParse(await jsonBody(context));
    if (!input.success) return fail(400, 'Invalid invitation');
    const hash = hashToken(input.data.token);
    const kind = await service.checkInvitation(hash);
    await stageSession(context, config, db, session, hash);
    return context.json({ staged: true, kind }, 201);
  }, true));

  routes.get('/invitations/pending', (context) => handle(context, async (service, _config, _db, session) => {
    const user = requireUser(session);
    return context.json(await service.pending(user, session.data?.pendingInvitation ?? null));
  }, true));

  routes.post('/invitations/accept', (context) => handle(context, async (service, config, db, session) => {
    const user = requireUser(session);
    requireOrigin(context, config);
    const result = await service.accept(user, session.data?.pendingInvitation ?? null, await jsonBody(context));
    await clearPending(db, session);
    return context.json(result, 201);
  }, true));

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

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import session from 'express-session';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthDestination } from '../../src/auth/auth.types.js';
import { IdentityRepository } from '../../src/auth/identity.repository.js';
import { CONFIGURATION } from '../../src/config.js';
import { CustomerEmailChangeService } from '../../src/customers/customer-email-change.service.js';
import { Database } from '../../src/database/database.js';
import { WorkshopsController } from '../../src/workshops/workshops.controller.js';
import { SubscriptionPlansController } from '../../src/subscriptions/subscription-plans.controller.js';
import type { WorkerBindings } from '../index.js';
import { createTestApp as createApp } from '../testing/app.js';
import { newSessionId, signSessionId } from '../auth/cookie.js';
import { SESSION_DURATION_MS, type AuthStore, type Identity, type SessionData, type User } from '../auth/types.js';
import type { SqlClient, WorkshopsDatabase } from './service.js';

const databaseSuite = process.env.RUN_WORKER_DB_INTEGRATION === 'true' ? describe : describe.skip;
const env: WorkerBindings = {
  ENVIRONMENT: 'production',
  FRONTEND_ORIGIN: 'https://tailor.kolectiv.com.do',
  GOOGLE_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
  GOOGLE_CLIENT_ID: 'synthetic-client',
  GOOGLE_CLIENT_SECRET: 'synthetic-client-secret',
  SESSION_SECRET: 'synthetic-session-secret-over-32-characters',
  DATABASE_URL: 'synthetic-only',
};
const origin = env.FRONTEND_ORIGIN!;

function sql(query: TemplateStringsArray, values: unknown[]) {
  return { text: query.map((part, index) => part + (index < values.length ? `$${index + 1}` : '')).join(''), values };
}

class PgDatabase implements WorkshopsDatabase {
  constructor(private readonly pool: pg.Pool) {}
  async $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> {
    return (await this.pool.query(sql(query, values))).rows as T;
  }
  async $transaction<T>(callback: (tx: SqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: SqlClient = {
        async $queryRaw<R = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<R> {
          return (await client.query(sql(query, values))).rows as R;
        },
      };
      const result = await callback(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }
  async $disconnect() {}
}

class PgAuth implements AuthStore {
  constructor(private readonly pool: pg.Pool, private readonly recipient: () => User) {}
  async getSession(sid: string) {
    const result = await this.pool.query(`SELECT sess FROM sessions WHERE sid = $1 AND expire >= now()
      AND (sess->>'authDestination' IS DISTINCT FROM 'client_portal' OR sess->>'userId' IS NULL OR EXISTS (
        SELECT 1 FROM app_users u WHERE u.id::text = sess->>'userId'
          AND CASE WHEN json_typeof(sess->'authenticatedUntil') = 'number'
            THEN (sess->>'authenticatedUntil')::numeric - $2 > u.portal_sessions_revoked_at_ms ELSE false END
      ))`, [sid, SESSION_DURATION_MS]);
    return result.rows[0]?.sess as SessionData | undefined;
  }
  async consumeOAuth(sid: string) {
    const result = await this.pool.query(
      `WITH previous AS (SELECT sess FROM sessions WHERE sid = $1 AND expire >= now() FOR UPDATE)
       UPDATE sessions current SET sess = (previous.sess::jsonb - 'oauth' - 'authDestination')::json
       FROM previous WHERE current.sid = $1 RETURNING previous.sess`, [sid],
    );
    return result.rows[0]?.sess as SessionData | undefined;
  }
  async replaceSession(oldSid: string | undefined, sid: string, data: SessionData, expiresAt: number, requireOld: boolean) {
    const result = await this.pool.query(
      `WITH removed AS (DELETE FROM sessions WHERE sid = $1 AND expire >= now() RETURNING sid)
       INSERT INTO sessions (sid, sess, expire)
       SELECT $2, $3::json, to_timestamp($4) WHERE $5::boolean OR EXISTS (SELECT 1 FROM removed) RETURNING sid`,
      [oldSid ?? '', sid, JSON.stringify(data), Math.ceil(expiresAt / 1000), !requireOld],
    );
    return Boolean(result.rowCount);
  }
  async destroySession(sid: string) { await this.pool.query('DELETE FROM sessions WHERE sid = $1', [sid]); }
  async signIn(_identity: Identity) { return this.recipient(); }
  async findUser() { return this.recipient(); }
  async memberships(id: string) {
    return (await this.pool.query(
      `SELECT w.id, w.name, m.role FROM workshops w
       JOIN workshop_memberships m ON m.workshop_id = w.id WHERE m.user_id = $1`, [id],
    )).rows;
  }
  async isPlatformAdministrator() { return false; }
  async canCreateWorkshop() { return false; }
  async hasWorkshopAccess(id: string, pendingInvitation: string | undefined) {
    const result = await this.pool.query(
      `SELECT (
        EXISTS (SELECT 1 FROM workshop_memberships WHERE user_id = $1)
        OR EXISTS (SELECT 1 FROM platform_administrators WHERE user_id = $1)
        OR EXISTS (SELECT 1 FROM workshop_creation_grants WHERE user_id = $1 AND used_at IS NULL)
        OR EXISTS (
          SELECT 1 FROM administrator_invitations i
          JOIN app_users u ON u.id = $1
          WHERE i.token_hash = $2 AND i.kind IN ('workshop_creator', 'workshop_member')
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
      ) AS authorized`, [id, pendingInvitation ?? null],
    );
    return result.rows[0].authorized as boolean;
  }
  async hasCustomerAccess(id: string, pendingInvitation: string | undefined) {
    const result = await this.pool.query(
      `SELECT (
        EXISTS (SELECT 1 FROM customer_account_links WHERE user_id = $1 AND suspended_at IS NULL)
        OR EXISTS (
          SELECT 1 FROM customer_invitations i JOIN app_users u ON u.id = $1
          JOIN customers c ON c.id = i.customer_id AND c.workshop_id = i.workshop_id
          WHERE i.token_hash = $2 AND lower(i.recipient_email) = lower(u.email)
            AND lower(c.email) = lower(i.recipient_email)
            AND i.expires_at > now() AND i.accepted_at IS NULL AND i.revoked_at IS NULL
            AND EXISTS (
              SELECT 1 FROM workshop_memberships m
              WHERE m.workshop_id = i.workshop_id AND m.user_id = i.created_by
                AND m.role IN ('owner', 'manager')
            )
        )
        OR EXISTS (
          SELECT 1 FROM customer_email_changes e JOIN app_users u ON u.id = $1
          JOIN customers c ON c.id = e.customer_id AND c.workshop_id = e.workshop_id
          WHERE e.token_hash = $2 AND lower(e.new_email) = lower(u.email)
            AND c.email IS NOT DISTINCT FROM e.previous_email
            AND e.expires_at > clock_timestamp() AND e.cancelled_at IS NULL AND e.verified_at IS NULL
            AND EXISTS (SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = e.workshop_id
              AND m.user_id = e.requested_by AND m.role IN ('owner', 'manager'))
        )
      ) AS authorized`, [id, pendingInvitation ?? null],
    );
    return result.rows[0].authorized as boolean;
  }
  async close() {}
}

databaseSuite('Worker workshops and invitations with isolated PostgreSQL', () => {
  let container: string;
  let pool: pg.Pool;
  let recipient: User;
  let legacyEmployee: User;
  let legacyEmployeeWorkshop: string;
  let authenticatedUser: User;
  let app: ReturnType<typeof createApp>;
  let nest: NestExpressApplication;
  const legacyToken = 'a'.repeat(43);
  const flow = { state: 'synthetic-state', nonce: 'synthetic-nonce', verifier: 'synthetic-verifier', expiresAt: 0 };

  beforeAll(async () => {
    vi.stubEnv('ZOHO_REGION', 'invalid');
    const existingDatabase = process.env.KOTAILOR_TEST_DATABASE;
    if (existingDatabase) {
      if (!/^kotailor_invitation_test_[a-f0-9]{32}$/.test(existingDatabase)) {
        throw new Error('An isolated invitation test database is required');
      }
      pool = new pg.Pool({ database: existingDatabase, max: 12 });
    } else {
      container = execFileSync('docker', [
        'run', '--pull=never', '--rm', '-d', '--name', `kotailor-workshop-test-${randomBytes(8).toString('hex')}`,
        '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-p', '127.0.0.1::5432', 'postgres:17-alpine',
      ], { encoding: 'utf8' }).trim();
      const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
      pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
    }
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
    }
    if (!ready) throw new Error('Isolated PostgreSQL did not start');
    if (existingDatabase) {
      const existing = await pool.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') LIMIT 1`);
      if (existing.rowCount) throw new Error('The invitation test database must be empty');
    }
    for (const migration of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '005_garment_catalog.sql',
      '007_orders.sql', '009_administrator_invitations.sql', '010_customer_invitations.sql',
      '011_client_measurement_drafts.sql', '012_measurement_submissions.sql',
      '013_order_status_history.sql', '024_order_payments.sql', '025_administrative_invoices.sql',
      '038_expenses_inventory.sql', '039_workshop_administrator_limits.sql']) {
      await pool.query(await readFile(`migrations/${migration}`, 'utf8'));
    }
    const legacyIssuer = await user('legacy-issuer@example.invalid');
    const legacyWorkshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Legacy synthetic workshop') RETURNING id")).rows[0].id as string;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')",
      [legacyWorkshop, legacyIssuer.id]);
    legacyEmployee = await user('legacy-employee@example.invalid');
    legacyEmployeeWorkshop = legacyWorkshop;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'staff')",
      [legacyWorkshop, legacyEmployee.id]);
    await pool.query(
      `INSERT INTO customer_invitations (token_hash, recipient_email, workshop_id, created_by, expires_at)
       VALUES ($1,'legacy-recipient@example.invalid',$2,$3,now()+interval '7 days')`,
      [createHash('sha256').update(legacyToken).digest('hex'), legacyWorkshop, legacyIssuer.id],
    );
    await pool.query(await readFile('migrations/040_customer_invitation_targets.sql', 'utf8'));
    await pool.query(await readFile('migrations/041_customer_invitation_revocation.sql', 'utf8'));
    await pool.query(await readFile('migrations/042_customer_portal_suspension.sql', 'utf8'));
    await pool.query(await readFile('migrations/044_customer_email_changes.sql', 'utf8'));
    await pool.query(await readFile('migrations/045_workshop_employees.sql', 'utf8'));
    await pool.query(await readFile('migrations/046_order_production_costs.sql', 'utf8'));
    await pool.query(await readFile('migrations/047_invitation_delivery_and_revocation.sql', 'utf8'));
    await pool.query(await readFile('migrations/048_workshop_audit_events.sql', 'utf8'));
    await pool.query(await readFile('migrations/049_audit_tax_settings.sql', 'utf8'));
    await pool.query(await readFile('migrations/050_subscription_plan_catalog.sql', 'utf8'));
    await pool.query(await readFile('migrations/051_privacy_request_intake.sql', 'utf8'));
    await pool.query(await readFile('migrations/052_privacy_review_and_holds.sql', 'utf8'));
    await pool.query(await readFile('migrations/053_privacy_review_decisions.sql', 'utf8'));
    await pool.query(await readFile('migrations/054_privacy_approvals_conservation.sql', 'utf8'));
    await pool.query(await readFile('migrations/055_saas_subscription_engine.sql', 'utf8'));
    recipient = await user('recipient@example.invalid');
    authenticatedUser = recipient;
    app = createApp(undefined, () => ({
      store: new PgAuth(pool, () => authenticatedUser),
      google: {
        begin() {
          flow.expiresAt = Date.now() + 300_000;
          return { flow: { ...flow }, url: 'https://accounts.google.com/synthetic' };
        },
        async verify() { return { subject: 'synthetic', email: authenticatedUser.email, name: authenticatedUser.name }; },
      },
    }), () => new PgDatabase(pool), () => new PgDatabase(pool), () => new PgDatabase(pool));
    const module = await Test.createTestingModule({
      controllers: [WorkshopsController, SubscriptionPlansController],
      providers: [
        { provide: Database, useValue: { pool } },
        { provide: CONFIGURATION, useValue: { frontendOrigin: origin } },
        IdentityRepository,
      ],
    }).compile();
    nest = module.createNestApplication<NestExpressApplication>();
    nest.setGlobalPrefix('api');
    nest.use(session({ secret: 'synthetic-isolated-invitations-test-only', resave: false, saveUninitialized: false }));
    nest.use((req: Request, _res: Response, next: NextFunction) => {
      req.session.userId = req.get('x-synthetic-user');
      req.session.authenticatedUntil = Date.now() + SESSION_DURATION_MS;
      req.session.authDestination = req.get('x-synthetic-destination') === 'client_portal'
        ? AuthDestination.ClientPortal : AuthDestination.Workshop;
      req.session.pendingInvitation = req.get('x-synthetic-invitation');
      next();
    });
    await nest.init();
  }, 30_000);

  beforeEach(() => { authenticatedUser = recipient; });

  afterAll(async () => {
    if (nest) await nest.close();
    if (pool) await pool.end();
    if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
    vi.unstubAllEnvs();
  }, 30_000);

  async function user(email: string): Promise<User> {
    return (await pool.query(
      `INSERT INTO app_users (google_subject,email,display_name) VALUES ($1,$2,'Synthetic User')
       RETURNING id,email,display_name AS name`, [`subject-${randomBytes(8).toString('hex')}`, email],
    )).rows[0] as User;
  }
  async function browser(userId?: string) {
    let currentCookie = '';
    if (userId) {
      const membership = await pool.query('SELECT 1 FROM workshop_memberships WHERE user_id = $1', [userId]);
      if (!membership.rowCount) await workspace(userId);
      const sid = newSessionId();
      currentCookie = `kotailor.sid=${encodeURIComponent(signSessionId(sid, env.SESSION_SECRET!))}`;
      await pool.query('INSERT INTO sessions (sid,sess,expire) VALUES ($1,$2,now()+interval \'8 hours\')',
        [sid, JSON.stringify({ userId, authenticatedUntil: Date.now() + SESSION_DURATION_MS })]);
    }
    return {
      async request(method: string, path: string, body?: unknown, requestOrigin = origin) {
        const headers = new Headers({ Origin: requestOrigin });
        if (currentCookie) headers.set('Cookie', currentCookie);
        const init: RequestInit = { method, headers };
        if (body !== undefined) { headers.set('Content-Type', 'application/json'); init.body = JSON.stringify(body); }
        const response = await app.request(path, init, env);
        const setCookie = response.headers.get('set-cookie');
        if (setCookie) currentCookie = setCookie.split(';')[0];
        return response;
      },
    };
  }
  async function workspace(issuer: string, role = 'owner') {
    const result = await pool.query("INSERT INTO workshops (name) VALUES ('Synthetic workshop') RETURNING id");
    const id = result.rows[0].id as string;
    await pool.query("UPDATE workshops SET subscription_plan='starter' WHERE id=$1", [id]);
    await pool.query(`UPDATE workshop_subscriptions SET plan_code='starter', status='ACTIVE',
      current_period_ends_at=NULL WHERE workshop_id=$1`, [id]);
    await pool.query('INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,$3)', [id, issuer, role]);
    return id;
  }

  it('blocks invitation writes without a subscription', async () => {
    const owner = await user('missing-subscription-owner@example.invalid');
    const workshop = await workspace(owner.id);
    const ownerBrowser = await browser(owner.id);
    await pool.query('DELETE FROM workshop_subscriptions WHERE workshop_id=$1', [workshop]);
    const response = await ownerBrowser.request('POST', `/api/workshops/${workshop}/administrator-invitations`,
      { kind: 'authorize_creator', email: 'synthetic@example.invalid' });
    expect(response.status).toBe(409);
    expect((await pool.query('SELECT count(*)::int AS count FROM administrator_invitations WHERE workshop_id=$1', [workshop])).rows[0].count).toBe(0);
  });
  const tokenFrom = (body: { link: string }) => new URL(body.link).hash.slice(1);

  it.each([
    ['Worker', 'pending'], ['Worker', 'missing'], ['Nest', 'pending'], ['Nest', 'missing'],
  ])('%s allows only the initial owner with subscription %s', async (runtime, state) => {
    const platform = await user(`${runtime}-${state}-platform@example.invalid`);
    const firstOwner = await user(`${runtime}-${state}-first-owner@example.invalid`);
    const nextOwner = await user(`${runtime}-${state}-next-owner@example.invalid`);
    const staff = await user(`${runtime}-${state}-locked-staff@example.invalid`);
    const client = await user(`${runtime}-${state}-locked-client@example.invalid`);
    await pool.query('INSERT INTO platform_administrators (user_id) VALUES ($1)', [platform.id]);
    const workshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Review required') RETURNING id")).rows[0].id as string;
    if (state === 'missing') await pool.query('DELETE FROM workshop_subscriptions WHERE workshop_id=$1', [workshop]);
    else await pool.query("UPDATE workshop_subscriptions SET status='PENDING_PAYMENT', read_only=true WHERE workshop_id=$1", [workshop]);

    async function administratorInvitation(target: User, role: 'owner' | 'staff', issuer: User, platformIssued: boolean) {
      const token = randomBytes(32).toString('base64url');
      const hash = createHash('sha256').update(token).digest('hex');
      await pool.query(`INSERT INTO administrator_invitations
        (token_hash,recipient_email,kind,workshop_id,role,created_by,issued_by_platform,expires_at)
        VALUES ($1,$2,'workshop_member',$3,$4,$5,$6,clock_timestamp()+interval '1 day')`,
      [hash, target.email, workshop, role, issuer.id, platformIssued]);
      return { token, hash };
    }

    async function accept(target: User, invitation: { token: string; hash: string }) {
      if (runtime === 'Nest') {
        const call = request(nest.getHttpServer()).post('/api/invitations/accept')
          .set('Origin', origin).set('x-synthetic-user', target.id)
          .set('x-synthetic-invitation', invitation.hash);
        if (target.id === client.id) call.set('x-synthetic-destination', 'client_portal');
        return (await call.send({})).status;
      }
      const targetBrowser = await browser(target.id);
      expect((await targetBrowser.request('POST', '/api/invitations/stage', { token: invitation.token })).status).toBe(201);
      return (await targetBrowser.request('POST', '/api/invitations/accept', {})).status;
    }

    expect(await accept(firstOwner, await administratorInvitation(firstOwner, 'owner', platform, true))).toBe(201);
    expect(await accept(nextOwner, await administratorInvitation(nextOwner, 'owner', platform, true))).toBe(409);
    expect(await accept(staff, await administratorInvitation(staff, 'staff', firstOwner, false))).toBe(409);
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,kind,email)
      VALUES ($1,'Synthetic client','8095550100','person',$2) RETURNING id`, [workshop, client.email])).rows[0].id as string;
    const token = randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    await pool.query(`INSERT INTO customer_invitations
      (token_hash,recipient_email,workshop_id,customer_id,created_by,expires_at)
      VALUES ($1,$2,$3,$4,$5,clock_timestamp()+interval '1 day')`, [hash, client.email, workshop, customer, firstOwner.id]);
    expect(await accept(client, { token, hash })).toBe(409);
    const memberships = await pool.query('SELECT user_id,role FROM workshop_memberships WHERE workshop_id=$1', [workshop]);
    expect(memberships.rows).toEqual([{ user_id: firstOwner.id, role: 'owner' }]);
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1', [customer])).rowCount).toBe(0);
  });

  it('serializes competing initial owner invitations while the subscription is blocked', async () => {
    const platform = await user('race-initial-platform@example.invalid');
    const candidates = [await user('race-initial-a@example.invalid'), await user('race-initial-b@example.invalid')];
    await pool.query('INSERT INTO platform_administrators (user_id) VALUES ($1)', [platform.id]);
    const workshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Initial owner race') RETURNING id")).rows[0].id as string;
    await pool.query("UPDATE workshop_subscriptions SET status='PENDING_PAYMENT', read_only=true WHERE workshop_id=$1", [workshop]);
    const browsers = await Promise.all(candidates.map(async (candidate) => {
      const token = randomBytes(32).toString('base64url');
      await pool.query(`INSERT INTO administrator_invitations
        (token_hash,recipient_email,kind,workshop_id,role,created_by,issued_by_platform,expires_at)
        VALUES ($1,$2,'workshop_member',$3,'owner',$4,true,clock_timestamp()+interval '1 day')`,
      [createHash('sha256').update(token).digest('hex'), candidate.email, workshop, platform.id]);
      const target = await browser(candidate.id);
      expect((await target.request('POST', '/api/invitations/stage', { token })).status).toBe(201);
      return target;
    }));
    const results = await Promise.all(browsers.map((target) => target.request('POST', '/api/invitations/accept', {})));
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect((await pool.query("SELECT count(*)::int AS count FROM workshop_memberships WHERE workshop_id=$1 AND role='owner'",
      [workshop])).rows[0].count).toBe(1);
  });

  it('does not complete a staged email change without a subscription', async () => {
    const owner = await user('email-review-owner@example.invalid');
    const replacement = await user('email-review-new@example.invalid');
    const workshop = await workspace(owner.id);
    const oldEmail = 'email-review-old@example.invalid';
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,kind,email)
      VALUES ($1,'Synthetic','8095550100','person',$2) RETURNING id`, [workshop, oldEmail])).rows[0].id as string;
    const service = new CustomerEmailChangeService(new PgDatabase(pool));
    const change = await service.request(workshop, customer, owner.id, replacement.email);
    await pool.query('DELETE FROM workshop_subscriptions WHERE workshop_id=$1', [workshop]);
    const hash = createHash('sha256').update(change.token).digest('hex');
    await expect(service.complete(hash, replacement.id)).rejects.toMatchObject({ status: 409 });
    expect((await pool.query('SELECT email FROM customers WHERE id=$1', [customer])).rows[0].email).toBe(oldEmail);
    expect((await pool.query('SELECT verified_at FROM customer_email_changes WHERE id=$1', [change.id])).rows[0].verified_at).toBeNull();
  });

  it('limits the combined audit history to workshop owners and managers in Nest and Worker', async () => {
    const owner = await user('audit-owner@example.invalid');
    const manager = await user('audit-manager@example.invalid');
    const staff = await user('audit-staff@example.invalid');
    const support = await user('audit-support@example.invalid');
    const id = await workspace(owner.id);
    const foreign = await workspace(support.id);
    await pool.query(`INSERT INTO workshop_memberships (workshop_id,user_id,role)
      VALUES ($1,$2,'manager'),($1,$3,'staff')`, [id, manager.id, staff.id]);
    await pool.query('INSERT INTO platform_administrators (user_id) VALUES ($1)', [support.id]);
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,kind)
      VALUES ($1,'Synthetic audit customer','8095550100','person') RETURNING id`, [id])).rows[0].id as string;
    await pool.query(`INSERT INTO workshop_audit_events (workshop_id,actor_id,action,entity_id,changed_fields)
      VALUES ($1,$2,'customer.profile_updated',$3,ARRAY['name'])`, [id, manager.id, customer]);
    await pool.query('INSERT INTO workshop_employees (workshop_id,user_id) VALUES ($1,$2)', [id, staff.id]);
    await pool.query(`INSERT INTO workshop_employee_access_events (workshop_id,user_id,actor_id,action)
      VALUES ($1,$2,$3,'granted')`, [id, staff.id, owner.id]);
    await pool.query(`INSERT INTO customer_portal_access_events (workshop_id,customer_id,actor_id,action)
      VALUES ($1,$2,$3,'suspended')`, [id, customer, owner.id]);
    await pool.query(`INSERT INTO workshop_audit_events (workshop_id,actor_id,action,entity_id,changed_fields)
      VALUES ($1,$2,'customer.profile_updated',$3,ARRAY['phone'])`, [foreign, support.id, customer]);
    const path = `/api/workshops/${id}/audit-events`;
    const ownerBrowser = await browser(owner.id);
    const managerBrowser = await browser(manager.id);
    const staffBrowser = await browser(staff.id);
    const supportBrowser = await browser(support.id);
    for (const authorized of [ownerBrowser, managerBrowser]) {
      const response = await authorized.request('GET', path);
      expect(response.status).toBe(200);
      const body = await response.json() as { events: { action: string; actorId: string; changedFields: string[] }[]; pagination: { total: number } };
      expect(body.pagination.total).toBe(3);
      expect(body.events.map((event) => event.action).sort()).toEqual([
        'customer.profile_updated', 'customer_portal.suspended', 'employee.granted',
      ]);
      expect(body.events.find((event) => event.action === 'customer.profile_updated'))
        .toMatchObject({ actorId: manager.id, changedFields: ['name'] });
    }
    expect((await staffBrowser.request('GET', path)).status).toBe(403);
    expect((await supportBrowser.request('GET', path)).status).toBe(403);
    expect(await (await managerBrowser.request('GET', `${path}?page=2&pageSize=10`)).json())
      .toMatchObject({ pagination: { page: 1, total: 3, pageSize: 10 }, hasMore: false });
    await request(nest.getHttpServer()).get(path).set('x-synthetic-user', manager.id).expect(200)
      .expect((response) => expect(response.body.pagination.total).toBe(3));
    await request(nest.getHttpServer()).get(path).set('x-synthetic-user', staff.id).expect(403);
    await request(nest.getHttpServer()).get(path).set('x-synthetic-user', support.id).expect(403);
    await pool.query(`INSERT INTO workshop_audit_events
      (workshop_id,actor_id,action,entity_id,changed_fields,previous_integer,next_integer)
      VALUES ($1,$2,'workshop.order_tax_settings_updated',$1,ARRAY['itbisBasisPoints'],NULL,1800)`, [id, owner.id]);
    const withSettings = await (await managerBrowser.request('GET', path)).json() as {
      events: { action: string; previousValue: number | null; nextValue: number | null }[];
    };
    expect(withSettings.events.find((event) => event.action === 'workshop.order_tax_settings_updated'))
      .toMatchObject({ previousValue: null, nextValue: 1800 });
    await pool.query(`INSERT INTO administrator_invitations
      (token_hash,recipient_email,kind,workshop_id,role,created_by,issued_by_platform,expires_at,accepted_at,accepted_by)
      VALUES ($1,'audit-team@example.invalid','workshop_member',$2,'staff',$3,false,now()+interval '1 day',now(),$4)`,
    ['e'.repeat(64), id, owner.id, staff.id]);
    await pool.query(`INSERT INTO customer_invitations
      (token_hash,recipient_email,workshop_id,customer_id,created_by,expires_at,revoked_at,revoked_by)
      VALUES ($1,'audit-client@example.invalid',$2,$3,$4,now()+interval '1 day',now(),$4)`,
    ['f'.repeat(64), id, customer, manager.id]);
    const withInvitations = await (await managerBrowser.request('GET', path)).json() as {
      events: { action: string; actorId: string }[];
    };
    expect(withInvitations.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'team_invitation.created', actorId: owner.id }),
      expect.objectContaining({ action: 'team_invitation.accepted', actorId: staff.id }),
      expect.objectContaining({ action: 'customer_invitation.created', actorId: manager.id }),
      expect.objectContaining({ action: 'customer_invitation.revoked', actorId: manager.id }),
    ]));
    expect(JSON.stringify(withInvitations)).not.toContain('example.invalid');
    expect(JSON.stringify(withInvitations)).not.toContain('e'.repeat(64));
  });

  it('shows email and measurement events without exposing their sensitive contents', async () => {
    const owner = await user('audit-sensitive-owner@example.invalid');
    const client = await user('audit-sensitive-client@example.invalid');
    const outsider = await user('audit-sensitive-outsider@example.invalid');
    const id = await workspace(owner.id);
    const foreign = await workspace(outsider.id);
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,kind)
      VALUES ($1,'Synthetic','8095550100','person') RETURNING id`, [id])).rows[0].id as string;
    const foreignCustomer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,kind)
      VALUES ($1,'Foreign','8095550100','person') RETURNING id`, [foreign])).rows[0].id as string;
    await pool.query(`INSERT INTO customer_email_changes
      (workshop_id,customer_id,requested_by,new_email,token_hash,verified_at,verified_by)
      VALUES ($1,$2,$3,'private@example.invalid',$4,now(),$5)`,
    [id, customer, owner.id, 'd'.repeat(64), client.id]);
    await pool.query(`INSERT INTO customer_measurement_versions (workshop_id,customer_id,garment,version,measurements,verified_by)
      VALUES ($1,$2,'womens_trousers',1,'{"secretMeasurement":123}',$3),
             ($4,$5,'womens_trousers',1,'{"secretMeasurement":456}',$6)`,
    [id, customer, owner.id, foreign, foreignCustomer, outsider.id]);
    await pool.query(`INSERT INTO client_measurement_submissions
      (workshop_id,customer_id,submitted_by,garment,draft_id,draft_revision,measurements)
      VALUES ($1,$2,$3,'womens_trousers',gen_random_uuid(),1,'{"secretMeasurement":123}')`,
    [id, customer, client.id]);
    const path = `/api/workshops/${id}/audit-events`;
    const workerResult = await (await (await browser(owner.id)).request('GET', path)).json() as {
      events: { action: string; entityId: string; actorId: string }[];
    };
    const nestResult = await request(nest.getHttpServer()).get(path).set('x-synthetic-user', owner.id).expect(200);
    for (const body of [workerResult, nestResult.body as typeof workerResult]) {
      expect(body.events.map((event) => event.action).sort()).toEqual([
        'customer.email_change_requested', 'customer.email_change_verified',
        'customer.measurement_submitted', 'customer.measurement_verified',
      ]);
      expect(body.events.every((event) => event.entityId === customer)).toBe(true);
      expect(body.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: 'customer.email_change_requested', actorId: owner.id }),
        expect.objectContaining({ action: 'customer.email_change_verified', actorId: client.id }),
        expect.objectContaining({ action: 'customer.measurement_submitted', actorId: client.id }),
        expect.objectContaining({ action: 'customer.measurement_verified', actorId: owner.id }),
      ]));
      expect(JSON.stringify(body)).not.toContain('secretMeasurement');
      expect(JSON.stringify(body)).not.toContain('private@example.invalid');
      expect(JSON.stringify(body)).not.toContain('d'.repeat(64));
      expect(JSON.stringify(body)).not.toContain(foreignCustomer);
    }
    expect((await (await browser(outsider.id)).request('GET', path)).status).toBe(403);
    await request(nest.getHttpServer()).get(path).set('x-synthetic-user', outsider.id).expect(403);
  });

  it('includes existing operational histories without exposing details or crossing workshops', async () => {
    const owner = await user('audit-operations-owner@example.invalid');
    const outsider = await user('audit-operations-outsider@example.invalid');
    const id = await workspace(owner.id);
    const foreign = await workspace(outsider.id);
    const makeOrder = async (workshop: string, actor: string) => {
      const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,kind)
        VALUES ($1,'Synthetic','8095550100','person') RETURNING id`, [workshop])).rows[0].id as string;
      const order = (await pool.query(`INSERT INTO workshop_orders
        (workshop_id,number,customer_id,customer_name,catalog_name,catalog_instructions,tax_treatment,subtotal_cents,
         measurement_snapshots,delivery_local,created_by)
        VALUES ($1,1,$2,'Synthetic','Garment','','exempt',10000,'[]','2031-02-01',$3) RETURNING id`,
      [workshop, customer, actor])).rows[0].id as string;
      return { customer, order };
    };
    const { customer, order } = await makeOrder(id, owner.id);
    const foreignOrder = await makeOrder(foreign, outsider.id);
    await pool.query(`INSERT INTO order_status_history
      (workshop_id,order_id,previous_status,new_status,changed_by,changed_by_name)
      VALUES ($1,$2,'received','cutting',$3,'Synthetic')`, [id, order, owner.id]);
    await pool.query(`INSERT INTO order_status_history
      (workshop_id,order_id,previous_status,new_status,changed_by,changed_by_name)
      VALUES ($1,$2,'received','cutting',$3,'Synthetic')`, [foreign, foreignOrder.order, outsider.id]);
    await pool.query(`INSERT INTO order_payments
      (workshop_id,order_id,kind,method,amount_cents,created_by,request_id,request_hash)
      VALUES ($1,$2,'payment','cash',1000,$3,gen_random_uuid(),'synthetic')`, [id, order, owner.id]);
    const invoice = (await pool.query(`INSERT INTO administrative_invoices
      (workshop_id,number,order_id,customer_id,issue_date,workshop_snapshot,customer_snapshot,
       subtotal_cents,created_by,updated_by,request_id,request_hash)
      VALUES ($1,1,$2,$3,'2031-02-01','{}','{}',10000,$4,$4,gen_random_uuid(),'synthetic') RETURNING id`,
    [id, order, customer, owner.id])).rows[0].id as string;
    await pool.query(`INSERT INTO administrative_invoice_revisions
      (workshop_id,invoice_id,revision,kind,snapshot,changed_by)
      VALUES ($1,$2,1,'created','{"private":"sensitive-detail"}',$3)`, [id, invoice, owner.id]);
    const category = (await pool.query(`INSERT INTO expense_categories (workshop_id,name,created_by)
      VALUES ($1,'Synthetic',$2) RETURNING id`, [id, owner.id])).rows[0].id as string;
    await pool.query(`INSERT INTO operating_expenses
      (workshop_id,category_id,category_name,occurred_on,amount_cents,description,created_by,request_id,request_hash)
      VALUES ($1,$2,'Synthetic','2031-02-01',500,'sensitive-detail',$3,gen_random_uuid(),$4)`,
    [id, category, owner.id, 'a'.repeat(64)]);
    const cost = (await pool.query(`INSERT INTO order_production_costs
      (workshop_id,order_id,kind,description,amount_cents,created_by,request_id,request_hash)
      VALUES ($1,$2,'labor','sensitive-detail',500,$3,gen_random_uuid(),$4) RETURNING id`,
    [id, order, owner.id, 'b'.repeat(64)])).rows[0].id as string;
    await pool.query(`INSERT INTO order_production_costs
      (workshop_id,order_id,kind,description,amount_cents,reverses_id,created_by,request_id,request_hash)
      VALUES ($1,$2,'labor','sensitive-detail',-500,$3,$4,gen_random_uuid(),$5)`,
    [id, order, cost, owner.id, 'c'.repeat(64)]);
    const material = (await pool.query(`INSERT INTO inventory_materials
      (workshop_id,name,unit_family,base_unit_code,created_by)
      VALUES ($1,'Synthetic','count','unit',$2) RETURNING id`, [id, owner.id])).rows[0].id as string;
    await pool.query(`INSERT INTO inventory_movements
      (workshop_id,material_id,material_name,kind,quantity_base,unit_code,unit_label,factor_to_base,
       balance_after,unit_cost_cents_per_base_unit,total_cost_cents,reason,created_by,request_id,request_hash)
      VALUES ($1,$2,'Synthetic','adjustment_in',1,'unit','unit',1,1,100,100,'sensitive-detail',$3,gen_random_uuid(),$4)`,
    [id, material, owner.id, 'd'.repeat(64)]);
    const receipt = (await pool.query(`INSERT INTO inventory_receipts
      (workshop_id,received_on,subtotal_cents,tax_cents,additional_charges_cents,total_cents,created_by,request_id,request_hash)
      VALUES ($1,'2031-02-01',1000,0,0,1000,$2,gen_random_uuid(),$3) RETURNING id`,
    [id, owner.id, 'e'.repeat(64)])).rows[0].id as string;
    await pool.query(`INSERT INTO inventory_supplier_payments
      (workshop_id,receipt_id,amount_cents,method,created_by,request_id,request_hash)
      VALUES ($1,$2,1000,'cash',$3,gen_random_uuid(),$4)`, [id, receipt, owner.id, 'f'.repeat(64)]);
    const path = `/api/workshops/${id}/audit-events`;
    const workerResult = await (await (await browser(owner.id)).request('GET', path)).json() as {
      events: { action: string; entityId: string; actorId: string }[];
    };
    const nestResult = await request(nest.getHttpServer()).get(path).set('x-synthetic-user', owner.id).expect(200);
    for (const body of [workerResult, nestResult.body as typeof workerResult]) {
      expect(body.events.map((event) => event.action).sort()).toEqual([
        'expense.created', 'inventory.adjustment_in', 'inventory.supplier_payment', 'invoice.created',
        'order.status_changed', 'payment.payment', 'production_cost.created', 'production_cost.reversed',
      ]);
      expect(body.events.every((event) => event.actorId === owner.id)).toBe(true);
      expect(JSON.stringify(body)).not.toContain('sensitive-detail');
      expect(JSON.stringify(body)).not.toContain(foreignOrder.order);
    }
    expect((await (await browser(outsider.id)).request('GET', path)).status).toBe(403);
    await request(nest.getHttpServer()).get(path).set('x-synthetic-user', outsider.id).expect(403);
  });

  it('preserves existing staff when the employee migration is applied', async () => {
    const result = await pool.query('SELECT 1 FROM workshop_employees WHERE workshop_id=$1 AND user_id=$2',
      [legacyEmployeeWorkshop, legacyEmployee.id]);
    expect(result.rowCount).toBe(1);
  });

  it('preserves legacy invitation state and enforces delivery metadata consistency', async () => {
    const hash = createHash('sha256').update(legacyToken).digest('hex');
    const legacy = await pool.query('SELECT delivery_status, delivery_checked_at FROM customer_invitations WHERE token_hash=$1', [hash]);
    expect(legacy.rows[0]).toEqual({ delivery_status: null, delivery_checked_at: null });
    await expect(pool.query('UPDATE customer_invitations SET delivery_checked_at=now() WHERE token_hash=$1', [hash]))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('paginates employee history and rejects invalid page parameters in both backends', async () => {
    const owner = await user('employee-page-owner@example.invalid');
    const workshop = await workspace(owner.id);
    await pool.query(`INSERT INTO app_users (google_subject,email,display_name)
      SELECT 'page-subject-' || n, 'page-' || n || '@example.invalid', 'Employee ' || lpad(n::text,2,'0')
      FROM generate_series(1,12) n`);
    await pool.query(`INSERT INTO workshop_employees (workshop_id,user_id)
      SELECT $1,id FROM app_users WHERE google_subject LIKE 'page-subject-%'`, [workshop]);
    const path = `/api/workshops/${workshop}/employees`;
    const ownerBrowser = await browser(owner.id);
    const workerResult = await ownerBrowser.request('GET', `${path}?page=2&pageSize=10`);
    expect(await workerResult.json()).toMatchObject({ employees: expect.any(Array), pagination: { page: 2, pageSize: 10, total: 12 }, hasMore: false });
    expect((await ownerBrowser.request('GET', `${path}?pageSize=3`)).status).toBe(400);
    const nestResult = await request(nest.getHttpServer()).get(`${path}?page=2&pageSize=10`).set('x-synthetic-user', owner.id).expect(200);
    expect(nestResult.body.employees).toHaveLength(2);
    expect(nestResult.body.pagination).toEqual({ page: 2, pageSize: 10, total: 12 });
    await request(nest.getHttpServer()).get(`${path}?pageSize=3`).set('x-synthetic-user', owner.id).expect(400);
  });

  it('filters invitation history without exposing team records to managers or other workshops', async () => {
    const owner = await user('history-owner@example.invalid');
    const manager = await user('history-manager@example.invalid');
    const staff = await user('history-staff@example.invalid');
    const outsider = await user('history-outsider@example.invalid');
    const workshop = await workspace(owner.id);
    const foreign = await workspace(outsider.id);
    await pool.query(`INSERT INTO workshop_memberships (workshop_id,user_id,role)
      VALUES ($1,$2,'manager'),($1,$3,'staff')`, [workshop, manager.id, staff.id]);
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'Synthetic','8095550100','history-customer@example.invalid','person') RETURNING id`, [workshop])).rows[0].id;
    await pool.query(`INSERT INTO customer_invitations
      (token_hash,recipient_email,workshop_id,customer_id,created_by,expires_at,revoked_at,revoked_by)
      VALUES ($1,'history-customer@example.invalid',$2,$3,$4,now()+interval '1 day',now(),$4)`,
      [randomBytes(32).toString('hex'), workshop, customer, owner.id]);
    await pool.query(`INSERT INTO customer_invitations
      (token_hash,recipient_email,workshop_id,customer_id,created_by,expires_at,accepted_at,accepted_by)
      VALUES ($1,'history-customer@example.invalid',$2,$3,$4,now()+interval '1 day',now(),$4)`,
      [randomBytes(32).toString('hex'), workshop, customer, owner.id]);
    await pool.query(`INSERT INTO administrator_invitations
      (token_hash,recipient_email,kind,workshop_id,role,created_by,issued_by_platform,expires_at)
      SELECT md5('history-team-' || n) || md5('second-' || n), 'history-team-' || n || '@example.invalid',
        'workshop_member',$1,'staff',$2,false,now()+interval '1 day' FROM generate_series(1,11) n`, [workshop, owner.id]);
    await pool.query(`INSERT INTO administrator_invitations
      (token_hash,recipient_email,kind,workshop_id,role,created_by,issued_by_platform,expires_at)
      VALUES ($1,'foreign-history@example.invalid','workshop_member',$2,'owner',$3,false,now()+interval '1 day')`,
      [randomBytes(32).toString('hex'), foreign, outsider.id]);
    const path = `/api/workshops/${workshop}/invitations`;
    const ownerBrowser = await browser(owner.id);
    const managerBrowser = await browser(manager.id);
    const staffBrowser = await browser(staff.id);
    const outsiderBrowser = await browser(outsider.id);
    for (const implementation of ['worker', 'nest'] as const) {
      const get = async (person: User, client: Awaited<ReturnType<typeof browser>>, suffix: string) => {
        if (implementation === 'nest') {
          const response = await request(nest.getHttpServer()).get(path + suffix).set('x-synthetic-user', person.id);
          return { status: response.status, body: response.body };
        }
        const response = await client.request('GET', path + suffix);
        return { status: response.status, body: await response.json() };
      };
      const firstPage = await get(owner, ownerBrowser, '?kind=team&status=pending&pageSize=10');
      expect(firstPage.status).toBe(200);
      expect(firstPage.body.pagination).toMatchObject({ page: 1, total: 11 });
      expect(firstPage.body.invitations).toHaveLength(10);
      expect(JSON.stringify(firstPage.body)).not.toContain('token_hash');
      expect(JSON.stringify(firstPage.body)).not.toContain('foreign-history@example.invalid');
      const lastPage = await get(owner, ownerBrowser, '?kind=team&status=pending&page=2&pageSize=10');
      expect(lastPage.body.invitations).toHaveLength(1);
      const inactive = await get(owner, ownerBrowser, '?status=inactive');
      expect(inactive.body.invitations).toMatchObject([{ kind: 'customer', customerId: customer, status: 'revoked', delivery: null }]);
      const revoked = await get(owner, ownerBrowser, '?status=revoked');
      expect(revoked.body.invitations).toMatchObject([{ kind: 'customer', customerId: customer, status: 'revoked' }]);
      const accepted = await get(owner, ownerBrowser, '?status=accepted');
      expect(accepted.body.invitations).toMatchObject([{ kind: 'customer', customerId: customer, status: 'accepted' }]);
      const managerResult = await get(manager, managerBrowser, '');
      expect(managerResult.body.invitations).toHaveLength(2);
      expect(managerResult.body.invitations.every((item: { kind: string }) => item.kind === 'customer')).toBe(true);
      expect((await get(manager, managerBrowser, '?kind=team')).body.invitations).toHaveLength(0);
      expect((await get(staff, staffBrowser, '')).status).toBe(403);
      expect((await get(outsider, outsiderBrowser, '')).status).toBe(403);
      expect((await get(owner, ownerBrowser, '?status=unknown')).status).toBe(400);
      expect((await get(owner, ownerBrowser, '?pageSize=3')).status).toBe(400);
    }
  });

  it.each(['worker', 'nest'] as const)('resends a platform invitation without creating another workshop: %s', async (implementation) => {
    const support = await user(`platform-resend-${implementation}@example.invalid`);
    const outsider = await user(`platform-resend-outsider-${implementation}@example.invalid`);
    await pool.query('INSERT INTO platform_administrators (user_id) VALUES ($1)', [support.id]);
    const supportBrowser = await browser(support.id);
    const outsiderBrowser = await browser(outsider.id);
    const post = async (person: User, client: Awaited<ReturnType<typeof browser>>, path: string, body: object) => {
      if (implementation === 'nest') {
        const result = await request(nest.getHttpServer()).post(path).set('x-synthetic-user', person.id)
          .set('Origin', origin).send(body);
        return { status: result.status, body: result.body };
      }
      const result = await client.request('POST', path, body);
      return { status: result.status, body: await result.json() };
    };
    const get = async (person: User, client: Awaited<ReturnType<typeof browser>>, path: string) => {
      if (implementation === 'nest') {
        const result = await request(nest.getHttpServer()).get(path).set('x-synthetic-user', person.id);
        return { status: result.status, body: result.body };
      }
      const result = await client.request('GET', path);
      return { status: result.status, body: await result.json() };
    };
    const name = `Synthetic platform ${implementation}`;
    const first = await post(support, supportBrowser, '/api/admin/invitations',
      { kind: 'create_workshop', workshopName: name, email: `platform-target-${implementation}@example.invalid` });
    expect(first.status).toBe(201);
    expect(first.body.id).toBeDefined();
    const path = `/api/admin/invitations/${first.body.id}/resend`;
    expect((await post(outsider, outsiderBrowser, path, {})).status).toBe(403);
    const renewed = await post(support, supportBrowser, path, {});
    expect(renewed.status).toBe(201);
    expect(renewed.body.id).not.toBe(first.body.id);
    expect((await get(outsider, outsiderBrowser, '/api/admin/invitations')).status).toBe(403);
    const history = await get(support, supportBrowser, '/api/admin/invitations?status=pending&pageSize=10');
    expect(history.status).toBe(200);
    expect(history.body.invitations.some((item: { id: string }) => item.id === renewed.body.id)).toBe(true);
    expect(JSON.stringify(history.body)).not.toContain('token_hash');
    expect((await get(support, supportBrowser, '/api/admin/invitations?status=unknown')).status).toBe(400);
    const workshops = await pool.query('SELECT id FROM workshops WHERE name=$1', [name]);
    expect(workshops.rowCount).toBe(1);
    const invitations = await pool.query(
      'SELECT id,workshop_id,revoked_by,delivery_status,expires_at <= clock_timestamp() AS expired FROM administrator_invitations WHERE id=ANY($1::uuid[])',
      [[first.body.id, renewed.body.id]]);
    expect(invitations.rows.every((row) => row.workshop_id === workshops.rows[0].id)).toBe(true);
    expect(invitations.rows.find((row) => row.id === first.body.id).expired).toBe(true);
    expect(invitations.rows.find((row) => row.id === renewed.body.id).expired).toBe(false);
    expect(invitations.rows.find((row) => row.id === first.body.id).revoked_by).toBe(support.id);
    expect(invitations.rows.find((row) => row.id === renewed.body.id).delivery_status).toBe('not_confirmed');
    await pool.query('UPDATE administrator_invitations SET accepted_at=now(),accepted_by=$2 WHERE id=$1', [renewed.body.id, support.id]);
    expect((await post(support, supportBrowser, `/api/admin/invitations/${renewed.body.id}/resend`, {})).status).toBe(409);
    const creatorEmail = `creator-concurrency-${implementation}@example.invalid`;
    const creator = await post(support, supportBrowser, '/api/admin/invitations',
      { kind: 'authorize_creator', email: creatorEmail });
    const creatorPath = `/api/admin/invitations/${creator.body.id}/resend`;
    const attempts = await Promise.all([
      post(support, supportBrowser, creatorPath, {}),
      post(support, supportBrowser, creatorPath, {}),
    ]);
    expect(attempts.map((attempt) => attempt.status)).toEqual([201, 201]);
    const pending = await pool.query(`SELECT id FROM administrator_invitations
      WHERE issued_by_platform AND kind='workshop_creator' AND recipient_email=$1
        AND accepted_at IS NULL AND expires_at > clock_timestamp()`, [creatorEmail]);
    expect(pending.rowCount).toBe(1);
  });

  it('verifies a changed email through staged customer OAuth in Worker and Nest', async () => {
    const issuer = await user('email-issuer@example.invalid');
    const workshop = await workspace(issuer.id);
    const oldIdentity = await user('email-old@example.invalid');
    const newIdentity = await user('email-new@example.invalid');
    const wrongIdentity = await user('email-wrong@example.invalid');
    const customer = (await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,email,kind)
       VALUES ($1,'Synthetic email client','8095550100',$2,'person') RETURNING id`,
      [workshop, oldIdentity.email],
    )).rows[0].id as string;
    await pool.query('INSERT INTO customer_account_links (customer_id,workshop_id,user_id) VALUES ($1,$2,$3)',
      [customer, workshop, oldIdentity.id]);
    const service = new CustomerEmailChangeService(new PgDatabase(pool));
    const change = await service.request(workshop, customer, issuer.id, newIdentity.email);
    const wrong = await browser();
    expect((await wrong.request('POST', '/api/invitations/stage', { token: change.token })).status).toBe(201);
    authenticatedUser = wrongIdentity;
    await wrong.request('GET', '/api/auth/google/client');
    expect((await wrong.request('GET', '/api/auth/google/callback?state=synthetic-state&code=ok')).headers.get('location'))
      .toContain('authError=no_workshop');
    const invited = await browser();
    expect((await invited.request('POST', '/api/invitations/stage', { token: change.token })).status).toBe(201);
    authenticatedUser = newIdentity;
    await invited.request('GET', '/api/auth/google/client');
    expect((await invited.request('GET', '/api/auth/google/callback?state=synthetic-state&code=ok')).headers.get('location'))
      .toBe(`${origin}/invitacion`);
    expect(await (await invited.request('GET', '/api/invitations/pending')).json()).toMatchObject({ kind: 'customer_email_change' });
    const accepted = await invited.request('POST', '/api/invitations/accept', {});
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toMatchObject({ kind: 'customer_email_change', linked: true, suspended: false });
    expect((await invited.request('POST', '/api/invitations/stage', { token: change.token })).status).toBe(400);
    expect((await pool.query('SELECT user_id,suspended_at FROM customer_account_links WHERE customer_id=$1', [customer])).rows[0])
      .toMatchObject({ user_id: newIdentity.id, suspended_at: null });
    const nestCustomer = (await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,email,kind)
       VALUES ($1,'Nest email client','8095550101',$2,'person') RETURNING id`, [workshop, oldIdentity.email],
    )).rows[0].id as string;
    const nestIdentity = await user('email-nest@example.invalid');
    const nestChange = await service.request(workshop, nestCustomer, issuer.id, nestIdentity.email);
    const hash = createHash('sha256').update(nestChange.token).digest('hex');
    const headers = { 'x-synthetic-user': nestIdentity.id, 'x-synthetic-destination': 'client_portal', 'x-synthetic-invitation': hash };
    const pending = await request(nest.getHttpServer()).get('/api/invitations/pending').set(headers).expect(200);
    expect(pending.body.kind).toBe('customer_email_change');
    const verified = await request(nest.getHttpServer()).post('/api/invitations/accept').set(headers).set('Origin', origin).send({}).expect(201);
    expect(verified.body).toMatchObject({ kind: 'customer_email_change', linked: false });
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1', [nestCustomer])).rowCount).toBe(0);
  });

  it('invites staff only within the owner workshop and enforces seats on acceptance', async () => {
    const owner = await user('staff-invite-owner@example.invalid');
    const workshop = await workspace(owner.id);
    const first = await user('staff-invite-first@example.invalid');
    const second = await user('staff-invite-second@example.invalid');
    const ownerBrowser = await browser(owner.id);
    const firstBrowser = await browser(first.id);
    const secondBrowser = await browser(second.id);
    const path = `/api/workshops/${workshop}/staff-invitations`;
    expect((await firstBrowser.request('POST', path, { email: first.email })).status).toBe(403);
    expect((await ownerBrowser.request('POST', path, { email: first.email, role: 'owner' })).status).toBe(400);
    expect((await ownerBrowser.request('POST', path, { email: first.email }, 'https://attacker.invalid')).status).toBe(403);
    const issuedFirst = await ownerBrowser.request('POST', path, { email: first.email });
    const issuedSecond = await ownerBrowser.request('POST', path, { email: second.email });
    expect(issuedFirst.status).toBe(201);
    expect(issuedSecond.status).toBe(409);
    const firstToken = tokenFrom(await issuedFirst.json());
    expect((await firstBrowser.request('POST', '/api/invitations/stage', { token: firstToken })).status).toBe(201);
    expect(await (await firstBrowser.request('GET', '/api/invitations/pending')).json())
      .toMatchObject({ kind: 'workshop_member', role: 'staff' });
    expect((await firstBrowser.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    expect((await secondBrowser.request('POST', '/api/invitations/accept', {})).status).toBe(403);
    expect((await ownerBrowser.request('POST', path, { email: second.email })).status).toBe(409);
    expect((await pool.query('SELECT role FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [workshop, first.id])).rows[0].role).toBe('staff');
    expect((await firstBrowser.request('POST', path, { email: second.email })).status).toBe(403);
    expect((await firstBrowser.request('POST', `/api/workshops/${workshop}/administrator-invitations`,
      { kind: 'authorize_creator', email: second.email })).status).toBe(403);
    await pool.query("UPDATE workshops SET subscription_plan='professional' WHERE id=$1", [workshop]);
    const selfInvite = await ownerBrowser.request('POST', path, { email: owner.email });
    expect(selfInvite.status).toBe(201);
    expect((await ownerBrowser.request('POST', '/api/invitations/stage', { token: tokenFrom(await selfInvite.json()) })).status).toBe(201);
    expect((await ownerBrowser.request('POST', '/api/invitations/accept', {})).status).toBe(409);
    expect((await pool.query('SELECT role FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [workshop, owner.id])).rows[0].role).toBe('owner');
  });

  it('lets an invited employee without memberships authenticate and join only the invited workshop', async () => {
    const owner = await user('staff-oauth-owner@example.invalid');
    const workshop = await workspace(owner.id);
    const employee = await user('staff-oauth-employee@example.invalid');
    const issuer = await browser(owner.id);
    const invitation = await issuer.request('POST', `/api/workshops/${workshop}/staff-invitations`, { email: employee.email });
    const invited = await browser();
    expect((await invited.request('POST', '/api/invitations/stage', { token: tokenFrom(await invitation.json()) })).status).toBe(201);
    authenticatedUser = employee;
    await invited.request('GET', '/api/auth/google');
    const callback = await invited.request('GET', '/api/auth/google/callback?state=synthetic-state&code=ok');
    expect(callback.headers.get('location')).toBe(`${origin}/invitacion`);
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    const memberships = await pool.query('SELECT workshop_id,role FROM workshop_memberships WHERE user_id=$1', [employee.id]);
    expect(memberships.rows).toEqual([{ workshop_id: workshop, role: 'staff' }]);
  });

  it('creates staff invitations in Nest without replacing an existing administrator role', async () => {
    const owner = await user('staff-nest-owner@example.invalid');
    const workshop = await workspace(owner.id);
    const employee = await user('staff-nest-employee@example.invalid');
    await workspace(employee.id);
    await pool.query("UPDATE workshops SET subscription_plan='professional' WHERE id=$1", [workshop]);
    const path = `/api/workshops/${workshop}/staff-invitations`;
    const issued = await request(nest.getHttpServer()).post(path).set('x-synthetic-user', owner.id)
      .set('Origin', origin).send({ email: employee.email }).expect(201);
    const hash = createHash('sha256').update(tokenFrom(issued.body)).digest('hex');
    const headers = { 'x-synthetic-user': employee.id, 'x-synthetic-invitation': hash };
    const pending = await request(nest.getHttpServer()).get('/api/invitations/pending').set(headers).expect(200);
    expect(pending.body).toMatchObject({ kind: 'workshop_member', role: 'staff' });
    await request(nest.getHttpServer()).post('/api/invitations/accept').set(headers).set('Origin', origin).send({}).expect(201);
    expect((await pool.query('SELECT role FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [workshop, employee.id])).rows[0].role).toBe('staff');
    const selfInvite = await request(nest.getHttpServer()).post(path).set('x-synthetic-user', owner.id)
      .set('Origin', origin).send({ email: owner.email }).expect(201);
    const selfHash = createHash('sha256').update(tokenFrom(selfInvite.body)).digest('hex');
    await request(nest.getHttpServer()).post('/api/invitations/accept')
      .set({ 'x-synthetic-user': owner.id, 'x-synthetic-invitation': selfHash }).set('Origin', origin).send({}).expect(409);
    expect((await pool.query('SELECT role FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [workshop, owner.id])).rows[0].role).toBe('owner');
  });

  it('removes only the selected workshop employee access and preserves history', async () => {
    const owner = await user('employee-owner@example.invalid');
    const employee = await user('employee-worker@example.invalid');
    const manager = await user('employee-manager@example.invalid');
    const workshop = await workspace(owner.id);
    const otherOwner = await user('employee-other-owner@example.invalid');
    const otherWorkshop = await workspace(otherOwner.id);
    await pool.query("UPDATE workshops SET subscription_plan='professional' WHERE id=$1", [workshop]);
    await pool.query(`INSERT INTO workshop_memberships (workshop_id,user_id,role)
      VALUES ($1,$2,'staff'),($3,$4,'manager')`, [otherWorkshop, employee.id, workshop, manager.id]);
    const ownerBrowser = await browser(owner.id);
    const employeeBrowser = await browser(employee.id);
    const managerBrowser = await browser(manager.id);
    const path = `/api/workshops/${workshop}/employees`;
    const staffInvite = await ownerBrowser.request('POST', `/api/workshops/${workshop}/staff-invitations`, { email: employee.email });
    const adminInvite = await ownerBrowser.request('POST', `/api/workshops/${workshop}/administrator-invitations`,
      { kind: 'authorize_creator', email: employee.email });
    expect(staffInvite.status).toBe(201);
    expect(adminInvite.status).toBe(201);
    const adminToken = tokenFrom(await adminInvite.json());
    await employeeBrowser.request('POST', '/api/invitations/stage', { token: tokenFrom(await staffInvite.json()) });
    expect((await employeeBrowser.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    expect((await employeeBrowser.request('GET', `/api/workshops/${workshop}/customers`)).status).toBe(200);
    expect(await (await managerBrowser.request('GET', path)).json())
      .toMatchObject({ employees: [{ id: employee.id, active: true }] });
    expect((await employeeBrowser.request('GET', path)).status).toBe(403);
    expect((await managerBrowser.request('POST', `${path}/${employee.id}/remove`, {})).status).toBe(403);
    expect((await ownerBrowser.request('POST', `${path}/${employee.id}/remove`, { extra: true })).status).toBe(400);
    expect((await ownerBrowser.request('POST', `${path}/${employee.id}/remove`, {}, 'https://attacker.invalid')).status).toBe(403);
    expect((await ownerBrowser.request('POST', `${path}/${employee.id}/remove`, {})).status).toBe(201);
    expect((await ownerBrowser.request('POST', `${path}/${employee.id}/remove`, {})).status).toBe(409);
    expect((await employeeBrowser.request('POST', '/api/invitations/stage', { token: adminToken })).status).toBe(400);
    expect((await employeeBrowser.request('GET', `/api/workshops/${workshop}/customers`)).status).toBe(403);
    expect((await employeeBrowser.request('GET', `/api/workshops/${otherWorkshop}/customers`)).status).toBe(200);
    expect((await pool.query('SELECT 1 FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [workshop, employee.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM app_users WHERE id=$1', [employee.id])).rowCount).toBe(1);
    expect((await pool.query('SELECT role FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [otherWorkshop, employee.id])).rows[0].role).toBe('staff');
    expect(await (await ownerBrowser.request('GET', path)).json()).toMatchObject({ employees: [{ id: employee.id, active: false }] });
    const reinvite = await ownerBrowser.request('POST', `/api/workshops/${workshop}/staff-invitations`, { email: employee.email });
    await employeeBrowser.request('POST', '/api/invitations/stage', { token: tokenFrom(await reinvite.json()) });
    expect((await employeeBrowser.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    const events = await pool.query('SELECT action FROM workshop_employee_access_events WHERE workshop_id=$1 AND user_id=$2 ORDER BY created_at,id', [workshop, employee.id]);
    expect(events.rows.map((row) => row.action)).toEqual(['granted', 'removed', 'granted']);
    await request(nest.getHttpServer()).post(`${path}/${employee.id}/remove`).set('x-synthetic-user', manager.id)
      .set('Origin', origin).send({}).expect(403);
    await request(nest.getHttpServer()).post(`${path}/${employee.id}/remove`).set('x-synthetic-user', owner.id)
      .set('Origin', origin).send({}).expect(201);
    const nestList = await request(nest.getHttpServer()).get(path).set('x-synthetic-user', owner.id).expect(200);
    expect(nestList.body).toMatchObject({ employees: [{ id: employee.id, active: false }] });
  });

  it.each(['worker', 'nest'])('does not accept an employee invitation revoked while waiting in %s', async (implementation) => {
    const owner = await user(`employee-race-owner-${implementation}@example.invalid`);
    const employee = await user(`employee-race-worker-${implementation}@example.invalid`);
    const workshop = await workspace(owner.id);
    await pool.query("UPDATE workshops SET subscription_plan='professional' WHERE id=$1", [workshop]);
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'staff')", [workshop, employee.id]);
    await pool.query('INSERT INTO workshop_employees (workshop_id,user_id) VALUES ($1,$2)', [workshop, employee.id]);
    const issuer = await browser(owner.id);
    const invited = await browser(employee.id);
    const issued = await issuer.request('POST', `/api/workshops/${workshop}/staff-invitations`, { email: employee.email });
    expect(issued.status).toBe(201);
    const token = tokenFrom(await issued.json());
    const hash = createHash('sha256').update(token).digest('hex');
    await invited.request('POST', '/api/invitations/stage', { token });

    const blocker = await pool.connect();
    let acceptance: Promise<{ status: number }> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query("SET LOCAL lock_timeout = '1s'");
      await blocker.query('SELECT id FROM workshops WHERE id=$1 FOR UPDATE', [workshop]);
      acceptance = implementation === 'worker'
        ? invited.request('POST', '/api/invitations/accept', {})
        : request(nest.getHttpServer()).post('/api/invitations/accept')
          .set({ 'x-synthetic-user': employee.id, 'x-synthetic-invitation': hash })
          .set('Origin', origin).send({}).then((response) => response);
      let waiting = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        const locks = await pool.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock'
            AND query ILIKE '%workshops%' AND query ILIKE '%FOR UPDATE%' LIMIT 1`);
        if (locks.rowCount) { waiting = true; break; }
        await delay(50);
      }
      expect(waiting).toBe(true);
      await blocker.query('UPDATE administrator_invitations SET expires_at=clock_timestamp() WHERE token_hash=$1', [hash]);
      await blocker.query('DELETE FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [workshop, employee.id]);
      await blocker.query('COMMIT');
      expect((await acceptance).status).toBe(403);
      expect((await pool.query('SELECT 1 FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2',
        [workshop, employee.id])).rowCount).toBe(0);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      if (acceptance) await acceptance;
    }
  });

  it.each(['worker', 'nest'])('replaces only this workshop team invitations for the recipient in %s', async (implementation) => {
    const owner = await user(`team-resend-${implementation}-owner@example.invalid`);
    const foreignOwner = await user(`team-resend-${implementation}-foreign@example.invalid`);
    const target = await user(`team-resend-${implementation}-target@example.invalid`);
    const workshop = await workspace(owner.id);
    const foreign = await workspace(foreignOwner.id);
    const issuer = await browser(owner.id);
    const foreignIssuer = await browser(foreignOwner.id);
    const invited = await browser(target.id);
    const url = `/api/workshops/${workshop}/staff-invitations`;
    const old = tokenFrom(await (await issuer.request('POST', url, { email: target.email })).json());
    const other = tokenFrom(await (await foreignIssuer.request('POST', `/api/workshops/${foreign}/staff-invitations`,
      { email: target.email })).json());
    let body: { link: string };
    if (implementation === 'worker') {
      const response = await issuer.request('POST', url, { email: target.email, resend: true });
      expect(response.status).toBe(201);
      body = await response.json() as { link: string };
    } else {
      const response = await request(nest.getHttpServer()).post(url).set('Origin', origin)
        .set('x-synthetic-user', owner.id).send({ email: target.email, resend: true }).expect(201);
      body = response.body as { link: string };
    }
    const renewed = tokenFrom(body);
    const oldHash = createHash('sha256').update(old).digest('hex');
    const oldState = await pool.query('SELECT revoked_by,delivery_status FROM administrator_invitations WHERE token_hash=$1', [oldHash]);
    expect(oldState.rows[0]).toEqual({ revoked_by: owner.id, delivery_status: 'not_confirmed' });
    expect((await invited.request('POST', '/api/invitations/stage', { token: old })).status).toBe(400);
    expect((await invited.request('POST', '/api/invitations/stage', { token: other })).status).toBe(201);
    expect((await invited.request('POST', '/api/invitations/stage', { token: renewed })).status).toBe(201);
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    expect((await pool.query('SELECT role FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [workshop, target.id]))
      .rows[0].role).toBe('staff');
    expect((await pool.query('SELECT 1 FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [foreign, target.id]))
      .rowCount).toBe(0);
  });

  it('enforces guards, origins, strict schemas and UUID validation', async () => {
    const anon = await browser();
    expect((await anon.request('GET', '/api/workshops/creation-permission')).status).toBe(401);
    const person = await user('guard@example.invalid');
    const member = await browser(person.id);
    expect((await member.request('POST', '/api/admin/invitations', { kind: 'authorize_creator', email: person.email }, 'https://attacker.invalid')).status).toBe(403);
    expect((await member.request('POST', '/api/admin/invitations', { kind: 'authorize_creator', email: person.email, extra: true })).status).toBe(400);
    const invalidUuid = await member.request('POST', '/api/workshops/not-uuid/customer-invitations', { email: person.email });
    expect(invalidUuid.status).toBe(400);
    expect(await invalidUuid.json()).toMatchObject({ message: 'Validation failed (uuid is expected)', statusCode: 400 });
    expect((await member.request('POST', '/api/admin/invitations', { kind: 'authorize_creator', email: person.email })).status).toBe(403);
    expect((await anon.request('POST', '/api/invitations/stage', { token: 'bad' })).status).toBe(400);
  });

  it('expires pre-migration invitations without a customer target', async () => {
    const row = await pool.query(
      'SELECT expires_at <= created_at AS expired FROM customer_invitations WHERE token_hash=$1',
      [createHash('sha256').update(legacyToken).digest('hex')],
    );
    expect(row.rows[0].expired).toBe(true);
    const anon = await browser();
    expect((await anon.request('POST', '/api/invitations/stage', { token: legacyToken })).status).toBe(400);
  });

  it('stages across OAuth, verifies recipient and consumes a creation grant once under concurrency', async () => {
    const issuer = await user('platform@example.invalid');
    await pool.query('INSERT INTO platform_administrators (user_id) VALUES ($1)', [issuer.id]);
    const admin = await browser(issuer.id);
    const issue = await admin.request('POST', '/api/admin/invitations', { kind: 'authorize_creator', email: recipient.email.toUpperCase() });
    expect(issue.status).toBe(201);
    const token = tokenFrom(await issue.json());
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const hash = createHash('sha256').update(token).digest('hex');
    const stored = await pool.query('SELECT token_hash, recipient_email FROM administrator_invitations WHERE token_hash=$1', [hash]);
    expect(stored.rows[0].recipient_email).toBe(recipient.email);
    const other = await browser((await user('wrong@example.invalid')).id);
    expect((await other.request('POST', '/api/invitations/stage', { token })).status).toBe(201);
    expect((await other.request('GET', '/api/invitations/pending')).status).toBe(403);
    expect((await other.request('POST', '/api/invitations/accept')).status).toBe(403);
    const invited = await browser();
    expect((await invited.request('POST', '/api/invitations/stage', { token })).status).toBe(201);
    expect((await invited.request('GET', '/api/auth/google')).status).toBe(302);
    const callback = await invited.request('GET', `/api/auth/google/callback?state=${flow.state}&code=synthetic`);
    expect(callback.headers.get('location')).toBe(`${origin}/invitacion`);
    expect(await (await invited.request('GET', '/api/invitations/pending')).json())
      .toMatchObject({ kind: 'workshop_creator', workshopName: null });
    expect((await invited.request('POST', '/api/invitations/accept')).status).toBe(201);
    expect(await (await invited.request('GET', '/api/workshops/creation-permission')).json()).toEqual({ canCreate: true });
    const responses = await Promise.all([
      invited.request('POST', '/api/workshops', { name: 'Concurrent One' }),
      invited.request('POST', '/api/workshops', { name: 'Concurrent Two' }),
    ]);
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([201, 403]);
    expect(await (await invited.request('GET', '/api/workshops/creation-permission')).json()).toEqual({ canCreate: false });
    expect((await invited.request('POST', '/api/invitations/stage', { token })).status).toBe(201);
    expect((await invited.request('POST', '/api/invitations/accept')).status).toBe(201);
    expect((await invited.request('POST', '/api/workshops', { name: 'Forbidden' })).status).toBe(403);
  });

  it('rechecks platform and owner authority when accepting administrator invitations', async () => {
    const issuer = await user('admin@example.invalid');
    const target = await user('owner@example.invalid');
    await pool.query('INSERT INTO platform_administrators (user_id) VALUES ($1)', [issuer.id]);
    const admin = await browser(issuer.id);
    const invited = await browser(target.id);
    const issued = await admin.request('POST', '/api/admin/invitations', {
      kind: 'create_workshop', email: target.email, workshopName: 'Invited workshop',
    });
    expect(issued.status).toBe(201);
    const firstToken = tokenFrom(await issued.json());
    expect((await invited.request('POST', '/api/invitations/stage', { token: firstToken })).status).toBe(201);
    await pool.query('DELETE FROM platform_administrators WHERE user_id = $1', [issuer.id]);
    expect((await invited.request('POST', '/api/invitations/accept')).status).toBe(403);
    await pool.query('INSERT INTO platform_administrators (user_id) VALUES ($1)', [issuer.id]);
    const accepted = await invited.request('POST', '/api/invitations/accept');
    expect(accepted.status).toBe(201);
    const workshopId = (await accepted.json() as { workshopId: string }).workshopId;
    const ownerInvite = await invited.request('POST', `/api/workshops/${workshopId}/administrator-invitations`,
      { kind: 'authorize_creator', email: issuer.email });
    expect(ownerInvite.status).toBe(201);
    const secondToken = tokenFrom(await ownerInvite.json());
    expect((await admin.request('POST', '/api/invitations/stage', { token: secondToken })).status).toBe(201);
    await pool.query("UPDATE workshop_memberships SET role='staff' WHERE workshop_id=$1 AND user_id=$2", [workshopId, target.id]);
    expect((await admin.request('POST', '/api/invitations/accept')).status).toBe(403);
    expect((await invited.request('POST', `/api/workshops/${workshopId}/administrator-invitations`,
      { kind: 'authorize_creator', email: issuer.email })).status).toBe(403);
  });

  it('lets a new administrator accept an owner invitation without prior membership', async () => {
    const owner = await user('existing-owner@example.invalid');
    const workshopId = await workspace(owner.id);
    const ownerBrowser = await browser(owner.id);
    const newAdministrator = await user('new-administrator@example.invalid');
    authenticatedUser = newAdministrator;
    const issue = await ownerBrowser.request(
      'POST', `/api/workshops/${workshopId}/administrator-invitations`,
      { kind: 'authorize_creator', email: newAdministrator.email },
    );
    expect(issue.status).toBe(201);
    const token = tokenFrom(await issue.json());
    const invited = await browser();
    expect((await invited.request('POST', '/api/invitations/stage', { token })).status).toBe(201);
    await invited.request('GET', '/api/auth/google');
    const callback = await invited.request('GET', `/api/auth/google/callback?state=${flow.state}&code=synthetic`);
    expect(callback.headers.get('location')).toBe(`${origin}/invitacion`);
    expect(await (await invited.request('GET', '/api/invitations/pending')).json())
      .toMatchObject({ kind: 'workshop_member', workshopName: 'Synthetic workshop' });
    expect((await invited.request('POST', '/api/invitations/accept')).status).toBe(201);
    expect((await pool.query(
      'SELECT 1 FROM workshop_memberships WHERE workshop_id = $1 AND user_id = $2',
      [workshopId, newAdministrator.id],
    )).rowCount).toBe(1);
    await pool.query('DELETE FROM workshop_memberships WHERE workshop_id = $1 AND user_id = $2',
      [workshopId, newAdministrator.id]);
    expect((await invited.request('POST', '/api/invitations/stage', { token })).status).toBe(201);
    await invited.request('GET', '/api/auth/google');
    const replay = await invited.request('GET', `/api/auth/google/callback?state=${flow.state}&code=synthetic`);
    expect(replay.headers.get('location')).toBe(`${origin}/?authError=no_workshop`);
  });

  it.each([
    { plan: 'starter', limit: 2 },
    { plan: 'professional', limit: 5 },
    { plan: 'business', limit: 15 },
    { plan: 'enterprise', limit: 3 },
  ])('enforces the $plan administrative limit in both backends', async ({ plan, limit }) => {
    const owner = await user(`${plan}-owner@example.invalid`);
    const workshop = await workspace(owner.id);
    await pool.query(
      'UPDATE workshops SET subscription_plan=$2, enterprise_administrator_limit=$3 WHERE id=$1',
      [workshop, plan, plan === 'enterprise' ? limit : null],
    );
    const members = await pool.query(
      `INSERT INTO app_users (google_subject,email,display_name)
       SELECT gen_random_uuid()::text, gen_random_uuid()::text || '@example.invalid', 'Synthetic member'
       FROM generate_series(1, $1::integer) RETURNING id`, [limit - 1],
    );
    for (const [index, member] of members.rows.entries()) {
      await pool.query('INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,$3)',
        [workshop, member.id, index % 2 ? 'manager' : 'staff']);
    }
    const ownerBrowser = await browser(owner.id);
    const body = { kind: 'authorize_creator', email: 'new@example.invalid', resend: true };
    const url = `/api/workshops/${workshop}/administrator-invitations`;
    expect((await ownerBrowser.request('POST', url, body)).status).toBe(409);
    await request(nest.getHttpServer()).post(url).set('Origin', origin).set('x-synthetic-user', owner.id)
      .send(body).expect(409);
    const customer = (await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,email,kind)
       VALUES ($1,'Customer','8095550100','customer@example.invalid','person') RETURNING id`, [workshop],
    )).rows[0].id as string;
    expect((await ownerBrowser.request('POST', `/api/workshops/${workshop}/customer-invitations`,
      { customerId: customer })).status).toBe(201);
    await pool.query('DELETE FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [workshop, members.rows[0].id]);
    expect((await ownerBrowser.request('POST', url, body)).status).toBe(201);
    await request(nest.getHttpServer()).post(url).set('Origin', origin).set('x-synthetic-user', owner.id)
      .send(body).expect(201);
  });

  it('stores the agreed prices and limits and rejects incomplete standard plans', async () => {
    const result = await pool.query(`SELECT code, monthly_usd_cents, annual_usd_cents, administrator_limit, monthly_order_limit
      FROM subscription_plans ORDER BY code`);
    expect(result.rows).toEqual([
      { code: 'business', monthly_usd_cents: 9500, annual_usd_cents: 95000, administrator_limit: 15, monthly_order_limit: 500 },
      { code: 'enterprise', monthly_usd_cents: null, annual_usd_cents: null, administrator_limit: null, monthly_order_limit: null },
      { code: 'professional', monthly_usd_cents: 5000, annual_usd_cents: 50000, administrator_limit: 5, monthly_order_limit: 200 },
      { code: 'starter', monthly_usd_cents: 2500, annual_usd_cents: 25000, administrator_limit: 2, monthly_order_limit: 50 },
    ]);
    await expect(pool.query("UPDATE subscription_plans SET monthly_order_limit=NULL WHERE code='starter'")).rejects.toThrow();
  });

  it('serves the same public plan catalog from Nest and Worker', async () => {
    const worker = await app.request('/api/subscription-plans', {}, env);
    const nestResponse = await request(nest.getHttpServer()).get('/api/subscription-plans').expect(200);
    expect(worker.status).toBe(200);
    expect(worker.headers.get('cache-control')).toContain('no-store');
    expect(nestResponse.headers['cache-control']).toContain('no-store');
    expect(await worker.json()).toEqual(nestResponse.body);
    expect(nestResponse.body.plans).toEqual([
      { code: 'starter', monthlyUsdCents: 2500, annualUsdCents: 25000, administratorLimit: 2, monthlyOrderLimit: 50 },
      { code: 'professional', monthlyUsdCents: 5000, annualUsdCents: 50000, administratorLimit: 5, monthlyOrderLimit: 200 },
      { code: 'business', monthlyUsdCents: 9500, annualUsdCents: 95000, administratorLimit: 15, monthlyOrderLimit: 500 },
      { code: 'enterprise', monthlyUsdCents: null, annualUsdCents: null, administratorLimit: null, monthlyOrderLimit: null },
    ]);
  });

  it('uses the catalog limit when checking administrative capacity', async () => {
    const owner = await user('catalog-capacity-owner@example.invalid');
    const workshop = await workspace(owner.id);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("UPDATE subscription_plans SET administrator_limit=1 WHERE code='starter'");
      const result = await client.query<{ available: boolean }>(
        'SELECT workshop_has_administrator_capacity($1, NULL) AS available', [workshop],
      );
      expect(result.rows[0].available).toBe(false);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('defaults workshops to Starter and requires an explicit Enterprise limit', async () => {
    const owner = await user('enterprise-owner@example.invalid');
    const workshop = await workspace(owner.id);
    expect((await pool.query('SELECT subscription_plan FROM workshops WHERE id=$1', [workshop])).rows[0].subscription_plan).toBe('starter');
    await expect(pool.query("UPDATE workshops SET subscription_plan='enterprise' WHERE id=$1", [workshop])).rejects.toThrow();
    await expect(pool.query("UPDATE workshops SET subscription_plan='enterprise', enterprise_administrator_limit=0 WHERE id=$1", [workshop])).rejects.toThrow();
  });

  it('reserves pending invitations and serializes the final seat across Nest and Worker', async () => {
    const owner = await user('seat-owner@example.invalid');
    const workshop = await workspace(owner.id);
    const issuer = await browser(owner.id);
    const first = await user('seat-first@example.invalid');
    const second = await user('seat-second@example.invalid');
    const url = `/api/workshops/${workshop}/administrator-invitations`;
    const issuedFirst = await issuer.request('POST', url, { kind: 'authorize_creator', email: first.email });
    const issuedSecond = await issuer.request('POST', url, { kind: 'authorize_creator', email: second.email });
    expect([issuedFirst.status, issuedSecond.status]).toEqual([201, 409]);
    const firstToken = tokenFrom(await issuedFirst.json());
    const recipient = await browser(first.id);
    expect((await recipient.request('POST', '/api/invitations/stage', { token: firstToken })).status).toBe(201);
    expect((await recipient.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    expect(Number((await pool.query('SELECT count(*) FROM workshop_memberships WHERE workshop_id=$1', [workshop])).rows[0].count)).toBe(2);
    expect((await issuer.request('POST', url, { kind: 'authorize_creator', email: 'another@example.invalid' })).status).toBe(409);
  });

  it('rechecks pending invitations in both backends and allows acceptance after a plan change', async () => {
    const owner = await user('upgrade-owner@example.invalid');
    const workshop = await workspace(owner.id);
    const issuer = await browser(owner.id);
    const first = await user('upgrade-first@example.invalid');
    const second = await user('upgrade-second@example.invalid');
    await pool.query("UPDATE workshops SET subscription_plan='professional' WHERE id=$1", [workshop]);
    const url = `/api/workshops/${workshop}/administrator-invitations`;
    const issuedFirst = await issuer.request('POST', url, { kind: 'authorize_creator', email: first.email });
    const issuedSecond = await issuer.request('POST', url, { kind: 'authorize_creator', email: second.email });
    const firstToken = tokenFrom(await issuedFirst.json());
    const secondToken = tokenFrom(await issuedSecond.json());
    const filler = await user('upgrade-staff@example.invalid');
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'staff')", [workshop, filler.id]);
    const firstBrowser = await browser(first.id);
    await firstBrowser.request('POST', '/api/invitations/stage', { token: firstToken });
    const secondHash = createHash('sha256').update(secondToken).digest('hex');
    const nestAccept = () => request(nest.getHttpServer()).post('/api/invitations/accept')
      .set('Origin', origin).set('x-synthetic-user', second.id).set('x-synthetic-invitation', secondHash).send({});
    expect((await firstBrowser.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    await nestAccept().expect(201);
    expect(Number((await pool.query(
      'SELECT count(*) FROM administrator_invitations WHERE workshop_id=$1 AND accepted_at IS NULL', [workshop],
    )).rows[0].count)).toBe(0);
  });

  it('does not consume another seat when an invited user is already a workshop member', async () => {
    const owner = await user('existing-seat-owner@example.invalid');
    const workshop = await workspace(owner.id);
    const recipient = await user('existing-seat-recipient@example.invalid');
    const issuer = await browser(owner.id);
    const issue = await issuer.request('POST', `/api/workshops/${workshop}/administrator-invitations`,
      { kind: 'authorize_creator', email: recipient.email });
    const token = tokenFrom(await issue.json());
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'staff')", [workshop, recipient.id]);
    const invited = await browser(recipient.id);
    await invited.request('POST', '/api/invitations/stage', { token });
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    const members = await pool.query('SELECT role FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [workshop, recipient.id]);
    expect(members.rows[0].role).toBe('owner');
    expect(Number((await pool.query('SELECT count(*) FROM workshop_memberships WHERE workshop_id=$1', [workshop])).rows[0].count)).toBe(2);
  });

  it('rejects cross-workshop and creation invitations from a workshop owner', async () => {
    const owner = await user('scoped-owner@example.invalid');
    const otherOwner = await user('other-owner@example.invalid');
    const workshop = await workspace(owner.id);
    const foreign = await workspace(otherOwner.id);
    const ownerBrowser = await browser(owner.id);
    const body = { kind: 'authorize_creator', email: 'invited@example.invalid' };
    expect((await ownerBrowser.request('POST', `/api/workshops/${foreign}/administrator-invitations`, body)).status).toBe(403);
    expect((await ownerBrowser.request('POST', '/api/admin/invitations', body)).status).toBe(403);
    await request(nest.getHttpServer()).post(`/api/workshops/${foreign}/administrator-invitations`)
      .set('Origin', origin).set('x-synthetic-user', owner.id).send(body).expect(403);
    await request(nest.getHttpServer()).post('/api/admin/invitations')
      .set('Origin', origin).set('x-synthetic-user', owner.id).send(body).expect(403);
    expect((await ownerBrowser.request('POST', `/api/workshops/${workshop}/administrator-invitations`,
      { kind: 'create_workshop', email: body.email, workshopName: 'Unauthorized' })).status).toBe(400);
  });

  it('enforces customer email, workshop scope, issuer authorization, expiry and replay', async () => {
    const manager = await user('manager@example.invalid');
    const target = await user('customer@example.invalid');
    const id = await workspace(manager.id, 'manager');
    const foreign = await workspace(manager.id, 'staff');
    const owner = await browser(manager.id);
    const invited = await browser(target.id);
    const created = await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,email,kind)
       VALUES ($1,'Matching','8095550100',$3,'person'),($1,'Wrong','8095550100','other@example.invalid','person'),
         ($2,'Foreign','8095550100',$3,'person') RETURNING id`, [id, foreign, target.email],
    );
    const [matching, wrongEmail, wrongWorkshop] = created.rows.map((row) => row.id as string);
    const withoutEmail = (await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,kind)
       VALUES ($1,'No email','8095550100','person') RETURNING id`, [id],
    )).rows[0].id as string;
    expect((await owner.request('POST', `/api/workshops/${id}/customer-invitations`, { customerId: withoutEmail })).status).toBe(400);
    await request(nest.getHttpServer()).post(`/api/workshops/${id}/customer-invitations`)
      .set('Origin', origin).set('x-synthetic-user', manager.id).send({ customerId: withoutEmail }).expect(400);
    expect((await owner.request('POST', `/api/workshops/${foreign}/customer-invitations`, { customerId: matching })).status).toBe(403);
    expect((await owner.request('POST', `/api/workshops/${id}/customer-invitations`, { customerId: wrongWorkshop })).status).toBe(403);
    const issue = await owner.request('POST', `/api/workshops/${id}/customer-invitations`, { customerId: matching });
    expect(issue.status).toBe(201);
    const invitationToken = tokenFrom(await issue.json());
    const other = await browser((await user('wrong-portal-recipient@example.invalid')).id);
    expect((await other.request('POST', '/api/invitations/stage', { token: invitationToken })).status).toBe(201);
    expect((await other.request('GET', '/api/invitations/pending')).status).toBe(403);
    expect((await other.request('POST', '/api/invitations/accept', {})).status).toBe(403);
    expect((await invited.request('POST', '/api/invitations/stage', { token: invitationToken })).status).toBe(201);
    expect(await (await invited.request('GET', '/api/invitations/pending')).json()).toMatchObject({
      kind: 'customer', workshopName: 'Synthetic workshop', alreadyLinked: false,
    });
    for (const customerId of [wrongEmail, wrongWorkshop]) {
      expect((await invited.request('POST', '/api/invitations/accept', { choice: 'existing', customerId })).status).toBe(400);
    }
    const accepted = await invited.request('POST', '/api/invitations/accept', {});
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toEqual({ kind: 'customer', workshopId: id, customerId: matching });
    expect((await invited.request('POST', '/api/invitations/stage', { token: invitationToken })).status).toBe(400);
    await pool.query('DELETE FROM customer_account_links WHERE customer_id=$1', [matching]);
    expect((await invited.request('POST', '/api/invitations/stage', { token: invitationToken })).status).toBe(400);
    expect((await invited.request('GET', '/api/invitations/pending')).status).toBe(403);
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(403);
    const revoked = await owner.request('POST', `/api/workshops/${id}/customer-invitations`, { customerId: matching });
    const revokedToken = tokenFrom(await revoked.json());
    await invited.request('POST', '/api/invitations/stage', { token: revokedToken });
    await pool.query("UPDATE workshop_memberships SET role='staff' WHERE workshop_id=$1 AND user_id=$2", [id, manager.id]);
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(403);
    await pool.query('UPDATE customer_invitations SET expires_at=now()-interval \'1 second\' WHERE token_hash=$1',
      [createHash('sha256').update(revokedToken).digest('hex')]);
    expect((await invited.request('POST', '/api/invitations/stage', { token: revokedToken })).status).toBe(400);
  });

  it('authenticates a customer without administrative membership and links only the invited record', async () => {
    const manager = await user('portal-issuer@example.invalid');
    const target = await user('portal-recipient@example.invalid');
    const workshop = await workspace(manager.id, 'manager');
    const customer = (await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,email,kind)
       VALUES ($1,'Invited customer','8095550100',$2,'person') RETURNING id`, [workshop, target.email],
    )).rows[0].id as string;
    const issuer = await browser(manager.id);
    const issue = await issuer.request('POST', `/api/workshops/${workshop}/customer-invitations`, { customerId: customer });
    expect(issue.status).toBe(201);
    const token = tokenFrom(await issue.json());
    const invited = await browser();
    const staged = await invited.request('POST', '/api/invitations/stage', { token });
    expect(await staged.json()).toEqual({ staged: true, kind: 'customer' });
    authenticatedUser = target;
    expect((await invited.request('GET', '/api/auth/google/client')).status).toBe(302);
    const callback = await invited.request('GET', `/api/auth/google/callback?state=${flow.state}&code=synthetic`);
    expect(callback.headers.get('location')).toBe(`${origin}/invitacion`);
    expect((await invited.request('GET', '/api/workshops/creation-permission')).status).toBe(401);
    expect((await invited.request('GET', '/api/invitations/pending')).status).toBe(200);
    const accepted = await invited.request('POST', '/api/invitations/accept', {});
    expect(await accepted.json()).toEqual({ kind: 'customer', workshopId: workshop, customerId: customer });
    expect((await pool.query('SELECT 1 FROM workshop_memberships WHERE user_id=$1', [target.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1 AND user_id=$2', [customer, target.id])).rowCount).toBe(1);
    expect((await invited.request('GET', '/api/workshops/creation-permission')).status).toBe(401);
  });

  it('rejects invitations when the customer email changes before acceptance', async () => {
    const manager = await user('changed-email-manager@example.invalid');
    const target = await user('changed-email-recipient@example.invalid');
    const workshop = await workspace(manager.id, 'manager');
    const customer = (await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,email,kind)
       VALUES ($1,'Customer','8095550100',$2,'person') RETURNING id`, [workshop, target.email],
    )).rows[0].id as string;
    const issuer = await browser(manager.id);
    const issue = await issuer.request('POST', `/api/workshops/${workshop}/customer-invitations`, { customerId: customer });
    const token = tokenFrom(await issue.json());
    const invited = await browser(target.id);
    await invited.request('POST', '/api/invitations/stage', { token });
    await pool.query("UPDATE customers SET email='changed@example.invalid' WHERE id=$1", [customer]);
    expect((await invited.request('GET', '/api/invitations/pending')).status).toBe(403);
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(403);
    await request(nest.getHttpServer()).post('/api/invitations/accept')
      .set('Origin', origin).set('x-synthetic-user', target.id)
      .set('x-synthetic-invitation', createHash('sha256').update(token).digest('hex')).send({}).expect(403);
  });

  it('revokes only pending invitations for an authorized customer across Worker and Nest', async () => {
    const owner = await user('revocation-owner@example.invalid');
    const manager = await user('revocation-manager@example.invalid');
    const staff = await user('revocation-staff@example.invalid');
    const target = await user('revocation-target@example.invalid');
    const workshop = await workspace(owner.id);
    const foreign = await workspace(owner.id);
    await pool.query(`INSERT INTO workshop_memberships (workshop_id,user_id,role)
      VALUES ($1,$2,'manager'),($1,$3,'staff')`, [workshop, manager.id, staff.id]);
    const customers = await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'Target','8095550100',$3,'person'),($2,'Other','8095550100',$3,'person') RETURNING id`,
      [workshop, foreign, target.email]);
    const [customer, foreignCustomer] = customers.rows.map((row) => row.id as string);
    const ownerBrowser = await browser(owner.id);
    const managerBrowser = await browser(manager.id);
    const staffBrowser = await browser(staff.id);
    const invited = await browser(target.id);
    const url = `/api/workshops/${workshop}/customers/${customer}/customer-invitations`;
    const issue = async (id: string, customerId: string) => tokenFrom(await (await ownerBrowser.request(
      'POST', `/api/workshops/${id}/customer-invitations`, { customerId },
    )).json());
    const first = await issue(workshop, customer);
    const second = await issue(workshop, customer);
    const other = await issue(foreign, foreignCustomer);
    const hash = createHash('sha256').update(first).digest('hex');
    expect((await invited.request('POST', '/api/invitations/stage', { token: first })).status).toBe(201);
    expect(await (await managerBrowser.request('GET', url)).json()).toEqual({ pendingCount: 2 });
    expect((await staffBrowser.request('GET', url)).status).toBe(403);
    expect((await staffBrowser.request('POST', `${url}/revoke`, {})).status).toBe(403);
    expect((await managerBrowser.request('POST', `${url}/revoke`, { extra: true })).status).toBe(400);
    expect((await managerBrowser.request('POST',
      `/api/workshops/${foreign}/customers/${foreignCustomer}/customer-invitations/revoke`, {})).status).toBe(403);
    await request(nest.getHttpServer()).post(`${url}/revoke`).set('Origin', origin)
      .set('x-synthetic-user', staff.id).send({}).expect(403);
    const revoked = await managerBrowser.request('POST', `${url}/revoke`, {});
    expect(await revoked.json()).toEqual({ revoked: 2 });
    const nestStatus = await request(nest.getHttpServer()).get(url).set('x-synthetic-user', owner.id).expect(200);
    expect(nestStatus.body).toEqual({ pendingCount: 0 });
    for (const token of [first, second]) {
      expect((await invited.request('POST', '/api/invitations/stage', { token })).status).toBe(400);
    }
    expect((await invited.request('GET', '/api/invitations/pending')).status).toBe(403);
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(403);
    await request(nest.getHttpServer()).post('/api/invitations/accept').set('Origin', origin)
      .set('x-synthetic-user', target.id).set('x-synthetic-invitation', hash).send({}).expect(403);
    const rows = await pool.query('SELECT revoked_by FROM customer_invitations WHERE token_hash=$1', [hash]);
    expect(rows.rows[0].revoked_by).toBe(manager.id);
    expect((await invited.request('POST', '/api/invitations/stage', { token: other })).status).toBe(201);
    const renewed = await issue(workshop, customer);
    const nestRevoke = await request(nest.getHttpServer()).post(`${url}/revoke`).set('Origin', origin)
      .set('x-synthetic-user', owner.id).send({}).expect(201);
    expect(nestRevoke.body).toEqual({ revoked: 1 });
    expect((await invited.request('POST', '/api/invitations/stage', { token: renewed })).status).toBe(400);
  });

  it.each(['worker', 'nest'])('serializes revocation against acceptance in %s', async (implementation) => {
    const manager = await user(`race-${implementation}-manager@example.invalid`);
    const target = await user(`race-${implementation}-target@example.invalid`);
    const workshop = await workspace(manager.id, 'manager');
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'Race','8095550100',$2,'person') RETURNING id`, [workshop, target.email])).rows[0].id as string;
    const issuer = await browser(manager.id);
    const invited = await browser(target.id);
    const issue = await issuer.request('POST', `/api/workshops/${workshop}/customer-invitations`, { customerId: customer });
    const token = tokenFrom(await issue.json());
    const hash = createHash('sha256').update(token).digest('hex');
    await invited.request('POST', '/api/invitations/stage', { token });
    const url = `/api/workshops/${workshop}/customers/${customer}/customer-invitations/revoke`;
    const [accept, revoke] = implementation === 'worker'
      ? await Promise.all([invited.request('POST', '/api/invitations/accept', {}), issuer.request('POST', url, {})])
      : await Promise.all([
        request(nest.getHttpServer()).post('/api/invitations/accept').set('Origin', origin)
          .set('x-synthetic-user', target.id).set('x-synthetic-invitation', hash).send({}),
        request(nest.getHttpServer()).post(url).set('Origin', origin).set('x-synthetic-user', manager.id).send({}),
      ]);
    expect(revoke.status).toBe(201);
    const result = await pool.query(`SELECT accepted_at IS NOT NULL AS accepted, revoked_at IS NOT NULL AS revoked
      FROM customer_invitations WHERE token_hash=$1`, [hash]);
    expect(result.rows[0]).toEqual(accept.status === 201
      ? { accepted: true, revoked: false } : { accepted: false, revoked: true });
    expect([201, 403]).toContain(accept.status);
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1', [customer])).rowCount)
      .toBe(accept.status === 201 ? 1 : 0);
  });

  it.each(['worker', 'nest'])('replaces pending customer links atomically in %s', async (implementation) => {
    const manager = await user(`resend-${implementation}-manager@example.invalid`);
    const target = await user(`resend-${implementation}-target@example.invalid`);
    const workshop = await workspace(manager.id, 'manager');
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'Synthetic','8095550100',$2,'person') RETURNING id`, [workshop, target.email])).rows[0].id as string;
    const issuer = await browser(manager.id);
    const invited = await browser(target.id);
    const url = `/api/workshops/${workshop}/customer-invitations`;
    const old = await issuer.request('POST', url, { customerId: customer });
    const oldToken = tokenFrom(await old.json());
    let result: { link: string };
    if (implementation === 'worker') {
      const response = await issuer.request('POST', url, { customerId: customer, resend: true });
      expect(response.status).toBe(201);
      result = await response.json() as { link: string };
    } else {
      const response = await request(nest.getHttpServer()).post(url).set('Origin', origin)
        .set('x-synthetic-user', manager.id).send({ customerId: customer, resend: true }).expect(201);
      result = response.body as { link: string };
    }
    const newToken = tokenFrom(result);
    expect(newToken).not.toBe(oldToken);
    expect((await invited.request('POST', '/api/invitations/stage', { token: oldToken })).status).toBe(400);
    expect((await invited.request('POST', '/api/invitations/stage', { token: newToken })).status).toBe(201);
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    const records = await pool.query(`SELECT accepted_at IS NOT NULL AS accepted, revoked_at IS NOT NULL AS revoked
      FROM customer_invitations WHERE customer_id=$1 ORDER BY created_at,id`, [customer]);
    expect(records.rows).toEqual([{ accepted: false, revoked: true }, { accepted: true, revoked: false }]);
  });

  it.each(['worker', 'nest'])('serializes customer acceptance against resending in %s', async (implementation) => {
    const manager = await user(`accept-resend-${implementation}-manager@example.invalid`);
    const target = await user(`accept-resend-${implementation}-target@example.invalid`);
    const workshop = await workspace(manager.id, 'manager');
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'Synthetic','8095550100',$2,'person') RETURNING id`, [workshop, target.email])).rows[0].id as string;
    const issuer = await browser(manager.id);
    const invited = await browser(target.id);
    const url = `/api/workshops/${workshop}/customer-invitations`;
    const issued = await issuer.request('POST', url, { customerId: customer });
    const token = tokenFrom(await issued.json());
    const hash = createHash('sha256').update(token).digest('hex');
    await invited.request('POST', '/api/invitations/stage', { token });
    const [accept, resend] = implementation === 'worker'
      ? await Promise.all([
        invited.request('POST', '/api/invitations/accept', {}),
        issuer.request('POST', url, { customerId: customer, resend: true }),
      ])
      : await Promise.all([
        request(nest.getHttpServer()).post('/api/invitations/accept').set('Origin', origin)
          .set('x-synthetic-user', target.id).set('x-synthetic-invitation', hash).send({}),
        request(nest.getHttpServer()).post(url).set('Origin', origin).set('x-synthetic-user', manager.id)
          .send({ customerId: customer, resend: true }),
      ]);
    expect([accept.status, resend.status]).toSatisfy((statuses: number[]) =>
      (statuses[0] === 201 && statuses[1] === 409) || (statuses[0] === 403 && statuses[1] === 201));
    const linkCount = (await pool.query('SELECT count(*)::int AS count FROM customer_account_links WHERE customer_id=$1', [customer]))
      .rows[0].count as number;
    expect(linkCount).toBe(accept.status === 201 ? 1 : 0);
    const pending = (await pool.query(`SELECT count(*)::int AS count FROM customer_invitations
      WHERE customer_id=$1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()`, [customer]))
      .rows[0].count as number;
    expect(pending).toBe(resend.status === 201 ? 1 : 0);
  });

  it.each([
    ['worker', 'revoked'], ['nest', 'revoked'], ['worker', 'expired'], ['nest', 'expired'],
  ])('rechecks a customer invitation %s after it is %s while waiting for the customer lock', async (implementation, change) => {
    const manager = await user(`waiting-${implementation}-${change}-manager@example.invalid`);
    const target = await user(`waiting-${implementation}-${change}-target@example.invalid`);
    const workshop = await workspace(manager.id, 'manager');
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'Synthetic','8095550100',$2,'person') RETURNING id`, [workshop, target.email])).rows[0].id as string;
    const issuer = await browser(manager.id);
    const invited = await browser(target.id);
    const issued = await issuer.request('POST', `/api/workshops/${workshop}/customer-invitations`, { customerId: customer });
    const token = tokenFrom(await issued.json());
    const hash = createHash('sha256').update(token).digest('hex');
    await invited.request('POST', '/api/invitations/stage', { token });
    const blocker = await pool.connect();
    let acceptance: Promise<{ status: number }> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query("SET LOCAL lock_timeout = '1s'");
      await blocker.query('SELECT id FROM customers WHERE id=$1 FOR UPDATE', [customer]);
      acceptance = implementation === 'worker'
        ? invited.request('POST', '/api/invitations/accept', {})
        : request(nest.getHttpServer()).post('/api/invitations/accept')
          .set({ 'x-synthetic-user': target.id, 'x-synthetic-invitation': hash })
          .set('Origin', origin).send({}).then((response) => response);
      let waiting = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        const locks = await pool.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock'
            AND query ILIKE '%customers%' AND query ILIKE '%FOR UPDATE%' LIMIT 1`);
        if (locks.rowCount) { waiting = true; break; }
        await delay(50);
      }
      expect(waiting).toBe(true);
      if (change === 'revoked') {
        await blocker.query('UPDATE customer_invitations SET revoked_at=clock_timestamp(),revoked_by=$2 WHERE token_hash=$1',
          [hash, manager.id]);
      } else {
        await blocker.query("UPDATE customer_invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=$1", [hash]);
      }
      await blocker.query('COMMIT');
      expect((await acceptance).status).toBe(403);
      expect((await pool.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1', [customer])).rowCount).toBe(0);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      if (acceptance) await acceptance;
    }
  });

  it('denies portal authentication when an invitation is revoked during OAuth', async () => {
    const manager = await user('revoked-oauth-manager@example.invalid');
    const target = await user('revoked-oauth-target@example.invalid');
    const workshop = await workspace(manager.id, 'manager');
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'OAuth target','8095550100',$2,'person') RETURNING id`, [workshop, target.email])).rows[0].id as string;
    const issuer = await browser(manager.id);
    const invitation = await issuer.request('POST', `/api/workshops/${workshop}/customer-invitations`, { customerId: customer });
    const token = tokenFrom(await invitation.json());
    const hash = createHash('sha256').update(token).digest('hex');
    const identity = nest.get(IdentityRepository);
    expect(await identity.hasCustomerAccess(target.id, hash)).toBe(true);
    const invited = await browser();
    expect((await invited.request('POST', '/api/invitations/stage', { token })).status).toBe(201);
    expect((await invited.request('GET', '/api/auth/google/client')).status).toBe(302);
    expect((await issuer.request('POST',
      `/api/workshops/${workshop}/customers/${customer}/customer-invitations/revoke`, {})).status).toBe(201);
    expect(await identity.hasCustomerAccess(target.id, hash)).toBe(false);
    authenticatedUser = target;
    const callback = await invited.request('GET', `/api/auth/google/callback?state=${flow.state}&code=synthetic`);
    expect(callback.headers.get('location')).toBe(`${origin}/portal?authError=no_workshop`);
  });

  it('keeps an active customer link when revoking another pending invitation', async () => {
    const manager = await user('active-link-manager@example.invalid');
    const target = await user('active-link-target@example.invalid');
    const workshop = await workspace(manager.id, 'manager');
    const customer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'Active target','8095550100',$2,'person') RETURNING id`, [workshop, target.email])).rows[0].id as string;
    const issuer = await browser(manager.id);
    const invited = await browser(target.id);
    const issue = () => issuer.request('POST', `/api/workshops/${workshop}/customer-invitations`, { customerId: customer });
    const first = tokenFrom(await (await issue()).json());
    const second = tokenFrom(await (await issue()).json());
    await invited.request('POST', '/api/invitations/stage', { token: first });
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    const revoked = await issuer.request('POST',
      `/api/workshops/${workshop}/customers/${customer}/customer-invitations/revoke`, {});
    expect(await revoked.json()).toEqual({ revoked: 1 });
    expect((await invited.request('POST', '/api/invitations/stage', { token: second })).status).toBe(400);
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1 AND user_id=$2',
      [customer, target.id])).rowCount).toBe(1);
    expect(await nest.get(IdentityRepository).hasCustomerAccess(target.id, undefined)).toBe(true);
  });

  it.each(['worker', 'nest'])('suspends and reactivates a linked customer through %s without deleting the link', async (implementation) => {
    const owner = await user(`suspend-${implementation}-owner@example.invalid`);
    const manager = await user(`suspend-${implementation}-manager@example.invalid`);
    const target = await user(`suspend-${implementation}-client@example.invalid`);
    const workshop = await workspace(owner.id);
    const foreign = await workspace(owner.id);
    await pool.query(`INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'manager')`, [workshop, manager.id]);
    const customers = await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'Target','8095550100',$3,'person'),($2,'Other','8095550100',$3,'person') RETURNING id`,
      [workshop, foreign, target.email]);
    const [customer, foreignCustomer] = customers.rows.map((row) => row.id as string);
    await pool.query(`INSERT INTO customer_account_links (workshop_id,customer_id,user_id)
      VALUES ($1,$2,$3),($4,$5,$3)`, [workshop, customer, target.id, foreign, foreignCustomer]);
    const oldUntil = Date.now() + SESSION_DURATION_MS - 5000;
    await pool.query(`INSERT INTO sessions (sid,sess,expire) VALUES
      ($1,$2,now()+interval '1 hour'),($3,$4,now()+interval '1 hour')`,
    [`portal-${implementation}`, JSON.stringify({ userId: target.id, authDestination: 'client_portal', authenticatedUntil: oldUntil }),
      `admin-${implementation}`, JSON.stringify({ userId: target.id, authDestination: 'workshop' })]);
    const ownerBrowser = await browser(owner.id);
    const managerBrowser = await browser(manager.id);
    const base = `/api/workshops/${workshop}/customers/${customer}/portal-access`;
    expect((await managerBrowser.request('POST', `${base}/suspend`, {})).status).toBe(403);
    await request(nest.getHttpServer()).post(`${base}/suspend`).set('Origin', origin)
      .set('x-synthetic-user', manager.id).send({}).expect(403);
    const suspend = implementation === 'worker'
      ? await ownerBrowser.request('POST', `${base}/suspend`, {})
      : await request(nest.getHttpServer()).post(`${base}/suspend`).set('Origin', origin).set('x-synthetic-user', owner.id).send({});
    expect(suspend.status).toBe(201);
    expect((await pool.query('SELECT 1 FROM sessions WHERE sid=$1', [`portal-${implementation}`])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM sessions WHERE sid=$1', [`admin-${implementation}`])).rowCount).toBe(1);
    expect(await nest.get(IdentityRepository).isPortalSessionCurrent(target.id, oldUntil)).toBe(false);
    await pool.query(`INSERT INTO sessions (sid,sess,expire) VALUES ($1,$2,now()+interval '1 hour')`,
      [`portal-${implementation}`, JSON.stringify({ userId: target.id, authDestination: 'client_portal', authenticatedUntil: oldUntil })]);
    const staleCookie = `kotailor.sid=${encodeURIComponent(signSessionId(`portal-${implementation}`, env.SESSION_SECRET!))}`;
    expect((await app.request('/api/client/workshops', { headers: { Cookie: staleCookie } }, env)).status).toBe(401);
    const links = await pool.query(`SELECT customer_id, suspended_at IS NOT NULL AS suspended
      FROM customer_account_links WHERE user_id=$1 ORDER BY customer_id`, [target.id]);
    expect(links.rows).toHaveLength(2);
    expect(links.rows.find((row) => row.customer_id === customer).suspended).toBe(true);
    expect(links.rows.find((row) => row.customer_id === foreignCustomer).suspended).toBe(false);
    const status = await ownerBrowser.request('GET', base);
    expect(await status.json()).toEqual({ status: 'SUSPENDED' });
    await pool.query(`UPDATE customer_account_links SET suspension_reason='email_change' WHERE customer_id=$1`, [customer]);
    expect((await ownerBrowser.request('POST', `${base}/reactivate`, {})).status).toBe(409);
    await request(nest.getHttpServer()).post(`${base}/reactivate`).set('Origin', origin)
      .set('x-synthetic-user', owner.id).send({}).expect(409);
    await pool.query(`UPDATE customer_account_links SET suspension_reason='manual' WHERE customer_id=$1`, [customer]);
    await pool.query("UPDATE customers SET email='changed@example.invalid' WHERE id=$1", [customer]);
    expect((await ownerBrowser.request('POST', `${base}/reactivate`, {})).status).toBe(409);
    await pool.query('UPDATE customers SET email=$2 WHERE id=$1', [customer, target.email]);
    const reactivate = implementation === 'worker'
      ? await ownerBrowser.request('POST', `${base}/reactivate`, {})
      : await request(nest.getHttpServer()).post(`${base}/reactivate`).set('Origin', origin).set('x-synthetic-user', owner.id).send({});
    expect(reactivate.status).toBe(201);
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1 AND suspended_at IS NULL', [customer])).rowCount).toBe(1);
    expect((await pool.query('SELECT action FROM customer_portal_access_events WHERE customer_id=$1 ORDER BY created_at', [customer])).rows
      .map((row) => row.action)).toEqual(['suspended', 'reactivated']);
  });

  it('serializes competing customer invitations without duplicate links or customers', async () => {
    const manager = await user('parallel-manager@example.invalid');
    const target = await user('parallel-customer@example.invalid');
    const id = await workspace(manager.id, 'manager');
    const issuer = await browser(manager.id);
    const customer = (await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,email,kind)
       VALUES ($1,'Concurrent customer','8095550100',$2,'person') RETURNING id`, [id, target.email],
    )).rows[0].id as string;
    const firstIssue = await issuer.request('POST', `/api/workshops/${id}/customer-invitations`, { customerId: customer });
    const secondIssue = await issuer.request('POST', `/api/workshops/${id}/customer-invitations`, { customerId: customer });
    const first = await browser(target.id);
    const second = await browser(target.id);
    await first.request('POST', '/api/invitations/stage', { token: tokenFrom(await firstIssue.json()) });
    await second.request('POST', '/api/invitations/stage', { token: tokenFrom(await secondIssue.json()) });
    const attempts = await Promise.all([first, second].map((client) =>
      client.request('POST', '/api/invitations/accept', {})));
    expect(attempts.map((response) => response.status).sort((a, b) => a - b)).toEqual([201, 409]);
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE workshop_id=$1', [id])).rowCount).toBe(1);
    expect((await pool.query('SELECT 1 FROM customers WHERE workshop_id=$1', [id])).rowCount).toBe(1);
  });

  it('consumes one customer invitation only once under concurrent acceptance', async () => {
    const manager = await user('single-use-manager@example.invalid');
    const target = await user('single-use-client@example.invalid');
    const workshop = await workspace(manager.id, 'manager');
    const issuer = await browser(manager.id);
    const first = await browser(target.id);
    const second = await browser(target.id);
    const customer = (await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,email,kind)
       VALUES ($1,'Synthetic customer','8095550100',$2,'person') RETURNING id`, [workshop, target.email],
    )).rows[0].id as string;
    const issue = await issuer.request('POST', `/api/workshops/${workshop}/customer-invitations`, { customerId: customer });
    const token = tokenFrom(await issue.json());
    expect((await first.request('POST', '/api/invitations/stage', { token })).status).toBe(201);
    expect((await second.request('POST', '/api/invitations/stage', { token })).status).toBe(201);
    const responses = await Promise.all([first, second].map((client) =>
      client.request('POST', '/api/invitations/accept', {})));
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([201, 403]);
    expect((await first.request('POST', '/api/invitations/stage', { token })).status).toBe(400);
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1', [customer])).rowCount).toBe(1);
  });

  it('rejects concurrent customer invitation reuse in NestJS', async () => {
    const manager = await user('nest-single-use-manager@example.invalid');
    const target = await user('nest-single-use-client@example.invalid');
    const workshop = await workspace(manager.id, 'manager');
    const issuer = await browser(manager.id);
    await workspace(target.id);
    const customer = (await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,email,kind)
       VALUES ($1,'Synthetic customer','8095550100',$2,'person') RETURNING id`, [workshop, target.email],
    )).rows[0].id as string;
    const issue = await issuer.request('POST', `/api/workshops/${workshop}/customer-invitations`, { customerId: customer });
    const token = tokenFrom(await issue.json());
    const hash = createHash('sha256').update(token).digest('hex');
    const accept = () => request(nest.getHttpServer()).post('/api/invitations/accept')
      .set('Origin', origin).set('x-synthetic-user', target.id).set('x-synthetic-invitation', hash)
      .send({});
    const responses = await Promise.all([accept(), accept()]);
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([201, 403]);
    await request(nest.getHttpServer()).post('/api/invitations/stage').set('Origin', origin)
      .send({ token }).expect(400);
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1', [customer])).rowCount).toBe(1);
  });
});

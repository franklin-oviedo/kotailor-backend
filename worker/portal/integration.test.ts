import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import session from 'express-session';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClientPortalController } from '../../src/customers/client-portal.controller.js';
import { IdentityRepository } from '../../src/auth/identity.repository.js';
import { CONFIGURATION } from '../../src/config.js';
import { Database } from '../../src/database/database.js';
import { PortalPrivacyRequestsController, WorkshopPrivacyHoldsController, WorkshopPrivacyQueueController, WorkshopPrivacyRequestsController } from '../../src/privacy/privacy-requests.controller.js';
import { PrivacyRequestsService } from '../../src/privacy/privacy-requests.service.js';
import type { WorkerBindings } from '../index.js';
import { createTestApp as createApp } from '../testing/app.js';
import { newSessionId, signSessionId } from '../auth/cookie.js';
import { SESSION_DURATION_MS } from '../auth/types.js';
import { AuthDestination } from '../../src/auth/auth.types.js';
import type { SqlClient, WorkshopsDatabase } from '../workshops/service.js';

const databaseSuite = process.env.RUN_WORKER_DB_INTEGRATION === 'true' ? describe : describe.skip;
const env: WorkerBindings = {
  ENVIRONMENT: 'production', FRONTEND_ORIGIN: 'https://tailor.kolectiv.com.do',
  GOOGLE_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
  GOOGLE_CLIENT_ID: 'synthetic', GOOGLE_CLIENT_SECRET: 'synthetic',
  SESSION_SECRET: 'synthetic-session-secret-over-32-characters', DATABASE_URL: 'synthetic-only',
};
const sql = (parts: TemplateStringsArray, values: unknown[]) => ({
  text: parts.map((part, i) => part + (i < values.length ? `$${i + 1}` : '')).join(''), values,
});
class PgDatabase implements WorkshopsDatabase {
  constructor(private readonly pool: pg.Pool) {}
  async $queryRaw<T = unknown>(parts: TemplateStringsArray, ...values: unknown[]): Promise<T> {
    return (await this.pool.query(sql(parts, values))).rows as T;
  }
  async $transaction<T>(callback: (tx: SqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: SqlClient = { async $queryRaw<R = unknown>(parts: TemplateStringsArray, ...values: unknown[]): Promise<R> {
        return (await client.query(sql(parts, values))).rows as R;
      } };
      const result = await callback(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
  async $disconnect() {}
}

databaseSuite('Worker portal and appointments with isolated PostgreSQL', () => {
  let container: string;
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let nest: NestExpressApplication;
  let workshop: string;
  let foreignWorkshop: string;
  let owner: string;
  let staff: string;
  let client: string;
  let other: string;
  let customer: string;
  let otherCustomer: string;
  const measurements = { waist: 70, hip: 90, totalLength: 100, kneeWidth: 40, hemWidth: 30, rise: 25 };

  beforeAll(async () => {
    const existingDatabase = process.env.KOTAILOR_TEST_DATABASE;
    if (existingDatabase) {
      if (!/^kotailor_invitation_test_[a-f0-9]{32}$/.test(existingDatabase)) throw new Error('An isolated test database is required');
      pool = new pg.Pool({ database: existingDatabase, max: 12 });
    } else {
      container = execFileSync('docker', ['run', '--pull=never', '--rm', '-d', '--name',
        `kotailor-portal-test-${randomBytes(8).toString('hex')}`, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
        '-p', '127.0.0.1::5432', 'postgres:17-alpine'], { encoding: 'utf8' }).trim();
      const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
      pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
    }
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
    }
    if (!ready) throw new Error('Isolated PostgreSQL did not start');
    if (existingDatabase) {
      const existing = await pool.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') LIMIT 1`);
      if (existing.rowCount) throw new Error('The portal test database must be empty');
    }
    for (const file of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '004_measurement_garments.sql',
      '005_garment_catalog.sql', '006_catalog_revision.sql', '007_orders.sql', '009_administrator_invitations.sql',
      '010_customer_invitations.sql',
      '011_client_measurement_drafts.sql', '012_measurement_submissions.sql', '015_appointments.sql',
      '016_appointment_operations.sql', '017_calendar_connections.sql', '018_calendar_connection_epoch.sql',
      '019_calendar_selection.sql', '020_calendar_sync_retry.sql', '021_calendar_move.sql', '022_calendar_reconciliation.sql',
      '023_calendar_move_retry.sql', '024_order_payments.sql', '025_administrative_invoices.sql',
      '032_customer_address.sql', '034_catalog_laundry.sql', '041_customer_invitation_revocation.sql',
      '047_invitation_delivery_and_revocation.sql',
      '042_customer_portal_suspension.sql', '044_customer_email_changes.sql', '051_privacy_request_intake.sql',
      '052_privacy_review_and_holds.sql', '053_privacy_review_decisions.sql',
      '054_privacy_approvals_conservation.sql', '039_workshop_administrator_limits.sql',
      '050_subscription_plan_catalog.sql', '055_saas_subscription_engine.sql']) {
      await pool.query(await readFile(`migrations/${file}`, 'utf8'));
    }
    const users = await pool.query(`INSERT INTO app_users (google_subject,email,display_name)
      VALUES ('owner','owner@example.invalid','Owner'),('staff','staff@example.invalid','Staff'),
        ('client','client@example.invalid','Client'),('other','other@example.invalid','Other') RETURNING id`);
    [owner, staff, client, other] = users.rows.map((row) => row.id as string);
    workshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Synthetic workshop') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'staff')", [workshop, owner, staff]);
    const customers = await pool.query(`INSERT INTO customers (workshop_id,name,phone,kind)
      VALUES ($1,'Synthetic Client','8095550100','person'),($1,'Other Client','8095550100','person') RETURNING id`, [workshop]);
    [customer, otherCustomer] = customers.rows.map((row) => row.id as string);
    await pool.query('INSERT INTO customer_account_links (workshop_id,customer_id,user_id) VALUES ($1,$2,$3),($1,$4,$5)',
      [workshop, customer, client, otherCustomer, other]);
    foreignWorkshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Foreign catalog') RETURNING id")).rows[0].id;
    const foreignCustomer = (await pool.query(
      "INSERT INTO customers (workshop_id,name,phone,kind) VALUES ($1,'Other synthetic client','8095550100','person') RETURNING id",
      [foreignWorkshop],
    )).rows[0].id;
    await pool.query('INSERT INTO customer_account_links (workshop_id,customer_id,user_id) VALUES ($1,$2,$3)',
      [foreignWorkshop, foreignCustomer, other]);
    await pool.query(`INSERT INTO workshop_billing_profiles
      (workshop_id,trade_name,legal_name,rnc,phone,email,fiscal_address,updated_by)
      VALUES ($1,'Synthetic workshop','Private legal identity','000000000','8095550100',
        'workshop@example.invalid','Synthetic address',$2)`, [workshop, owner]);
    await pool.query(`INSERT INTO garment_catalog
      (workshop_id,name,category,base_price_cents,tax_treatment,measurement_garments,instructions)
      VALUES ($1,'Camisa a medida','tailoring',150050,'taxable','{shirts}','Private production instructions'),
        ($1,'Arreglo de prenda','alteration',10000,'exempt','{}','Internal note'),
        ($1,'Lavado 100%_','laundry',25000,'taxable','{}','Internal note'),
        ($2,'Foreign service','tailoring',99999,'taxable','{}','Foreign instructions')`,
      [workshop, foreignWorkshop]);
    app = createApp(undefined, undefined, () => new PgDatabase(pool), () => new PgDatabase(pool), () => new PgDatabase(pool));
    const module = await Test.createTestingModule({
      controllers: [ClientPortalController, PortalPrivacyRequestsController, WorkshopPrivacyHoldsController, WorkshopPrivacyQueueController, WorkshopPrivacyRequestsController],
      providers: [
        { provide: Database, useValue: { pool } },
        { provide: CONFIGURATION, useValue: { frontendOrigin: env.FRONTEND_ORIGIN } },
        IdentityRepository,
      ],
    }).compile();
    nest = module.createNestApplication<NestExpressApplication>();
    nest.setGlobalPrefix('api');
    nest.use(session({ secret: 'synthetic-isolated-portal-test-only', resave: false, saveUninitialized: false }));
    nest.use((req: Request, _res: Response, next: NextFunction) => {
      req.session.userId = req.get('x-synthetic-user');
      req.session.authenticatedUntil = Date.now() + SESSION_DURATION_MS;
      req.session.authDestination = req.get('x-synthetic-destination') === 'workshop'
        ? AuthDestination.Workshop : AuthDestination.ClientPortal;
      next();
    });
    await nest.init();
  }, 30_000);
  afterAll(async () => {
    if (nest) await nest.close();
    if (pool) await pool.end();
    if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
  }, 30_000);

  async function browser(userId?: string) {
    const sid = newSessionId();
    if (userId) await pool.query("INSERT INTO sessions (sid,sess,expire) VALUES ($1,$2,now()+interval '8 hours')",
      [sid, JSON.stringify({ userId, authenticatedUntil: Date.now() + SESSION_DURATION_MS })]);
    const cookie = `kotailor.sid=${encodeURIComponent(signSessionId(sid, env.SESSION_SECRET!))}`;
    return async (method: string, path: string, data?: unknown, requestOrigin = env.FRONTEND_ORIGIN!) => {
      const headers = new Headers({ Origin: requestOrigin, Cookie: cookie });
      if (data !== undefined) headers.set('Content-Type', 'application/json');
      return app.request(path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) }, env);
    };
  }
  const portal = () => `/api/client/workshops/${workshop}`;
  const workshopAppointments = () => `/api/workshops/${workshop}/appointments`;

  it.each(['NestJS', 'Worker'])('%s preserves portal reads and blocks writes after SaaS expiration', async (runtime) => {
    await pool.query(`INSERT INTO workshop_subscriptions
      (workshop_id, plan_code, status, trial_used, trial_started_at, trial_ends_at,
       current_period_started_at, current_period_ends_at)
      VALUES ($1,'professional','TRIALING',true,now()-interval '15 days',now()-interval '1 day',
        now()-interval '15 days',now()-interval '1 day')
      ON CONFLICT (workshop_id) DO UPDATE SET
        plan_code='professional', status='TRIALING', trial_used=true,
        trial_started_at=now()-interval '15 days', trial_ends_at=now()-interval '1 day',
        current_period_started_at=now()-interval '15 days',
        current_period_ends_at=now()-interval '1 day', read_only=false`,
      [workshop]);
    const call = async (method: 'GET' | 'POST' | 'PUT', path: string, data?: object, actor = client) => {
      if (runtime === 'NestJS') {
        const req = method === 'GET'
          ? request(nest.getHttpServer()).get(path)
          : method === 'POST'
            ? request(nest.getHttpServer()).post(path)
            : request(nest.getHttpServer()).put(path);
        req.set('x-synthetic-user', actor).set('x-synthetic-destination', actor === client ? 'client_portal' : 'workshop')
          .set('Origin', env.FRONTEND_ORIGIN!);
        if (data !== undefined) req.send(data);
        const result = await req;
        return { status: result.status, body: result.body };
      }
      const result = await (await browser(actor))(method, path, data);
      return { status: result.status, body: await result.json() };
    };
    expect((await call('GET', `${portal()}/contact`)).status).toBe(200);
    expect((await call('GET', `${portal()}/catalog`)).status).toBe(200);
    expect((await call('PUT', `${portal()}/measurement-drafts/shirts`, {
      revision: 0, measurements: {},
    })).status).toBe(409);
    expect((await call('POST', `${portal()}/measurement-drafts/shirts/submit`, {
      revision: 0,
    })).status).toBe(409);
    const privacy = await call('POST', `${portal()}/deletion-requests`, { requestId: randomUUID() });
    expect(privacy.status).toBe(201);
    await pool.query('DELETE FROM workshop_subscriptions WHERE workshop_id=$1', [workshop]);
    const review = `/api/workshops/${workshop}/deletion-requests/${privacy.body.id}/review`;
    expect((await call('POST', review, {}, staff)).status).toBe(403);
    expect((await call('POST', review, {}, owner)).status).toBe(201);
    expect((await call('PUT', `${portal()}/measurement-drafts/shirts`, { revision: 0, measurements: {} })).status).toBe(409);
    await pool.query(`INSERT INTO workshop_subscriptions
      (workshop_id,plan_code,status,read_only,current_period_ends_at)
      VALUES ($1,'professional','ACTIVE',false,clock_timestamp()+interval '30 days')`, [workshop]);
  });

  it.each(['NestJS', 'Worker'])('%s records scoped privacy requests without executing deletion', async (runtime) => {
    const manager = (await pool.query(`INSERT INTO app_users (google_subject,email,display_name)
      VALUES ($1,'privacy-manager@example.invalid','Synthetic Manager') RETURNING id`, [randomUUID()])).rows[0].id as string;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'manager')", [workshop, manager]);
    const call = async (userId: string | undefined, method: 'GET' | 'POST', path: string, data?: object,
      requestOrigin = env.FRONTEND_ORIGIN!) => {
      if (runtime === 'NestJS') {
        const req = method === 'POST' ? request(nest.getHttpServer()).post(path) : request(nest.getHttpServer()).get(path);
        req.set('x-synthetic-user', userId ?? '').set('Origin', requestOrigin);
        if (userId === owner || userId === manager || userId === staff) req.set('x-synthetic-destination', 'workshop');
        if (data !== undefined) req.send(data);
        const result = await req;
        return { status: result.status, body: result.body, cache: result.headers['cache-control'] };
      }
      const result = await (await browser(userId))(method, path, data, requestOrigin);
      return { status: result.status, body: await result.json(), cache: result.headers.get('cache-control') };
    };
    const clientPath = `${portal()}/deletion-requests`;
    const workshopPath = `/api/workshops/${workshop}/customers/${customer}/deletion-requests`;
    const otherPath = `/api/workshops/${workshop}/customers/${otherCustomer}/deletion-requests`;
    const key = randomUUID();
    expect((await call(undefined, 'GET', clientPath)).status).toBe(401);
    expect((await call(client, 'POST', clientPath, { requestId: key }, 'https://other.invalid')).status).toBe(403);
    expect((await call(client, 'POST', clientPath, { requestId: 'invalid' })).status).toBe(400);
    const [first, retry] = await Promise.all([
      call(client, 'POST', clientPath, { requestId: key }),
      call(client, 'POST', clientPath, { requestId: key }),
    ]);
    expect(first.status).toBe(201);
    expect(retry.status).toBe(201);
    expect(first.body).toMatchObject({ customerId: customer, status: 'REQUESTED', channel: 'portal', identityVerified: false });
    expect(retry.body.id).toBe(first.body.id);
    expect(first.cache).toContain('no-store');
    expect((await call(staff, 'GET', workshopPath)).status).toBe(403);
    expect((await call(other, 'GET', workshopPath)).status).toBe(403);
    const managerKey = randomUUID();
    const submitted = await call(manager, 'POST', workshopPath, { requestId: managerKey });
    expect(submitted.status).toBe(201);
    expect(submitted.body).toMatchObject({ customerId: customer, status: 'REQUESTED', channel: 'workshop', identityVerified: false });
    expect((await call(manager, 'POST', otherPath, { requestId: managerKey })).status).toBe(409);
    const own = await call(client, 'GET', clientPath);
    expect(own.body.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.body.id }),
      expect.objectContaining({ id: submitted.body.id }),
    ]));
    const unrelated = await call(other, 'GET', clientPath);
    expect(unrelated.body.requests.map((row: { id: string }) => row.id)).not.toContain(first.body.id);
    const workshopList = await call(owner, 'GET', workshopPath);
    expect(workshopList.status).toBe(200);
    expect(workshopList.body.requests.map((row: { id: string }) => row.id)).toContain(first.body.id);
    expect(workshopList.body.pagination.pageSize).toBe(10);
    const queuePath = `/api/workshops/${workshop}/deletion-requests`;
    expect((await call(staff, 'GET', queuePath)).status).toBe(403);
    expect((await call(other, 'GET', queuePath)).status).toBe(403);
    const queue = await call(manager, 'GET', queuePath);
    expect(queue.status).toBe(200);
    expect(queue.body.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.body.id, customerId: customer, customerName: 'Synthetic Client' }),
    ]));
    expect((await call(manager, 'GET', `/api/workshops/${foreignWorkshop}/deletion-requests`)).status).toBe(403);
    const review = `${queuePath}/${first.body.id}/review`;
    const identity = `${queuePath}/${first.body.id}/identity-attestation`;
    expect((await call(manager, 'POST', identity, { confirmed: true })).status).toBe(409);
    expect((await call(staff, 'POST', review, {})).status).toBe(403);
    expect((await call(manager, 'POST', review, {}, 'https://other.invalid')).status).toBe(403);
    expect((await call(manager, 'POST', review, {})).body).toMatchObject({ status: 'UNDER_REVIEW', identityVerified: false });
    expect((await call(owner, 'POST', identity, { confirmed: false })).status).toBe(400);
    expect((await call(owner, 'POST', identity, { confirmed: true })).body)
      .toMatchObject({ status: 'UNDER_REVIEW', identityVerified: true });
    expect((await call(owner, 'POST', identity, { confirmed: true })).status).toBe(201);
    const events = await pool.query(`SELECT action FROM privacy_events WHERE request_id=$1 ORDER BY created_at, id`, [first.body.id]);
    expect(events.rows.map((row) => row.action)).toEqual(['REQUESTED', 'REVIEW_STARTED', 'IDENTITY_ATTESTED']);
    await expect(pool.query("DELETE FROM privacy_events WHERE request_id=$1", [first.body.id])).rejects.toThrow();

    const holds = `/api/workshops/${workshop}/customers/${customer}/privacy-holds`;
    const decisionPath = `${queuePath}/${first.body.id}/decisions`;
    const blockedDecision = { operationId: randomUUID(), outcome: 'BLOCKED', reason: 'Synthetic active hold' };
    expect((await call(staff, 'POST', decisionPath, blockedDecision)).status).toBe(403);
    expect((await call(manager, 'POST', decisionPath, blockedDecision, 'https://other.invalid')).status).toBe(403);
    expect((await call(manager, 'POST', decisionPath, { ...blockedDecision, reason: 'x' })).status).toBe(400);
    expect((await call(manager, 'POST', decisionPath, blockedDecision)).status).toBe(409);
    const holdData = { requestId: randomUUID(), kind: 'LEGAL_HOLD', scope: 'CUSTOMER_PROFILE',
      recordId: null, justification: 'Synthetic review', reviewAt: '2031-02-01T04:00:00Z' };
    expect((await call(staff, 'POST', holds, holdData)).status).toBe(403);
    expect((await call(manager, 'POST', holds, { ...holdData, scope: 'ORDER' })).status).toBe(400);
    expect((await call(manager, 'POST', holds, { ...holdData, scope: 'ORDER', recordId: randomUUID() })).status).toBe(403);
    const [hold, holdRetry] = await Promise.all([
      call(manager, 'POST', holds, holdData), call(manager, 'POST', holds, holdData),
    ]);
    expect(hold.status).toBe(201);
    expect(holdRetry.body.id).toBe(hold.body.id);
    expect((await call(manager, 'POST', holds, { ...holdData, justification: 'Different' })).status).toBe(409);
    expect((await call(other, 'GET', holds)).status).toBe(403);
    expect((await call(manager, 'GET', holds)).body.holds).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: hold.body.id, scope: 'CUSTOMER_PROFILE', releasedAt: null }),
    ]));
    const referencesPath = `${queuePath}/${first.body.id}/references`;
    expect((await call(staff, 'GET', referencesPath)).status).toBe(403);
    expect((await call(other, 'GET', referencesPath)).status).toBe(403);
    expect((await call(manager, 'GET', referencesPath)).body).toMatchObject({
      customerId: customer, identityVerified: true, activeHolds: 1, linkedAccounts: 1,
      orders: 0, invoices: 0, appointments: 0,
    });
    const [blocked, blockedRetry] = await Promise.all([
      call(manager, 'POST', decisionPath, blockedDecision), call(manager, 'POST', decisionPath, blockedDecision),
    ]);
    expect(blocked.status).toBe(201);
    expect(blockedRetry.body.id).toBe(blocked.body.id);
    expect((await call(manager, 'POST', decisionPath, { ...blockedDecision, reason: 'Different decision' })).status).toBe(409);
    expect((await call(manager, 'POST', `${queuePath}/${submitted.body.id}/decisions`, blockedDecision)).status).toBe(409);
    expect((await call(owner, 'POST', review, {})).status).toBe(409);
    expect((await call(manager, 'GET', queuePath)).body.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.body.id, status: 'BLOCKED',
        latestDecision: expect.objectContaining({ outcome: 'BLOCKED', reason: blockedDecision.reason }) }),
    ]));
    await expect(pool.query('DELETE FROM privacy_review_decisions WHERE id=$1', [blocked.body.id])).rejects.toThrow();
    const release = `${holds}/${hold.body.id}/release`;
    expect((await call(staff, 'POST', release, { reason: 'Synthetic resolution' })).status).toBe(403);
    expect((await call(manager, 'POST', release, { reason: 'Synthetic resolution' })).status).toBe(201);
    expect((await call(manager, 'POST', release, { reason: 'Synthetic resolution' })).status).toBe(201);
    expect((await call(owner, 'POST', release, { reason: 'Different resolution' })).status).toBe(409);
    expect((await call(manager, 'GET', referencesPath)).body.activeHolds).toBe(0);
    expect((await call(owner, 'POST', review, {})).body).toMatchObject({ status: 'UNDER_REVIEW', identityVerified: true });
    expect((await call(manager, 'POST', decisionPath, blockedDecision)).body.id).toBe(blocked.body.id);
    const rejectedDecision = { operationId: randomUUID(), outcome: 'REJECTED', reason: 'Synthetic rejection' };
    expect((await call(owner, 'POST', decisionPath, rejectedDecision)).status).toBe(201);
    expect((await call(owner, 'POST', review, {})).status).toBe(409);
    const submittedReview = `${queuePath}/${submitted.body.id}/review`;
    expect((await call(manager, 'POST', submittedReview, {})).status).toBe(201);
    const retryDecision = { operationId: randomUUID(), outcome: 'REJECTED' as const, reason: 'Synthetic retry' };
    await pool.query(`CREATE FUNCTION test_fail_privacy_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic failure'; END; $$`);
    await pool.query(`CREATE TRIGGER test_fail_privacy_update BEFORE UPDATE OF status ON privacy_requests
      FOR EACH ROW WHEN (NEW.status = 'REJECTED') EXECUTE FUNCTION test_fail_privacy_update()`);
    try {
      await expect(new PrivacyRequestsService(new PgDatabase(pool)).decide(workshop, manager, submitted.body.id, retryDecision))
        .rejects.toThrow('synthetic failure');
      expect((await pool.query('SELECT 1 FROM privacy_review_decisions WHERE operation_id=$1', [retryDecision.operationId])).rowCount).toBe(0);
      expect((await pool.query('SELECT status FROM privacy_requests WHERE id=$1', [submitted.body.id])).rows[0].status).toBe('UNDER_REVIEW');
    } finally {
      await pool.query('DROP TRIGGER test_fail_privacy_update ON privacy_requests');
      await pool.query('DROP FUNCTION test_fail_privacy_update()');
    }
    expect((await call(manager, 'POST', `${queuePath}/${submitted.body.id}/decisions`, retryDecision)).status).toBe(201);
    const holdEvents = await pool.query('SELECT action FROM privacy_events WHERE hold_id=$1 ORDER BY created_at, id', [hold.body.id]);
    expect(holdEvents.rows.map((row) => row.action)).toEqual(['HOLD_CREATED', 'HOLD_RELEASED']);
    const fullRequest = await call(owner, 'POST', `/api/workshops/${workshop}/customers/${customer}/deletion-requests`, { requestId: randomUUID() });
    expect(fullRequest.status).toBe(201);
    const fullQueuePath = `${queuePath}/${fullRequest.body.id}`;
    expect((await call(owner, 'POST', `${fullQueuePath}/review`, {})).status).toBe(201);
    const approvalId = randomUUID();
    expect((await call(owner, 'POST', `${fullQueuePath}/approvals`, {
      operationId: approvalId, disposition: 'CONSERVATION', reason: 'Synthetic conservation approval',
    })).status).toBe(201);
    expect((await call(owner, 'POST', `${fullQueuePath}/conservation`, {
      operationId: randomUUID(), kind: 'TAX_RETENTION', scope: 'CUSTOMER_PROFILE', recordId: null,
      justification: 'Synthetic tax retention', retainUntil: '2031-02-01T04:00:00Z',
    })).status).toBe(201);
    expect((await call(owner, 'POST', `${fullQueuePath}/anonymization`, {
      operationId: randomUUID(), categories: ['CUSTOMER_PROFILE', 'MEASUREMENTS'],
      justification: 'Synthetic irreversible anonymization plan',
    })).status).toBe(409);
    const preparedRequest = await call(owner, 'POST', `/api/workshops/${workshop}/customers/${customer}/deletion-requests`, { requestId: randomUUID() });
    expect(preparedRequest.status).toBe(201);
    const preparedQueuePath = `${queuePath}/${preparedRequest.body.id}`;
    expect((await call(owner, 'POST', `${preparedQueuePath}/review`, {})).status).toBe(201);
    expect((await call(owner, 'POST', `${preparedQueuePath}/approvals`, {
      operationId: randomUUID(), disposition: 'APPROVED', reason: 'Synthetic approval without conservation',
    })).status).toBe(201);
    expect((await call(owner, 'POST', `${preparedQueuePath}/anonymization`, {
      operationId: randomUUID(), categories: ['CUSTOMER_PROFILE', 'MEASUREMENTS'],
      justification: 'Synthetic irreversible anonymization plan',
    })).status).toBe(201);
    const suppression = await call(owner, 'POST', `${fullQueuePath}/suppression-attempt`, {
      operationId: randomUUID(), reason: 'Synthetic authorization attempt',
    });
    expect(suppression.status).toBe(201);
    expect(suppression.body).toMatchObject({ outcome: 'BLOCKED' });
    await expect(pool.query('UPDATE privacy_suppression_gate SET enabled=true WHERE id=true')).rejects.toThrow();
    expect((await pool.query('SELECT 1 FROM customers WHERE id=$1', [customer])).rowCount).toBe(1);
  });

  it.each(['NestJS', 'Worker'])('%s reads only the linked workshop catalog and configured contact fields', async (runtime) => {
    const call = async (userId: string | undefined, path: string) => {
      if (runtime === 'NestJS') {
        const response = await request(nest.getHttpServer()).get(path)
          .set('x-synthetic-user', userId ?? '');
        return { status: response.status, headers: response.headers, body: response.body };
      }
      const browserRequest = await browser(userId);
      const response = await browserRequest('GET', path);
      return { status: response.status, headers: { 'cache-control': response.headers.get('cache-control') }, body: await response.json() };
    };
    for (const suffix of ['catalog', 'contact']) {
      expect((await call(undefined, `${portal()}/${suffix}`)).status).toBe(401);
      expect((await call(owner, `${portal()}/${suffix}`)).status).toBe(runtime === 'NestJS' ? 401 : 404);
      expect((await call(client, `/api/client/workshops/${foreignWorkshop}/${suffix}`)).status).toBe(404);
    }
    const contact = await call(client, `${portal()}/contact`);
    expect(contact.status).toBe(200);
    expect(contact.headers['cache-control']).toBe('no-store');
    expect(contact.body).toEqual({ id: workshop, name: 'Synthetic workshop', phone: '8095550100',
      email: 'workshop@example.invalid', address: 'Synthetic address', logoDataUrl: null });
    expect((await call(other, `/api/client/workshops/${foreignWorkshop}/contact`)).body)
      .toEqual({ id: foreignWorkshop, name: 'Foreign catalog', phone: null, email: null, address: null, logoDataUrl: null });
    const all = await call(client, `${portal()}/catalog?pageSize=10`);
    expect(all.status).toBe(200);
    expect(all.headers['cache-control']).toBe('no-store');
    expect(all.body).toMatchObject({ pagination: { page: 1, pageSize: 10, total: 3 },
      categories: ['alteration', 'laundry', 'tailoring'] });
    expect(JSON.stringify(all.body)).not.toContain('instructions');
    expect(JSON.stringify(all.body)).not.toContain('Foreign');
    const filtered = await call(client, `${portal()}/catalog?category=tailoring&search=camisa&page=999&pageSize=10`);
    expect(filtered.body).toMatchObject({ items: [{ name: 'Camisa a medida', basePriceCents: 150050 }],
      pagination: { page: 1, pageSize: 10, total: 1 } });
    const literalSearch = await call(client, `${portal()}/catalog?search=100%25_`);
    expect(literalSearch.body.items).toHaveLength(1);
    expect(literalSearch.body.items[0].name).toBe('Lavado 100%_');
    const empty = await call(client, `${portal()}/catalog?search=no-match`);
    expect(empty.body).toMatchObject({ items: [], pagination: { total: 0 } });
    for (const query of ['category=invalid', 'category=tailoring&category=alteration', 'search=a&search=b',
      'page=0', 'pageSize=5', `search=${'a'.repeat(121)}`]) {
      expect((await call(client, `${portal()}/catalog?${query}`)).status).toBe(400);
    }
  });

  it('limits portal data to linked customers and locks draft revisions', async () => {
    const anon = await browser();
    const staffBrowser = await browser(staff);
    const customerBrowser = await browser(client);
    const otherBrowser = await browser(other);
    expect((await anon('GET', '/api/client/workshops')).status).toBe(401);
    expect((await staffBrowser('GET', '/api/client/workshops')).status).toBe(403);
    expect((await staffBrowser('GET', `${portal()}/measurements`)).status).toBe(404);
    expect(await (await customerBrowser('GET', '/api/client/workshops')).json()).toMatchObject({ workshops: [{ id: workshop }], hasMore: false });
    const draft = `${portal()}/measurement-drafts/womens_trousers`;
    expect(await (await customerBrowser('GET', draft)).json()).toMatchObject({ measurements: {}, revision: 0 });
    expect((await customerBrowser('POST', `${draft}/submit`, { revision: 1, confirmed: true })).status).toBe(409);
    expect((await customerBrowser('PUT', draft, { revision: 0, measurements: { bad: 10 } })).status).toBe(400);
    expect((await customerBrowser('PUT', draft, { revision: 0, measurements }, 'https://attacker.invalid')).status).toBe(403);
    const updates = await Promise.all([customerBrowser('PUT', draft, { revision: 0, measurements }),
      customerBrowser('PUT', draft, { revision: 0, measurements })]);
    expect(updates.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
    const submitted = await Promise.all([customerBrowser('POST', `${draft}/submit`, { revision: 1, confirmed: true }),
      customerBrowser('POST', `${draft}/submit`, { revision: 1, confirmed: true })]);
    expect(submitted.map((r) => r.status)).toEqual([201, 201]);
    const [first, second] = await Promise.all(submitted.map((r) => r.json()));
    expect(first).toEqual(second);
    const receipt = `${portal()}/measurement-submissions/${first.id}`;
    expect((await otherBrowser('GET', receipt)).status).toBe(404);
    expect(await (await customerBrowser('GET', receipt)).json()).toMatchObject({ id: first.id, verified: false, measurements });
    expect((await customerBrowser('PUT', draft, { revision: 1, measurements: { ...measurements, waist: 71 } })).status).toBe(200);
    expect((await customerBrowser('POST', `${draft}/submit`, { revision: 2, confirmed: true })).status).toBe(409);
    expect(await (await customerBrowser('GET', `${portal()}/measurements`)).json())
      .toMatchObject({ versions: [], drafts: [{ garment: 'womens_trousers' }], submissions: [{ id: first.id, verified: false }] });
    const verify = `/api/workshops/${workshop}/customers/${customer}/measurement-submissions/${first.id}/verify`;
    expect((await staffBrowser('POST', verify, { garment: 'womens_trousers', measurements, confirmed: true })).status).toBe(201);
    expect(await (await customerBrowser('GET', receipt)).json()).toMatchObject({ verified: true, measurements });
    const snapshot = await (await customerBrowser('GET', `${portal()}/measurements`)).json();
    expect(snapshot.versions[0]).toMatchObject({ version: 1, measurements });
    expect((await customerBrowser('POST', `${draft}/submit`, { revision: 2, confirmed: true })).status).toBe(201);
  });

  it('preserves appointment privacy, idempotency, overlaps and Dominican date boundaries', async () => {
    const manager = await browser(owner);
    const staffBrowser = await browser(staff);
    const customerBrowser = await browser(client);
    const otherBrowser = await browser(other);
    const clientPath = `${portal()}/appointments`;
    const path = workshopAppointments();
    expect((await staffBrowser('GET', `${path}?from=2031-02-01&to=2031-02-02`)).status).toBe(404);
    expect((await staffBrowser('GET', `${clientPath}/options`)).status).toBe(404);
    const options = await (await customerBrowser('GET', `${clientPath}/options`)).json();
    expect(options.customers).toEqual([{ id: customer, name: 'Synthetic Client' }]);
    expect(options.responsibles).toContainEqual({ id: staff, name: 'Staff' });
    const input = { requestId: randomUUID(), customerId: customer, orderId: null, responsibleId: staff,
      kind: 'fitting', startsAt: '2031-02-01T04:00:00Z', endsAt: '2031-02-01T04:30:00Z' };
    expect((await staffBrowser('POST', path, input)).status).toBe(404);
    expect((await otherBrowser('POST', clientPath, input)).status).toBe(404);
    expect((await manager('POST', path, { ...input, responsibleId: client })).status).toBe(400);
    expect((await manager('POST', path, { ...input, orderId: randomUUID() })).status).toBe(400);
    expect((await customerBrowser('POST', clientPath, input, 'https://attacker.invalid')).status).toBe(403);
    const attempts = await Promise.all([customerBrowser('POST', clientPath, input), customerBrowser('POST', clientPath, input)]);
    expect(attempts.map((r) => r.status)).toEqual([201, 201]);
    const results = await Promise.all(attempts.map((r) => r.json()));
    expect(results[0]).toEqual(results[1]);
    expect((await customerBrowser('POST', clientPath, { ...input, kind: 'delivery' })).status).toBe(409);
    expect((await manager('POST', path, { ...input, requestId: randomUUID(), customerId: otherCustomer })).status).toBe(409);
    expect((await manager('POST', path, { ...input, requestId: randomUUID(), customerId: otherCustomer,
      startsAt: '2031-02-01T03:00:00Z', endsAt: '2031-02-01T03:30:00Z' })).status).toBe(201);
    const day = await (await manager('GET', `${path}?from=2031-02-01&to=2031-02-02`)).json();
    expect(day.appointments).toHaveLength(1);
    expect(day.appointments[0]).toMatchObject({ id: results[0].id, synced: false, syncStatus: 'not_connected' });
    const own = await (await customerBrowser('GET', `${clientPath}?from=2031-01-31&to=2031-02-02&page=2&pageSize=10`)).json();
    expect(own).toMatchObject({ appointments: [{ id: results[0].id }], pagination: { page: 1, pageSize: 10, total: 1 } });
    const target = `${clientPath}/${results[0].id}`;
    expect((await otherBrowser('POST', `${target}/cancel`, { expectedVersion: 1 })).status).toBe(404);
    const change = { expectedVersion: 1, responsibleId: staff, startsAt: '2031-02-01T05:00:00Z', endsAt: '2031-02-01T05:30:00Z' };
    const changes = await Promise.all([customerBrowser('PUT', target, change), customerBrowser('POST', `${target}/cancel`, { expectedVersion: 1 })]);
    const statuses = changes.map((r) => r.status).sort((a, b) => a - b);
    expect([200, 201]).toContain(statuses[0]);
    expect(statuses[1]).toBe(409);
  });

  it('blocks calendar moves, protects cross-workshop overlaps, and rechecks revoked links', async () => {
    const manager = await browser(owner);
    const customerBrowser = await browser(client);
    const path = workshopAppointments();
    const clientPath = `${portal()}/appointments`;
    const input = { requestId: randomUUID(), customerId: customer, orderId: null, responsibleId: staff,
      kind: 'measurements', startsAt: '2031-02-04T14:00:00Z', endsAt: '2031-02-04T15:00:00Z' };
    const created = await customerBrowser('POST', clientPath, input);
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const second = { ...input, requestId: randomUUID(), startsAt: '2031-02-04T16:00:00Z', endsAt: '2031-02-04T17:00:00Z' };
    const secondResponse = await manager('POST', path, second);
    expect(secondResponse.status).toBe(201);
    const secondId = (await secondResponse.json()).id;
    expect((await manager('PUT', `${path}/${secondId}`, { expectedVersion: 1, responsibleId: staff,
      startsAt: '2031-02-04T14:30:00Z', endsAt: '2031-02-04T15:30:00Z' })).status).toBe(409);
    const foreign = (await pool.query("INSERT INTO workshops (name) VALUES ('Foreign workshop') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'staff')", [foreign, owner, staff]);
    const foreignCustomer = (await pool.query("INSERT INTO customers (workshop_id,name,phone,kind) VALUES ($1,'Foreign','8095550100','person') RETURNING id", [foreign])).rows[0].id;
    expect((await manager('POST', `/api/workshops/${foreign}/appointments`, { ...input, requestId: randomUUID(), customerId: foreignCustomer })).status).toBe(409);
    await pool.query(`INSERT INTO workshop_calendar_connections
      (workshop_id,google_subject,google_email,encrypted_refresh_token,connected_by,selected_calendar_id,pending_calendar_id)
      VALUES ($1,'synthetic','test@example.invalid',decode('00','hex'),$2,'old','new')`, [workshop, owner]);
    expect((await manager('POST', `${path}/${secondId}/cancel`, { expectedVersion: 1 })).status).toBe(409);
    // Idempotent creates replay before checking calendar movement.
    expect((await customerBrowser('POST', clientPath, input)).status).toBe(201);
    const status = async () => {
      const listing = await (await manager('GET', `${path}?from=2031-02-04&to=2031-02-05`)).json();
      return listing.appointments.find((item: { id: string }) => item.id === secondId).syncStatus;
    };
    expect(await status()).toBe('moving');
    await pool.query('UPDATE workshop_calendar_connections SET pending_calendar_id = NULL WHERE workshop_id=$1', [workshop]);
    expect(await status()).toBe('pending');
    await pool.query("UPDATE appointments SET calendar_retry_version=version, calendar_sync_failure='unavailable' WHERE id=$1", [secondId]);
    expect(await status()).toBe('retrying');
    await pool.query("UPDATE appointments SET calendar_sync_failure='reconciliation' WHERE id=$1", [secondId]);
    expect(await status()).toBe('needs_attention');
    await pool.query('UPDATE appointments SET synced_version=version WHERE id=$1', [secondId]);
    expect(await status()).toBe('synced');
    await pool.query('DELETE FROM workshop_calendar_connections WHERE workshop_id=$1', [workshop]);
    await pool.query('DELETE FROM customer_account_links WHERE workshop_id=$1 AND user_id=$2', [workshop, client]);
    expect((await customerBrowser('GET', `${portal()}/measurements`)).status).toBe(401);
    for (const suffix of ['catalog', 'contact']) {
      expect((await customerBrowser('GET', `${portal()}/${suffix}`)).status).toBe(401);
      expect((await request(nest.getHttpServer()).get(`${portal()}/${suffix}`).set('x-synthetic-user', client)).status).toBe(401);
    }
    expect((await customerBrowser('POST', `${clientPath}/${id}/cancel`, { expectedVersion: 1 })).status).toBe(401);
  });

  it('allows linked clients without membership only into their portal', async () => {
    const pausedUser = (await pool.query<{ id: string }>(`INSERT INTO app_users (google_subject,email,display_name)
      VALUES ('paused-client','paused@example.invalid','Paused client') RETURNING id`)).rows[0].id;
    const pausedCustomer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,kind)
      VALUES ($1,'Paused synthetic customer','8095550100','person') RETURNING id`, [workshop])).rows[0].id;
    await pool.query('INSERT INTO customer_account_links (workshop_id,customer_id,user_id) VALUES ($1,$2,$3)',
      [workshop, pausedCustomer, pausedUser]);
    const pausedBrowser = await browser(pausedUser);
    for (const path of ['/api/client/workshops', `${portal()}/catalog`, `${portal()}/contact`, `${portal()}/measurements`]) {
      expect((await pausedBrowser('GET', path)).status).toBe(200);
      expect((await request(nest.getHttpServer()).get(path).set('x-synthetic-user', pausedUser)).status).toBe(200);
    }
    expect((await pausedBrowser('GET', `/api/workshops/${workshop}/catalog`)).status).toBe(401);
    expect((await pausedBrowser('GET', `/api/client/workshops/${foreignWorkshop}/catalog`)).status).toBe(404);
  });

  it('revokes one workshop link without affecting another', async () => {
    const customerBrowser = await browser(other);
    await pool.query('DELETE FROM customer_account_links WHERE workshop_id=$1 AND user_id=$2', [workshop, other]);
    expect((await customerBrowser('GET', `${portal()}/catalog`)).status).toBe(404);
    expect((await customerBrowser('GET', `/api/client/workshops/${foreignWorkshop}/catalog`)).status).toBe(200);
    expect(await (await customerBrowser('GET', '/api/client/workshops')).json())
      .toEqual({ workshops: [{ id: foreignWorkshop, name: 'Foreign catalog' }], hasMore: false });
    expect((await customerBrowser('GET', `${workshopAppointments()}?from=2031-02-01&to=2031-02-02`)).status).toBe(401);
  });

  it('blocks every suspended workshop portal surface while preserving drafts and other links', async () => {
    const user = (await pool.query(`INSERT INTO app_users (google_subject,email,display_name)
      VALUES ('suspension-portal','suspension-portal@example.invalid','Suspended client') RETURNING id`)).rows[0].id;
    const records = await pool.query(`INSERT INTO customers (workshop_id,name,phone,kind)
      VALUES ($1,'Suspended client','8095550100','person'),($2,'Other link','8095550100','person') RETURNING id`,
      [workshop, foreignWorkshop]);
    const [suspendedCustomer, foreignCustomer] = records.rows.map((row) => row.id as string);
    await pool.query(`INSERT INTO customer_account_links (workshop_id,customer_id,user_id)
      VALUES ($1,$2,$3),($4,$5,$3)`, [workshop, suspendedCustomer, user, foreignWorkshop, foreignCustomer]);
    await pool.query(`INSERT INTO client_measurement_drafts (customer_id,garment,measurements)
      VALUES ($1,'womens_trousers','{"waist":70}'::jsonb)`, [suspendedCustomer]);
    const customerBrowser = await browser(user);
    await pool.query(`UPDATE customer_account_links SET suspended_at=now(), suspended_by=$2, suspension_reason='manual'
      WHERE customer_id=$1`, [suspendedCustomer, owner]);
    for (const suffix of ['catalog', 'contact', 'measurements', 'measurement-drafts/womens_trousers']) {
      expect((await customerBrowser('GET', `${portal()}/${suffix}`)).status).toBe(404);
      expect((await request(nest.getHttpServer()).get(`${portal()}/${suffix}`).set('x-synthetic-user', user)).status).toBe(404);
    }
    expect((await customerBrowser('GET', `${portal()}/appointments?from=2031-02-01&to=2031-02-02`)).status).toBe(404);
    expect((await customerBrowser('PUT', `${portal()}/measurement-drafts/womens_trousers`,
      { revision: 1, measurements: { waist: 71 } })).status).toBe(404);
    expect((await customerBrowser('GET', `/api/client/workshops/${foreignWorkshop}/catalog`)).status).toBe(200);
    const draft = await pool.query('SELECT measurements FROM client_measurement_drafts WHERE customer_id=$1', [suspendedCustomer]);
    expect(draft.rows[0].measurements).toEqual({ waist: 70 });
  });

  it('preserves administrative access when a customer link is removed', async () => {
    const ownerCustomer = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,kind)
      VALUES ($1,'Owner as customer','8095550100','person') RETURNING id`, [workshop])).rows[0].id;
    await pool.query('INSERT INTO customer_account_links (workshop_id,customer_id,user_id) VALUES ($1,$2,$3)',
      [workshop, ownerCustomer, owner]);
    const ownerBrowser = await browser(owner);
    expect((await ownerBrowser('GET', `${portal()}/catalog`)).status).toBe(200);
    await pool.query('DELETE FROM customer_account_links WHERE workshop_id=$1 AND user_id=$2', [workshop, owner]);
    expect((await ownerBrowser('GET', `${portal()}/catalog`)).status).toBe(404);
    expect((await ownerBrowser('GET', `/api/workshops/${workshop}/catalog`)).status).toBe(200);
  });

  it('does not grant access just because a customer record has the same email', async () => {
    const user = (await pool.query<{ id: string }>(`INSERT INTO app_users (google_subject,email,display_name)
      VALUES ('uninvited-client','uninvited@example.invalid','Uninvited client') RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'Uninvited customer','8095550100','uninvited@example.invalid','person')`, [workshop]);
    const uninvited = await browser(user);
    for (const path of ['/api/client/workshops', `${portal()}/measurements`, `${portal()}/catalog`]) {
      expect((await uninvited('GET', path)).status).toBe(401);
      expect((await request(nest.getHttpServer()).get(path).set('x-synthetic-user', user)).status).toBe(401);
    }
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE user_id=$1', [user])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM workshop_memberships WHERE user_id=$1', [user])).rowCount).toBe(0);
  });
});

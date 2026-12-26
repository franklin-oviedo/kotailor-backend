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
import { CONFIGURATION } from '../../src/config.js';
import { Database } from '../../src/database/database.js';
import { IdentityRepository } from '../../src/auth/identity.repository.js';
import { OrdersController } from '../../src/orders/orders.controller.js';
import { InvoicesController } from '../../src/invoices/invoices.controller.js';
import { InvoicesService } from '../../src/invoices/invoices.service.js';
import { PaymentsService } from '../../src/payments/payments.service.js';
import { SubscriptionEngineController } from '../../src/subscriptions/subscription-engine.controller.js';
import type { WorkerBindings } from '../index.js';
import { createTestApp as createApp } from '../testing/app.js';
import { newSessionId, signSessionId } from '../auth/cookie.js';
import { SESSION_DURATION_MS } from '../auth/types.js';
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

databaseSuite('Worker orders and executive reports with isolated PostgreSQL', () => {
  let container: string;
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let nest: NestExpressApplication;
  let workshop: string;
  let foreignWorkshop: string;
  let owner: string;
  let staff: string;
  let outsider: string;
  let customer: string;
  let catalog: string;
  let version: string;
  let order: string;
  let requestId: string;
  let legacyWorkshops: string[];
  const measurements = { waist: 70, hip: 90, totalLength: 100, kneeWidth: 40, hemWidth: 30, rise: 25 };

  beforeAll(async () => {
    const existingDatabase = process.env.KOTAILOR_TEST_DATABASE;
    if (existingDatabase) {
      if (!/^kotailor_invitation_test_[a-f0-9]{32}$/.test(existingDatabase)) throw new Error('An isolated test database is required');
      pool = new pg.Pool({ database: existingDatabase, max: 12 });
    } else {
      container = execFileSync('docker', ['run', '--pull=never', '--rm', '-d', '--name',
        `kotailor-orders-test-${randomBytes(8).toString('hex')}`, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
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
      if (existing.rowCount) throw new Error('The orders test database must be empty');
    }
    for (const file of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '004_measurement_garments.sql',
      '005_garment_catalog.sql', '006_catalog_revision.sql', '007_orders.sql', '008_order_idempotency.sql',
      '009_administrator_invitations.sql', '010_customer_invitations.sql',
      '013_order_status_history.sql', '014_order_responsible.sql', '024_order_payments.sql', '025_administrative_invoices.sql',
      '026_invoice_payment_links.sql', '027_invoice_issued_total_constraint.sql', '028_payment_reference.sql',
      '029_invoice_reissue_after_void.sql', '030_optional_invoice_tax.sql', '034_catalog_laundry.sql', '035_order_quantity.sql',
      '038_expenses_inventory.sql', '039_workshop_administrator_limits.sql',
      '041_customer_invitation_revocation.sql', '042_customer_portal_suspension.sql',
      '045_workshop_employees.sql', '046_order_production_costs.sql', '047_invitation_delivery_and_revocation.sql',
      '048_workshop_audit_events.sql', '049_audit_tax_settings.sql',
      '050_subscription_plan_catalog.sql', '055_saas_subscription_engine.sql']) {
      if (file === '055_saas_subscription_engine.sql') {
        const legacy = await pool.query<{ id: string }>(`INSERT INTO workshops
          (name, subscription_plan, enterprise_administrator_limit) VALUES
          ('Legacy starter','starter',NULL),('Legacy professional','professional',NULL),
          ('Legacy business','business',NULL),('Legacy enterprise','enterprise',23) RETURNING id`);
        legacyWorkshops = legacy.rows.map((row) => row.id);
      }
      await pool.query(await readFile(`migrations/${file}`, 'utf8'));
    }
    const users = await pool.query(`INSERT INTO app_users (google_subject,email,display_name) VALUES
      ('owner','owner@example.invalid','Owner'),('staff','staff@example.invalid','Staff'),
      ('outside','outside@example.invalid','Outsider') RETURNING id`);
    [owner, staff, outsider] = users.rows.map((row) => row.id as string);
    workshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Synthetic workshop') RETURNING id")).rows[0].id;
    foreignWorkshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Foreign workshop') RETURNING id")).rows[0].id;
    await pool.query("UPDATE workshops SET subscription_plan='starter' WHERE id IN ($1,$2)", [workshop, foreignWorkshop]);
    await pool.query(`UPDATE workshop_subscriptions SET plan_code='starter', status='ACTIVE',
      current_period_ends_at=NULL WHERE workshop_id IN ($1,$2)`, [workshop, foreignWorkshop]);
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'staff'),($4,$5,'owner')",
      [workshop, owner, staff, foreignWorkshop, outsider]);
    customer = (await pool.query("INSERT INTO customers (workshop_id,name,phone,kind) VALUES ($1,'Synthetic % Customer','8095550100','person') RETURNING id", [workshop])).rows[0].id;
    catalog = (await pool.query(`INSERT INTO garment_catalog (workshop_id,name,category,base_price_cents,tax_treatment,measurement_garments,instructions)
      VALUES ($1,'Synthetic garment','tailoring',10000,'taxable',ARRAY['womens_trousers'::measurement_garment],'Synthetic instructions') RETURNING id`, [workshop])).rows[0].id;
    version = (await pool.query(`INSERT INTO customer_measurement_versions (workshop_id,customer_id,garment,version,measurements,verified_by)
      VALUES ($1,$2,'womens_trousers',1,$3::jsonb,$4) RETURNING id`, [workshop, customer, JSON.stringify(measurements), owner])).rows[0].id;
    app = createApp(undefined, undefined, () => new PgDatabase(pool), () => new PgDatabase(pool), () => new PgDatabase(pool),
      () => new PgDatabase(pool), () => new PgDatabase(pool));
    const module = await Test.createTestingModule({
      controllers: [OrdersController, InvoicesController, SubscriptionEngineController],
      providers: [{ provide: Database, useValue: { pool } },
        { provide: CONFIGURATION, useValue: { frontendOrigin: env.FRONTEND_ORIGIN } },
        IdentityRepository, InvoicesService, PaymentsService],
    }).compile();
    nest = module.createNestApplication<NestExpressApplication>();
    nest.setGlobalPrefix('api');
    nest.use(session({ secret: 'synthetic-only-session-secret-over-32-characters', resave: false, saveUninitialized: false }));
    nest.use((req: Request, _res: Response, next: NextFunction) => {
      req.session.userId = req.get('x-synthetic-user');
      req.session.authenticatedUntil = Date.now() + SESSION_DURATION_MS;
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
  const root = () => `/api/workshops/${workshop}`;
  const orderInput = () => ({ requestId, customerId: customer, catalogId: catalog, catalogRevision: 1, quantity: 2,
    subtotalCents: 20000, expectedTaxBasisPoints: 1800, measurementIds: [version], deliveryLocal: '2031-02-01T09:30', responsibleId: staff });

  it('preserves legacy plans and blocks changes pending review', async () => {
    const result = await pool.query(`SELECT w.subscription_plan, w.enterprise_administrator_limit,
      s.plan_code, s.status, s.read_only, workshop_subscription_can_write(w.id) AS writable
      FROM workshops w JOIN workshop_subscriptions s ON s.workshop_id=w.id
      WHERE w.id=ANY($1::uuid[]) ORDER BY w.name`, [legacyWorkshops]);
    expect(result.rows).toEqual([
      { subscription_plan: 'business', enterprise_administrator_limit: null, plan_code: 'business',
        status: 'PENDING_PAYMENT', read_only: true, writable: false },
      { subscription_plan: 'enterprise', enterprise_administrator_limit: 23, plan_code: 'enterprise',
        status: 'PENDING_PAYMENT', read_only: true, writable: false },
      { subscription_plan: 'professional', enterprise_administrator_limit: null, plan_code: 'professional',
        status: 'PENDING_PAYMENT', read_only: true, writable: false },
      { subscription_plan: 'starter', enterprise_administrator_limit: null, plan_code: 'starter',
        status: 'PENDING_PAYMENT', read_only: true, writable: false },
    ]);
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')", [legacyWorkshops[0], owner]);
    const ownerBrowser = await browser(owner);
    const path = `/api/workshops/${legacyWorkshops[0]}/subscription/trial`;
    expect((await ownerBrowser('POST', path, { operationId: randomUUID() })).status).toBe(409);
    await request(nest.getHttpServer()).post(path).set('x-synthetic-user', owner)
      .set('Origin', env.FRONTEND_ORIGIN!).send({ operationId: randomUUID() }).expect(409);
  });

  it('starts one fourteen-day trial on provisioning and rejects paid activation in both runtimes', async () => {
    const created = (await pool.query("INSERT INTO workshops (name) VALUES ('New synthetic workshop') RETURNING id")).rows[0].id as string;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')", [created, owner]);
    const state = await pool.query(`SELECT w.subscription_plan, s.plan_code, s.status, s.trial_used,
      s.trial_ends_at - s.trial_started_at AS duration, workshop_subscription_can_write(w.id) AS writable
      FROM workshops w JOIN workshop_subscriptions s ON s.workshop_id=w.id WHERE w.id=$1`, [created]);
    expect(state.rows[0]).toMatchObject({ subscription_plan: 'professional', plan_code: 'professional',
      status: 'TRIALING', trial_used: true, writable: true });
    expect(state.rows[0].duration.days).toBe(14);
    expect((await pool.query("SELECT action FROM workshop_subscription_events WHERE workshop_id=$1", [created])).rows)
      .toEqual([{ action: 'TRIAL_STARTED' }]);
    const ownerBrowser = await browser(owner);
    const staffBrowser = await browser(staff);
    const base = `/api/workshops/${created}/subscription`;
    const activation = { operationId: randomUUID(), planCode: 'business', periodEndsAt: '2031-01-01T00:00:00Z' };
    for (const [action, input] of [['activate', activation], ['reactivate', { operationId: randomUUID() }]] as const) {
      expect((await ownerBrowser('POST', `${base}/${action}`, input)).status).toBe(409);
      expect((await staffBrowser('POST', `${base}/${action}`, input)).status).toBe(403);
      await request(nest.getHttpServer()).post(`${base}/${action}`).set('x-synthetic-user', owner)
        .set('Origin', env.FRONTEND_ORIGIN!).send(input).expect(409);
    }
    expect((await pool.query('SELECT plan_code,status,read_only FROM workshop_subscriptions WHERE workshop_id=$1', [created])).rows[0])
      .toEqual({ plan_code: 'professional', status: 'TRIALING', read_only: false });
    expect((await pool.query('SELECT count(*)::int AS count FROM workshop_subscription_events WHERE workshop_id=$1', [created])).rows[0].count).toBe(1);
  });

  it('keeps reads available and denies writes when the subscription is missing', async () => {
    const created = (await pool.query("INSERT INTO workshops (name) VALUES ('Missing subscription') RETURNING id")).rows[0].id as string;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')", [created, owner]);
    const ownerBrowser = await browser(owner);
    const root = `/api/workshops/${created}`;
    await pool.query("UPDATE workshop_subscriptions SET status='PAST_DUE',read_only=false WHERE workshop_id=$1", [created]);
    expect((await ownerBrowser('PUT', `${root}/order-settings`, { itbisBasisPoints: 1800 })).status).toBe(409);
    await request(nest.getHttpServer()).put(`${root}/order-settings`).set('x-synthetic-user', owner)
      .set('Origin', env.FRONTEND_ORIGIN!).send({ itbisBasisPoints: 1800 }).expect(409);
    await pool.query('DELETE FROM workshop_subscriptions WHERE workshop_id=$1', [created]);
    expect((await ownerBrowser('GET', `${root}/order-settings`)).status).toBe(200);
    expect((await ownerBrowser('PUT', `${root}/order-settings`, { itbisBasisPoints: 1800 })).status).toBe(409);
    await request(nest.getHttpServer()).put(`${root}/order-settings`).set('x-synthetic-user', owner)
      .set('Origin', env.FRONTEND_ORIGIN!).send({ itbisBasisPoints: 1800 }).expect(409);
  });

  it('enforces access, origin and owner-only tax changes', async () => {
    const anon = await browser();
    const ownerBrowser = await browser(owner);
    const staffBrowser = await browser(staff);
    const outsiderBrowser = await browser(outsider);
    expect((await anon('GET', `${root()}/orders`)).status).toBe(401);
    expect((await outsiderBrowser('GET', `${root()}/orders`)).status).toBe(403);
    expect((await staffBrowser('PUT', `${root()}/order-settings`, { itbisBasisPoints: 1800 })).status).toBe(403);
    expect((await ownerBrowser('PUT', `${root()}/order-settings`, { itbisBasisPoints: 1800 }, 'https://attacker.invalid')).status).toBe(403);
    expect(await (await ownerBrowser('PUT', `${root()}/order-settings`, { itbisBasisPoints: 1800 })).json()).toEqual({ itbisBasisPoints: 1800 });
    expect(await (await ownerBrowser('PUT', `${root()}/order-settings`, { itbisBasisPoints: 1800 })).json()).toEqual({ itbisBasisPoints: 1800 });
    expect((await pool.query(`SELECT actor_id, previous_integer, next_integer FROM workshop_audit_events
      WHERE workshop_id=$1 AND action='workshop.order_tax_settings_updated'`, [workshop])).rows)
      .toEqual([{ actor_id: owner, previous_integer: null, next_integer: 1800 }]);
    expect((await staffBrowser('PUT', `${root()}/invoice-tax-settings`, { allowInvoicesWithoutTax: true })).status).toBe(403);
    expect((await ownerBrowser('PUT', `${root()}/invoice-tax-settings`, { allowInvoicesWithoutTax: true })).status).toBe(200);
    expect((await ownerBrowser('PUT', `${root()}/invoice-tax-settings`, { allowInvoicesWithoutTax: true })).status).toBe(200);
    expect((await pool.query(`SELECT actor_id, previous_boolean, next_boolean FROM workshop_audit_events
      WHERE workshop_id=$1 AND action='workshop.invoice_tax_settings_updated'`, [workshop])).rows)
      .toEqual([{ actor_id: owner, previous_boolean: false, next_boolean: true }]);
    expect(await (await staffBrowser('GET', `${root()}/order-settings`)).json())
      .toMatchObject({ itbisBasisPoints: 1800, role: 'staff', members: expect.any(Array) });
  });

  it('audits tax setting changes through Nest without recording rejected requests', async () => {
    const ownWorkshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Audit settings') RETURNING id")).rows[0].id as string;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')", [ownWorkshop, owner]);
    const rate = `/api/workshops/${ownWorkshop}/order-settings`;
    const invoice = `/api/workshops/${ownWorkshop}/invoice-tax-settings`;
    await request(nest.getHttpServer()).put(rate).set('x-synthetic-user', staff)
      .set('Origin', env.FRONTEND_ORIGIN!).send({ itbisBasisPoints: 1800 }).expect(403);
    await request(nest.getHttpServer()).put(rate).set('x-synthetic-user', owner)
      .set('Origin', env.FRONTEND_ORIGIN!).send({ itbisBasisPoints: 1800 }).expect(200);
    await request(nest.getHttpServer()).put(invoice).set('x-synthetic-user', owner)
      .set('Origin', env.FRONTEND_ORIGIN!).send({ allowInvoicesWithoutTax: true }).expect(200);
    const events = await pool.query(`SELECT action, actor_id, previous_integer, next_integer, previous_boolean, next_boolean
      FROM workshop_audit_events WHERE workshop_id=$1 ORDER BY action`, [ownWorkshop]);
    expect(events.rows).toEqual([
      { action: 'workshop.invoice_tax_settings_updated', actor_id: owner, previous_integer: null, next_integer: null,
        previous_boolean: false, next_boolean: true },
      { action: 'workshop.order_tax_settings_updated', actor_id: owner, previous_integer: null, next_integer: 1800,
        previous_boolean: null, next_boolean: null },
    ]);
  });

  it('does not save tax settings if recording the audit event fails', async () => {
    const ownWorkshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Audit rollback') RETURNING id")).rows[0].id as string;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')", [ownWorkshop, owner]);
    await pool.query(`CREATE FUNCTION synthetic_reject_tax_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic audit failure'; END; $$`);
    await pool.query(`CREATE TRIGGER synthetic_reject_tax_audit BEFORE INSERT ON workshop_audit_events
      FOR EACH ROW EXECUTE FUNCTION synthetic_reject_tax_audit()`);
    try {
      const ownerBrowser = await browser(owner);
      expect((await ownerBrowser('PUT', `/api/workshops/${ownWorkshop}/order-settings`, { itbisBasisPoints: 1800 })).status).toBe(500);
      await request(nest.getHttpServer()).put(`/api/workshops/${ownWorkshop}/invoice-tax-settings`)
        .set('x-synthetic-user', owner).set('Origin', env.FRONTEND_ORIGIN!)
        .send({ allowInvoicesWithoutTax: true }).expect(500);
      expect((await pool.query(`SELECT itbis_basis_points, allow_invoices_without_tax FROM workshops WHERE id=$1`,
        [ownWorkshop])).rows).toEqual([{ itbis_basis_points: null, allow_invoices_without_tax: false }]);
      expect((await pool.query('SELECT 1 FROM workshop_audit_events WHERE workshop_id=$1', [ownWorkshop])).rowCount).toBe(0);
    } finally {
      await pool.query('DROP TRIGGER synthetic_reject_tax_audit ON workshop_audit_events');
      await pool.query('DROP FUNCTION synthetic_reject_tax_audit()');
    }
  });

  it('creates a single idempotent order with immutable measurements, quantity and cent amounts', async () => {
    const ownerBrowser = await browser(owner);
    requestId = randomUUID();
    const input = orderInput();
    expect((await ownerBrowser('POST', `${root()}/orders`, { ...input, subtotalCents: 20001 })).status).toBe(400);
    expect((await ownerBrowser('POST', `${root()}/orders`, { ...input, catalogRevision: 2 })).status).toBe(409);
    expect((await ownerBrowser('POST', `${root()}/orders`, { ...input, expectedTaxBasisPoints: null })).status).toBe(409);
    const attempts = await Promise.all([ownerBrowser('POST', `${root()}/orders`, input), ownerBrowser('POST', `${root()}/orders`, input)]);
    expect(attempts.map((r) => r.status)).toEqual([201, 201]);
    const results = await Promise.all(attempts.map((r) => r.json()));
    expect(results[0]).toEqual(results[1]);
    order = results[0].id;
    expect(results[0].number).toBe(1);
    expect((await ownerBrowser('POST', `${root()}/orders`, { ...input, subtotalCents: 30000 })).status).toBe(409);
    await pool.query("UPDATE garment_catalog SET name='Changed after sale' WHERE id=$1", [catalog]);
    const detail = await (await ownerBrowser('GET', `${root()}/orders/${order}`)).json();
    expect(detail).toMatchObject({ id: order, quantity: 2, catalogName: 'Synthetic garment', subtotalCents: 20000,
      taxBasisPoints: 1800, taxCents: 3600, deliveryLocal: '2031-02-01T09:30',
      measurementSnapshots: [{ id: version, version: 1, measurements }], history: [] });
    const list = await (await ownerBrowser('GET', `${root()}/orders?search=%25&filter=production&pageSize=10`)).json();
    expect(list).toMatchObject({ orders: [{ id: order, quantity: 2, taxCents: 3600 }],
      pagination: { page: 1, pageSize: 10, total: 1 }, counts: { all: 1, production: 1, ready: 0, delivered: 0 } });
    expect(await (await ownerBrowser('GET', `${root()}/order-dashboard`)).json()).toMatchObject({ activeOrders: 1, priorities: [{ number: 1 }] });
    expect(await (await ownerBrowser('GET', `${root()}/production`)).json())
      .toMatchObject({ stages: [{ status: 'received', total: 1, orders: [{ id: order }], pagination: { pageSize: 20 } }] });
  });

  it('serializes adjacent status changes and keeps audit history', async () => {
    const ownerBrowser = await browser(owner);
    const staffBrowser = await browser(staff);
    const url = `${root()}/orders/${order}/status`;
    expect((await staffBrowser('PUT', url, { expectedStatus: 'received', status: 'cutting' })).status).toBe(403);
    expect((await ownerBrowser('PUT', url, { expectedStatus: 'received', status: 'ready' })).status).toBe(400);
    const attempts = await Promise.all([ownerBrowser('PUT', url, { expectedStatus: 'received', status: 'cutting' }),
      ownerBrowser('PUT', url, { expectedStatus: 'received', status: 'cutting' })]);
    expect(attempts.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
    const detail = await (await ownerBrowser('GET', `${root()}/orders/${order}`)).json();
    expect(detail).toMatchObject({ status: 'cutting', history: [{ previousStatus: 'received', newStatus: 'cutting', changedBy: 'Owner' }],
      historyPagination: { page: 1, pageSize: 100, total: 1 } });
  });

  it('preserves unspecified tax and omitted quantity without inferring tax treatment', async () => {
    const ownerBrowser = await browser(owner);
    const staffBrowser = await browser(staff);
    expect((await ownerBrowser('PUT', `${root()}/order-settings`, { itbisBasisPoints: null })).status).toBe(200);
    const input = { ...orderInput(), requestId: randomUUID(), quantity: undefined, expectedTaxBasisPoints: null };
    const created = await staffBrowser('POST', `${root()}/orders`, input);
    expect(created.status).toBe(201);
    const result = await created.json();
    const detail = await (await staffBrowser('GET', `${root()}/orders/${result.id}`)).json();
    expect(detail).toMatchObject({ quantity: 1, taxBasisPoints: null, taxCents: null, taxTreatment: 'taxable' });
    expect((await staffBrowser('POST', `${root()}/orders`, { ...input, quantity: 1 })).status).toBe(409);
  });

  it('aggregates invoices, collections and filters in Santo Domingo business dates', async () => {
    const ownerBrowser = await browser(owner);
    const staffBrowser = await browser(staff);
    const outsiderBrowser = await browser(outsider);
    await pool.query("UPDATE workshop_orders SET created_at='2031-02-01T04:30:00Z' WHERE id=$1", [order]);
    await pool.query("UPDATE customers SET created_at='2031-02-01T04:00:00Z' WHERE id=$1", [customer]);
    const invoice = (await pool.query(`INSERT INTO administrative_invoices
      (workshop_id,number,order_id,customer_id,status,issue_date,workshop_snapshot,customer_snapshot,
       subtotal_cents,tax_cents,total_cents,created_by,updated_by,issued_at,request_id,request_hash,has_tax,tax_basis_points)
      VALUES ($1,1,$2,$3,'issued','2031-02-01','{}','{}',5000,0,5000,$4,$4,now(),$5,'synthetic',false,0) RETURNING id`,
    [workshop, order, customer, owner, randomUUID()])).rows[0].id;
    const payment = (await pool.query(`INSERT INTO order_payments (workshop_id,order_id,invoice_id,kind,method,amount_cents,created_by,created_at,request_id,request_hash)
      VALUES ($1,$2,$3,'payment','cash',1000,$4,'2031-02-01T04:31:00Z',$5,'synthetic') RETURNING id`,
    [workshop, order, invoice, owner, randomUUID()])).rows[0].id;
    await pool.query(`INSERT INTO order_payments (workshop_id,order_id,invoice_id,kind,method,amount_cents,original_payment_id,reason,created_by,created_at,request_id,request_hash)
      VALUES ($1,$2,$3,'refund','cash',250,$4,'Synthetic refund',$5,'2031-02-01T04:32:00Z',$6,'synthetic')`,
    [workshop, order, invoice, payment, owner, randomUUID()]);
    await pool.query(`INSERT INTO order_production_costs
      (workshop_id,order_id,kind,description,amount_cents,created_by,created_at,request_id,request_hash)
      VALUES ($1,$2,'labor','Costura',1200,$3,'2031-02-02T10:00:00Z',$4,$5)`,
    [workshop, order, owner, randomUUID(), 'a'.repeat(64)]);
    const category = (await pool.query(
      "INSERT INTO expense_categories (workshop_id,name,created_by) VALUES ($1,'Gastos sintéticos',$2) RETURNING id",
      [workshop, owner],
    )).rows[0].id;
    await pool.query(`INSERT INTO operating_expenses
      (workshop_id,category_id,category_name,occurred_on,amount_cents,description,created_by,request_id,request_hash)
      VALUES ($1,$2,'Gastos sintéticos','2031-02-01',500,'Servicio',$3,$4,$5)`,
    [workshop, category, owner, randomUUID(), 'b'.repeat(64)]);
    const url = `${root()}/reports/executive?from=2031-02-01&to=2031-02-01`;
    expect((await staffBrowser('GET', url)).status).toBe(404);
    expect((await outsiderBrowser('GET', url)).status).toBe(404);
    expect((await ownerBrowser('GET', `${url}&unexpected=1`)).status).toBe(400);
    expect((await ownerBrowser('GET', `${url}&customerId=${randomUUID()}`)).status).toBe(404);
    const report = await (await ownerBrowser('GET', url)).json();
    expect(report.summary).toMatchObject({ salesCents: 23600, collectedCents: 750, outstandingCents: 4250,
      invoicedCents: 5000, invoiceOutstandingCents: 4250, invoicesIssued: 1, invoicesPartial: 1,
      invoicesWithoutTax: 1, activeOrders: 1, totalCustomers: 1, newCustomers: 1, annualIncomeCents: 750 });
    expect(report.monthly).toEqual([{ month: '2031-02', salesCents: 23600, invoicedCents: 5000, collectedCents: 750, newCustomers: 1 }]);
    expect(report.ordersByStatus).toEqual([{ status: 'cutting', count: 1 }]);
    expect(report.topCustomers[0]).toMatchObject({ customerId: customer, salesCents: 23600 });
    expect(report.topProducts[0]).toMatchObject({ name: 'Synthetic garment', salesCents: 23600 });
    expect(report.inventoryCritical).toBeNull();
    expect(report.production).toMatchObject({ netSalesCents: 20000, directCostsCents: 1200,
      laborCostsCents: 1200, grossMarginCents: 18800, grossMarginPercent: 94, workshopExpensesCents: 500 });
    const filtered = await (await ownerBrowser('GET', `${url}&customerId=${customer}&status=cutting`)).json();
    expect(filtered.summary).toMatchObject({ salesCents: 23600, collectedCents: 750 });
    const excluded = await (await ownerBrowser('GET', `${url}&status=ready`)).json();
    expect(excluded.summary).toMatchObject({ salesCents: 0, collectedCents: 0, invoicedCents: 0 });
    expect(excluded.production).toMatchObject({ netSalesCents: 0, directCostsCents: 0,
      grossMarginPercent: null, workshopExpensesCents: 500 });
    expect((await (await ownerBrowser('GET', `${root()}/orders?invoiceEligible=true&search=OT-0001`)).json()).orders).toEqual([]);
    const previousDay = await (await ownerBrowser('GET', `${root()}/reports/executive?from=2031-01-31&to=2031-01-31`)).json();
    expect(previousDay.summary).toMatchObject({ salesCents: 0, collectedCents: 0, newCustomers: 0 });
  });

  it('rolls back a rejected order when concurrent requests compete for the last monthly slot', async () => {
    const ownerBrowser = await browser(owner);
    await pool.query(`INSERT INTO workshop_monthly_order_usage (workshop_id,period_start,order_id,request_id)
      SELECT $1,date_trunc('month', (clock_timestamp() AT TIME ZONE 'America/Santo_Domingo')::date)::date,
        gen_random_uuid(),gen_random_uuid()
      FROM generate_series(1, 49 - (SELECT count(*)::int FROM workshop_monthly_order_usage WHERE workshop_id=$1))`,
    [workshop]);
    const before = (await pool.query('SELECT count(*)::int AS count FROM workshop_orders WHERE workshop_id=$1', [workshop])).rows[0].count;
    const sequence = (await pool.query('SELECT last_number FROM workshop_order_sequences WHERE workshop_id=$1', [workshop])).rows[0].last_number;
    const input = { ...orderInput(), expectedTaxBasisPoints: null };
    const attempts = await Promise.all([
      ownerBrowser('POST', `${root()}/orders`, { ...input, requestId: randomUUID() }),
      ownerBrowser('POST', `${root()}/orders`, { ...input, requestId: randomUUID() }),
    ]);
    expect(attempts.map((response) => response.status).sort()).toEqual([201, 409]);
    expect((await pool.query('SELECT count(*)::int AS count FROM workshop_orders WHERE workshop_id=$1', [workshop])).rows[0].count)
      .toBe(before + 1);
    expect((await pool.query('SELECT last_number FROM workshop_order_sequences WHERE workshop_id=$1', [workshop])).rows[0].last_number)
      .toBe(sequence + 1);
    expect((await pool.query('SELECT count(*)::int AS count FROM workshop_monthly_order_usage WHERE workshop_id=$1', [workshop])).rows[0].count)
      .toBe(50);
  });
});

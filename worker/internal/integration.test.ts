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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthDestination } from '../../src/auth/auth.types.js';
import { IdentityRepository } from '../../src/auth/identity.repository.js';
import { CONFIGURATION } from '../../src/config.js';
import { CustomersController } from '../../src/customers/customers.controller.js';
import { CustomerEmailChangeError, CustomerEmailChangeService } from '../../src/customers/customer-email-change.service.js';
import { CustomerEmailChangeController } from '../../src/customers/customer-email-change.controller.js';
import { Database } from '../../src/database/database.js';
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

databaseSuite('Worker catalog and internal customers with isolated PostgreSQL', () => {
  let container: string;
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let nest: NestExpressApplication;
  let workshop: string;
  let otherWorkshop: string;
  let member: string;
  let outsider: string;
  let customer: string;
  const measurement = {
    garment: 'womens_trousers', confirmed: true,
    measurements: { waist: 70, hip: 90, totalLength: 100, kneeWidth: 40, hemWidth: 30, rise: 25 },
  };
  const item = { name: 'Synthetic % jacket', category: 'tailoring', basePriceCents: 12345,
    taxTreatment: 'exempt', measurementGarments: ['jackets'], instructions: '' };
  const customerData = { name: 'Synthetic % Person', phone: '+1 555 0100', email: null, address: 'Synthetic address',
    kind: 'person', documentKind: null, documentNumber: null, contactAuthorized: true };

  beforeAll(async () => {
    const existingDatabase = process.env.KOTAILOR_TEST_DATABASE;
    if (existingDatabase) {
      if (!/^kotailor_invitation_test_[a-f0-9]{32}$/.test(existingDatabase)) throw new Error('An isolated test database is required');
      pool = new pg.Pool({ database: existingDatabase, max: 12 });
      const existing = await pool.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') LIMIT 1`);
      if (existing.rowCount) throw new Error('The test database must be empty');
    } else {
      container = execFileSync('docker', ['run', '--pull=never', '--rm', '-d', '--name',
        `kotailor-internal-test-${randomBytes(8).toString('hex')}`, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
        '-p', '127.0.0.1::5432', 'postgres:17-alpine'], { encoding: 'utf8' }).trim();
      const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
      pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
    }
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
    }
    if (!ready) throw new Error('Isolated PostgreSQL did not start');
    for (const migration of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '004_measurement_garments.sql',
      '005_garment_catalog.sql', '006_catalog_revision.sql', '009_administrator_invitations.sql', '010_customer_invitations.sql',
      '011_client_measurement_drafts.sql', '012_measurement_submissions.sql', '032_customer_address.sql', '034_catalog_laundry.sql',
      '039_workshop_administrator_limits.sql',
      '040_customer_invitation_targets.sql', '041_customer_invitation_revocation.sql', '042_customer_portal_suspension.sql', '043_customer_profile_revision.sql',
      '044_customer_email_changes.sql', '047_invitation_delivery_and_revocation.sql', '048_workshop_audit_events.sql',
      '050_subscription_plan_catalog.sql', '055_saas_subscription_engine.sql']) {
      await pool.query(await readFile(`migrations/${migration}`, 'utf8'));
    }
    member = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('member','member@example.invalid','Synthetic Staff') RETURNING id")).rows[0].id;
    outsider = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('outsider','outsider@example.invalid','Synthetic Outsider') RETURNING id")).rows[0].id;
    workshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Synthetic workshop') RETURNING id")).rows[0].id;
    otherWorkshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Other workshop') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'staff'),($3,$4,'owner')",
      [workshop, member, otherWorkshop, outsider]);
    app = createApp(undefined, undefined, () => new PgDatabase(pool), () => new PgDatabase(pool));
    const module = await Test.createTestingModule({
      controllers: [CustomersController, CustomerEmailChangeController],
      providers: [{ provide: Database, useValue: { pool } },
        { provide: CONFIGURATION, useValue: { frontendOrigin: env.FRONTEND_ORIGIN } }, IdentityRepository],
    }).compile();
    nest = module.createNestApplication<NestExpressApplication>();
    nest.setGlobalPrefix('api');
    nest.use(session({ secret: 'synthetic-only-session-secret-over-32-characters', resave: false, saveUninitialized: false }));
    nest.use((req: Request, _res: Response, next: NextFunction) => {
      req.session.userId = req.get('x-synthetic-user');
      req.session.authenticatedUntil = Date.now() + SESSION_DURATION_MS;
      req.session.authDestination = AuthDestination.Workshop;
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
  const catalog = () => `/api/workshops/${workshop}/catalog`;
  const customers = () => `/api/workshops/${workshop}/customers`;

  it('enforces session, workshop membership, origin and validation', async () => {
    const anon = await browser();
    const other = await browser(outsider);
    const staff = await browser(member);
    expect((await anon('GET', catalog())).status).toBe(401);
    expect((await other('GET', catalog())).status).toBe(403);
    expect((await other('GET', customers())).status).toBe(403);
    expect((await staff('POST', catalog(), item, 'https://attacker.invalid')).status).toBe(403);
    expect((await staff('POST', customers(), customerData, 'https://attacker.invalid')).status).toBe(403);
    expect((await staff('POST', catalog(), { ...item, category: 'laundry' })).status).toBe(400);
    expect((await staff('POST', customers(), { ...customerData, extra: true })).status).toBe(400);
    expect((await staff('GET', `${catalog()}?page=0`)).status).toBe(400);
    expect((await staff('GET', `${catalog()}?search=a&search=b`)).status).toBe(400);
  });

  it('lists, searches and updates catalog with revision conflict and scoped item IDs', async () => {
    const staff = await browser(member);
    const created = await staff('POST', catalog(), item);
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };
    expect((await staff('POST', catalog(), { ...item, name: 'Synthetic plain' })).status).toBe(201);
    expect((await staff('POST', catalog(), { ...item, name: 'Synthetic laundry', category: 'laundry',
      basePriceCents: 99999999999, measurementGarments: [] })).status).toBe(201);
    const laundry = await (await staff('GET', `${catalog()}?search=laundry`)).json();
    expect(laundry.items[0].basePriceCents).toBe(99999999999);
    const list = await (await staff('GET', `${catalog()}?search=%25&page=9&pageSize=10`)).json();
    expect(list).toMatchObject({ items: [{ id, basePriceCents: 12345, taxTreatment: 'exempt', revision: 1 }],
      pagination: { page: 1, pageSize: 10, total: 1 }, hasMore: false });
    const attempts = await Promise.all([staff('PATCH', `${catalog()}/${id}`, { ...item, revision: 1 }),
      staff('PATCH', `${catalog()}/${id}`, { ...item, revision: 1 })]);
    expect(attempts.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
    const other = await browser(outsider);
    expect((await other('PATCH', `/api/workshops/${otherWorkshop}/catalog/${id}`, { ...item, revision: 1 })).status).toBe(404);
  });

  it('creates, searches and scopes customers with preserved response shapes', async () => {
    const staff = await browser(member);
    const created = await staff('POST', customers(), customerData);
    expect(created.status).toBe(201);
    const row = await created.json() as { id: string; address: string };
    customer = row.id;
    expect(row.address).toBe('Synthetic address');
    const list = await (await staff('GET', `${customers()}?search=%25`)).json();
    expect(list).toMatchObject({ customers: [{ id: customer, name: customerData.name }],
      pagination: { page: 1, pageSize: 100, total: 1 }, hasMore: false });
    expect(await (await staff('GET', `${customers()}/${customer}`)).json()).toMatchObject({ id: customer, measurementCatalog: expect.any(Array) });
    const other = await browser(outsider);
    expect((await other('GET', `/api/workshops/${otherWorkshop}/customers/${customer}`)).status).toBe(404);
  });

  it('limits profile edits to managers, rejects email changes and prevents concurrent overwrites', async () => {
    const staff = await browser(member);
    const other = await browser(outsider);
    const owner = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('owner','owner@example.invalid','Owner') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')", [workshop, owner]);
    const manager = await browser(owner);
    const { email: _email, ...editable } = customerData;
    const edit = { ...editable, name: 'Updated synthetic', revision: 1 };
    const path = `${customers()}/${customer}`;
    expect((await staff('PUT', path, edit)).status).toBe(403);
    expect((await manager('PUT', path, { ...edit, email: 'new@example.invalid' })).status).toBe(400);
    expect((await manager('PUT', path, edit, 'https://attacker.invalid')).status).toBe(403);
    expect((await other('PUT', `/api/workshops/${otherWorkshop}/customers/${customer}`, edit)).status).toBe(404);
    const attempts = await Promise.all([manager('PUT', path, edit), manager('PUT', path, edit)]);
    expect(attempts.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await (await manager('GET', path)).json()).toMatchObject({ name: edit.name, revision: 2, email: null });
    const audit = await pool.query(`SELECT workshop_id, actor_id, action, entity_id, changed_fields
      FROM workshop_audit_events WHERE entity_id=$1`, [customer]);
    expect(audit.rows).toEqual([{ workshop_id: workshop, actor_id: owner, action: 'customer.profile_updated',
      entity_id: customer, changed_fields: ['name'] }]);
    await expect(pool.query('DELETE FROM workshop_audit_events WHERE entity_id=$1', [customer])).rejects.toThrow();
  });

  it('applies the same profile restrictions and conflict handling in Nest', async () => {
    const owner = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('nest-owner','nest-owner@example.invalid','Owner') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'manager')", [workshop, owner]);
    const path = `${customers()}/${customer}`;
    const { email: _email, ...editable } = customerData;
    const edit = { ...editable, name: 'Nest updated', revision: 2 };
    const put = (user: string, data: object, requestOrigin = env.FRONTEND_ORIGIN!) =>
      request(nest.getHttpServer()).put(path).set('x-synthetic-user', user).set('Origin', requestOrigin).send(data);
    await put(member, edit).expect(403);
    await put(owner, { ...edit, email: 'new@example.invalid' }).expect(400);
    await put(owner, edit, 'https://attacker.invalid').expect(403);
    await put(outsider, edit).expect(403);
    const responses = await Promise.all([put(owner, edit), put(owner, edit)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const audit = await pool.query(`SELECT actor_id, changed_fields FROM workshop_audit_events
      WHERE workshop_id=$1 AND entity_id=$2 AND actor_id=$3`, [workshop, customer, owner]);
    expect(audit.rows).toEqual([{ actor_id: owner, changed_fields: ['name'] }]);
  });

  it('rolls back a customer edit when the audit event cannot be saved', async () => {
    const manager = (await pool.query(`INSERT INTO app_users (google_subject,email,display_name)
      VALUES ('audit-failure-manager','audit-failure@example.invalid','Manager') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'manager')", [workshop, manager]);
    const before = (await pool.query('SELECT name, profile_revision FROM customers WHERE workshop_id=$1 AND id=$2',
      [workshop, customer])).rows[0];
    await pool.query(`CREATE FUNCTION synthetic_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic audit failure'; END; $$`);
    await pool.query(`CREATE TRIGGER synthetic_reject_audit BEFORE INSERT ON workshop_audit_events
      FOR EACH ROW EXECUTE FUNCTION synthetic_reject_audit()`);
    try {
      const { email: _email, ...editable } = customerData;
      const response = await (await browser(manager))('PUT', `${customers()}/${customer}`, {
        ...editable, name: 'Must not persist', revision: before.profile_revision,
      });
      expect(response.status).toBe(500);
      expect((await pool.query('SELECT name, profile_revision FROM customers WHERE workshop_id=$1 AND id=$2',
        [workshop, customer])).rows[0]).toEqual(before);
    } finally {
      await pool.query('DROP TRIGGER synthetic_reject_audit ON workshop_audit_events');
      await pool.query('DROP FUNCTION synthetic_reject_audit()');
    }
  });

  it('suspends a linked customer, revokes portal sessions and preserves manual suspension across retries', async () => {
    const manager = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('email-manager','email-manager@example.invalid','Manager') RETURNING id")).rows[0].id;
    const client = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('email-client','old@example.invalid','Client') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'manager')", [workshop, manager]);
    const row = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'Email client','8095550100','old@example.invalid','person') RETURNING id`, [workshop])).rows[0].id;
    await pool.query(`INSERT INTO customer_account_links
      (customer_id,workshop_id,user_id,suspended_at,suspended_by,suspension_reason)
      VALUES ($1,$2,$3,now(),$4,'manual')`, [row, workshop, client, manager]);
    await pool.query(`INSERT INTO customer_invitations
      (token_hash,recipient_email,workshop_id,customer_id,created_by,expires_at)
      VALUES ($1,'old@example.invalid',$2,$3,$4,now()+interval '1 day')`, ['a'.repeat(64), workshop, row, manager]);
    await pool.query(`INSERT INTO sessions (sid,sess,expire) VALUES
      ('email-portal',$1,now()+interval '1 day'),('email-workshop',$2,now()+interval '1 day')`,
    [JSON.stringify({ userId: client, authDestination: 'client_portal' }),
      JSON.stringify({ userId: client, authDestination: 'workshop' })]);
    const service = new CustomerEmailChangeService(new PgDatabase(pool));
    await expect(service.request(workshop, row, member, 'new@example.invalid')).rejects.toBeInstanceOf(CustomerEmailChangeError);
    await expect(service.request(otherWorkshop, row, outsider, 'new@example.invalid')).rejects.toBeInstanceOf(CustomerEmailChangeError);
    const first = await service.request(workshop, row, manager, 'new@example.invalid');
    const hash = createHash('sha256').update(first.token).digest('hex');
    const state = await pool.query(`SELECT e.token_hash,e.manual_suspended_at,e.manual_suspended_by,
      c.email,l.suspension_reason,u.portal_sessions_revoked_at_ms
      FROM customer_email_changes e JOIN customers c ON c.id=e.customer_id
      JOIN customer_account_links l ON l.customer_id=e.customer_id JOIN app_users u ON u.id=l.user_id WHERE e.id=$1`, [first.id]);
    expect(state.rows[0]).toMatchObject({ token_hash: hash, manual_suspended_by: manager,
      email: 'old@example.invalid', suspension_reason: 'email_change' });
    expect(state.rows[0].manual_suspended_at).not.toBeNull();
    expect(Number(state.rows[0].portal_sessions_revoked_at_ms)).toBeGreaterThan(0);
    expect((await pool.query("SELECT sid FROM sessions WHERE sid='email-portal'")).rowCount).toBe(0);
    expect((await pool.query("SELECT sid FROM sessions WHERE sid='email-workshop'")).rowCount).toBe(1);
    expect((await pool.query("SELECT revoked_at FROM customer_invitations WHERE token_hash=$1", ['a'.repeat(64)])).rows[0].revoked_at).not.toBeNull();
    const second = await service.request(workshop, row, manager, 'other@example.invalid');
    const changes = await pool.query('SELECT id,cancelled_at,manual_suspended_by FROM customer_email_changes WHERE customer_id=$1 ORDER BY created_at,id', [row]);
    expect(changes.rows.find((change) => change.id === first.id).cancelled_at).not.toBeNull();
    expect(changes.rows.find((change) => change.id === second.id).manual_suspended_by).toBe(manager);
    await service.recordDelivery(second.id, 'verification', 'not_confirmed');
    expect((await pool.query('SELECT verification_delivery FROM customer_email_changes WHERE id=$1', [second.id])).rows[0].verification_delivery).toBe('not_confirmed');
    const newUser = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('email-new','other@example.invalid','New identity') RETURNING id")).rows[0].id;
    await expect(service.complete(hash, newUser)).rejects.toBeInstanceOf(CustomerEmailChangeError);
    const nextHash = createHash('sha256').update(second.token).digest('hex');
    await expect(service.complete(nextHash, client)).rejects.toBeInstanceOf(CustomerEmailChangeError);
    const attempts = await Promise.allSettled([service.complete(nextHash, newUser), service.complete(nextHash, newUser)]);
    expect(attempts.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const updated = await pool.query(`SELECT c.email,l.user_id,l.suspension_reason,l.suspended_by
      FROM customers c JOIN customer_account_links l ON l.customer_id=c.id WHERE c.id=$1`, [row]);
    expect(updated.rows[0]).toMatchObject({ email: 'other@example.invalid', user_id: newUser,
      suspension_reason: 'manual', suspended_by: manager });
    const verified = await pool.query('SELECT verified_at,verified_by FROM customer_email_changes WHERE id=$1', [second.id]);
    expect(verified.rows[0].verified_at).not.toBeNull();
    expect(verified.rows[0].verified_by).toBe(newUser);
    const expired = await service.request(workshop, row, manager, 'expired@example.invalid');
    await pool.query("UPDATE customer_email_changes SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.id]);
    const expiredUser = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('email-expired','expired@example.invalid','Expired') RETURNING id")).rows[0].id;
    await expect(service.complete(createHash('sha256').update(expired.token).digest('hex'), expiredUser))
      .rejects.toBeInstanceOf(CustomerEmailChangeError);
    expect((await pool.query('SELECT suspension_reason FROM customer_account_links WHERE customer_id=$1', [row])).rows[0].suspension_reason).toBe('email_change');
  });

  it('verifies an unlinked customer email without creating portal access', async () => {
    const manager = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('unlinked-manager','unlinked-manager@example.invalid','Manager') RETURNING id")).rows[0].id;
    const user = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('unlinked-user','verified@example.invalid','User') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'manager')", [workshop, manager]);
    const row = (await pool.query("INSERT INTO customers (workshop_id,name,phone,kind) VALUES ($1,'No link','8095550100','person') RETURNING id", [workshop])).rows[0].id;
    const service = new CustomerEmailChangeService(new PgDatabase(pool));
    const change = await service.request(workshop, row, manager, 'verified@example.invalid');
    const result = await service.complete(createHash('sha256').update(change.token).digest('hex'), user);
    expect(result).toMatchObject({ linked: false, suspended: false });
    expect((await pool.query('SELECT email FROM customers WHERE id=$1', [row])).rows[0].email).toBe('verified@example.invalid');
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1', [row])).rowCount).toBe(0);
  });

  it('rejects a conflicting identity and an issuer who has lost authorization', async () => {
    const manager = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('conflict-manager','conflict-manager@example.invalid','Manager') RETURNING id")).rows[0].id;
    const oldUser = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('conflict-old','conflict-old@example.invalid','Old') RETURNING id")).rows[0].id;
    const newUser = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('conflict-new','conflict-new@example.invalid','New') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'manager')", [workshop, manager]);
    const rows = await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind) VALUES
      ($1,'Original','8095550100','conflict-old@example.invalid','person'),
      ($1,'Other','8095550101','conflict-new@example.invalid','person') RETURNING id`, [workshop]);
    const [original, other] = rows.rows.map((row) => row.id);
    await pool.query(`INSERT INTO customer_account_links (customer_id,workshop_id,user_id)
      VALUES ($1,$3,$4),($2,$3,$5)`, [original, other, workshop, oldUser, newUser]);
    const service = new CustomerEmailChangeService(new PgDatabase(pool));
    const change = await service.request(workshop, original, manager, 'conflict-new@example.invalid');
    const hash = createHash('sha256').update(change.token).digest('hex');
    await expect(service.complete(hash, newUser)).rejects.toMatchObject({ status: 409 });
    await pool.query('DELETE FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2', [workshop, manager]);
    await expect(service.complete(hash, newUser)).rejects.toMatchObject({ status: 403 });
    const state = await pool.query(`SELECT c.email,l.user_id,l.suspension_reason,e.verified_at
      FROM customers c JOIN customer_account_links l ON l.customer_id=c.id
      JOIN customer_email_changes e ON e.customer_id=c.id WHERE c.id=$1`, [original]);
    expect(state.rows[0]).toMatchObject({ email: 'conflict-old@example.invalid', user_id: oldUser,
      suspension_reason: 'email_change', verified_at: null });
  });

  it('exposes pending delivery failures without restoring access or allowing invitations', async () => {
    const manager = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('api-manager','api-manager@example.invalid','Manager') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'manager')", [workshop, manager]);
    const row = (await pool.query(`INSERT INTO customers (workshop_id,name,phone,email,kind)
      VALUES ($1,'API email client','8095550100','old-api@example.invalid','person') RETURNING id`, [workshop])).rows[0].id;
    const managerBrowser = await browser(manager);
    const staff = await browser(member);
    const path = `${customers()}/${row}/email-change`;
    expect((await staff('POST', path, { newEmail: 'new-api@example.invalid' })).status).toBe(403);
    expect((await managerBrowser('POST', path, { newEmail: 'new-api@example.invalid' }, 'https://other.invalid')).status).toBe(403);
    expect((await managerBrowser('POST', path, { newEmail: 'new-api@example.invalid', extra: true })).status).toBe(400);
    const response = await managerBrowser('POST', path, { newEmail: 'new-api@example.invalid' });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ status: 'pending', verificationDelivery: 'not_confirmed', previousNotification: 'not_confirmed' });
    expect(await (await managerBrowser('GET', path)).json()).toMatchObject({ status: 'pending', newEmail: 'new-api@example.invalid' });
    expect((await managerBrowser('POST', `/api/workshops/${workshop}/customer-invitations`, { customerId: row })).status).toBe(409);
    try {
      vi.stubEnv('ZOHO_REGION', '');
      vi.stubEnv('ZOHO_ACCOUNTS_DOMAIN', '');
      vi.stubEnv('ZOHO_API_DOMAIN', '');
      const nestResponse = await request(nest.getHttpServer()).post(path).set('x-synthetic-user', manager)
        .set('Origin', env.FRONTEND_ORIGIN!).send({ newEmail: 'nest-api@example.invalid' }).expect(201);
      expect(nestResponse.body).toMatchObject({ status: 'pending', verificationDelivery: 'not_confirmed', previousNotification: 'not_confirmed' });
      const nestStatus = await request(nest.getHttpServer()).get(path).set('x-synthetic-user', manager).expect(200);
      expect(nestStatus.body).toMatchObject({ status: 'pending', newEmail: 'nest-api@example.invalid' });
    } finally { vi.unstubAllEnvs(); }
  });

  it('serializes measurement versions, snapshots and pagination', async () => {
    const staff = await browser(member);
    const path = `${customers()}/${customer}/measurements`;
    expect((await staff('POST', path, { ...measurement, confirmed: false })).status).toBe(400);
    const responses = await Promise.all(Array.from({ length: 4 }, () => staff('POST', path, measurement)));
    expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    const versions = await Promise.all(responses.map((r) => r.json() as Promise<{ version: number }>));
    expect(versions.map((v) => v.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(await (await staff('GET', `${path}?before=3`)).json()).toMatchObject({ versions: [{ version: 2 }, { version: 1 }], hasMore: false });
    const paged = await (await staff('GET', `${path}?page=1&pageSize=10`)).json();
    expect(paged).toMatchObject({ pagination: { page: 1, pageSize: 10, total: 4 } });
    expect(paged.versions[0]).toMatchObject({ version: 4, measurements: measurement.measurements, verifiedBy: 'Synthetic Staff' });
    expect((await staff('GET', `${path}?before=3&page=1`)).status).toBe(400);
  });

  it('verifies a submission exactly once and only replays the same snapshot', async () => {
    const staff = await browser(member);
    const submission = (await pool.query(
      `INSERT INTO client_measurement_submissions
       (workshop_id,customer_id,submitted_by,garment,draft_id,draft_revision,measurements)
       VALUES ($1,$2,$3,'womens_trousers',gen_random_uuid(),1,$4::jsonb) RETURNING id`,
      [workshop, customer, outsider, JSON.stringify(measurement.measurements)],
    )).rows[0].id as string;
    const base = `${customers()}/${customer}/measurement-submissions`;
    expect((await staff('GET', base)).status).toBe(400);
    expect(await (await staff('GET', `${base}?garment=womens_trousers`)).json()).toMatchObject({ submission: { id: submission, submittedBy: 'Synthetic Outsider' } });
    const verify = `${base}/${submission}/verify`;
    const attempts = await Promise.all([staff('POST', verify, measurement), staff('POST', verify, measurement)]);
    expect(attempts.map((r) => r.status)).toEqual([201, 201]);
    const results = await Promise.all(attempts.map((r) => r.json()));
    expect(results[0]).toEqual(results[1]);
    expect(results[0]).toMatchObject({ version: 5 });
    const changed = { ...measurement, measurements: { ...measurement.measurements, waist: 71 } };
    expect((await staff('POST', verify, changed)).status).toBe(409);
    expect(await (await staff('GET', `${base}?garment=womens_trousers`)).json()).toEqual({ submission: null });
    const nextSubmission = (await pool.query(
      `INSERT INTO client_measurement_submissions
       (workshop_id,customer_id,submitted_by,garment,draft_id,draft_revision,measurements)
       VALUES ($1,$2,$3,'womens_trousers',gen_random_uuid(),1,$4::jsonb) RETURNING id`,
      [workshop, customer, outsider, JSON.stringify(measurement.measurements)],
    )).rows[0].id as string;
    const nextVerify = `${base}/${nextSubmission}/verify`;
    const competing = await Promise.all([staff('POST', nextVerify, measurement), staff('POST', nextVerify, changed)]);
    expect(competing.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 409]);
    expect((await pool.query('SELECT count(*)::int AS count FROM customer_measurement_versions WHERE customer_id=$1', [customer])).rows[0].count).toBe(6);
  });
});

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
    container = execFileSync('docker', ['run', '--pull=never', '--rm', '-d', '--name',
      `kotailor-internal-test-${randomBytes(8).toString('hex')}`, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
      '-p', '127.0.0.1::5432', 'postgres:17-alpine'], { encoding: 'utf8' }).trim();
    const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
    pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
    }
    if (!ready) throw new Error('Isolated PostgreSQL did not start');
    for (const migration of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '004_measurement_garments.sql',
      '005_garment_catalog.sql', '006_catalog_revision.sql', '010_customer_invitations.sql',
      '011_client_measurement_drafts.sql', '012_measurement_submissions.sql', '032_customer_address.sql', '034_catalog_laundry.sql']) {
      await pool.query(await readFile(`migrations/${migration}`, 'utf8'));
    }
    member = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('member','member@example.invalid','Synthetic Staff') RETURNING id")).rows[0].id;
    outsider = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('outsider','outsider@example.invalid','Synthetic Outsider') RETURNING id")).rows[0].id;
    workshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Synthetic workshop') RETURNING id")).rows[0].id;
    otherWorkshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Other workshop') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'staff'),($3,$4,'owner')",
      [workshop, member, otherWorkshop, outsider]);
    app = createApp(undefined, undefined, () => new PgDatabase(pool), () => new PgDatabase(pool));
  }, 30_000);
  afterAll(async () => {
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

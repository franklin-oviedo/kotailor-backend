import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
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

databaseSuite('Worker portal and appointments with isolated PostgreSQL', () => {
  let container: string;
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let workshop: string;
  let owner: string;
  let staff: string;
  let client: string;
  let other: string;
  let customer: string;
  let otherCustomer: string;
  const measurements = { waist: 70, hip: 90, totalLength: 100, kneeWidth: 40, hemWidth: 30, rise: 25 };

  beforeAll(async () => {
    container = execFileSync('docker', ['run', '--pull=never', '--rm', '-d', '--name',
      `kotailor-portal-test-${randomBytes(8).toString('hex')}`, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
      '-p', '127.0.0.1::5432', 'postgres:17-alpine'], { encoding: 'utf8' }).trim();
    const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
    pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
    }
    if (!ready) throw new Error('Isolated PostgreSQL did not start');
    for (const file of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '004_measurement_garments.sql',
      '005_garment_catalog.sql', '006_catalog_revision.sql', '007_orders.sql', '010_customer_invitations.sql',
      '011_client_measurement_drafts.sql', '012_measurement_submissions.sql', '015_appointments.sql',
      '016_appointment_operations.sql', '017_calendar_connections.sql', '018_calendar_connection_epoch.sql',
      '019_calendar_selection.sql', '020_calendar_sync_retry.sql', '021_calendar_move.sql', '022_calendar_reconciliation.sql',
      '023_calendar_move_retry.sql', '032_customer_address.sql']) {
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
    app = createApp(undefined, undefined, () => new PgDatabase(pool), () => new PgDatabase(pool), () => new PgDatabase(pool));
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
  const portal = () => `/api/client/workshops/${workshop}`;
  const workshopAppointments = () => `/api/workshops/${workshop}/appointments`;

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
    expect((await customerBrowser('GET', `${portal()}/measurements`)).status).toBe(404);
    expect((await customerBrowser('POST', `${clientPath}/${id}/cancel`, { expectedVersion: 1 })).status).toBe(404);
  });
});

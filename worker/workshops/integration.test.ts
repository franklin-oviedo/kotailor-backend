import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  constructor(private readonly pool: pg.Pool, private readonly recipient: User) {}
  async getSession(sid: string) {
    const result = await this.pool.query('SELECT sess FROM sessions WHERE sid = $1 AND expire >= now()', [sid]);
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
  async signIn(_identity: Identity) { return this.recipient; }
  async findUser() { return this.recipient; }
  async memberships() { return []; }
  async isPlatformAdministrator() { return false; }
  async canCreateWorkshop() { return false; }
  async close() {}
}

databaseSuite('Worker workshops and invitations with isolated PostgreSQL', () => {
  let container: string;
  let pool: pg.Pool;
  let recipient: User;
  let app: ReturnType<typeof createApp>;
  const flow = { state: 'synthetic-state', nonce: 'synthetic-nonce', verifier: 'synthetic-verifier', expiresAt: 0 };

  beforeAll(async () => {
    container = execFileSync('docker', [
      'run', '--pull=never', '--rm', '-d', '--name', `kotailor-workshop-test-${randomBytes(8).toString('hex')}`,
      '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-p', '127.0.0.1::5432', 'postgres:17-alpine',
    ], { encoding: 'utf8' }).trim();
    const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
    pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
    }
    if (!ready) throw new Error('Isolated PostgreSQL did not start');
    for (const migration of ['001_identity.sql', '002_clients.sql', '009_administrator_invitations.sql', '010_customer_invitations.sql']) {
      await pool.query(await readFile(`migrations/${migration}`, 'utf8'));
    }
    recipient = await user('recipient@example.invalid');
    app = createApp(undefined, () => ({
      store: new PgAuth(pool, recipient),
      google: {
        begin() {
          flow.expiresAt = Date.now() + 300_000;
          return { flow: { ...flow }, url: 'https://accounts.google.com/synthetic' };
        },
        async verify() { return { subject: 'synthetic', email: recipient.email, name: recipient.name }; },
      },
    }), () => new PgDatabase(pool));
  }, 30_000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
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
    await pool.query('INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,$3)', [id, issuer, role]);
    return id;
  }
  const tokenFrom = (body: { link: string }) => new URL(body.link).hash.slice(1);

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
    expect((await invited.request('GET', '/api/auth/google/client')).status).toBe(302);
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

  it('enforces customer email, workshop scope, issuer authorization, expiry and replay', async () => {
    const manager = await user('manager@example.invalid');
    const target = await user('customer@example.invalid');
    const id = await workspace(manager.id, 'manager');
    const foreign = await workspace(manager.id, 'staff');
    const owner = await browser(manager.id);
    const invited = await browser(target.id);
    expect((await owner.request('POST', `/api/workshops/${foreign}/customer-invitations`, { email: target.email })).status).toBe(403);
    const created = await pool.query(
      `INSERT INTO customers (workshop_id,name,phone,email,kind)
       VALUES ($1,'Matching','8095550100',$3,'person'),($1,'Wrong','8095550100','other@example.invalid','person'),
         ($2,'Foreign','8095550100',$3,'person') RETURNING id`, [id, foreign, target.email],
    );
    const [matching, wrongEmail, wrongWorkshop] = created.rows.map((row) => row.id as string);
    const issue = await owner.request('POST', `/api/workshops/${id}/customer-invitations`, { email: target.email });
    expect(issue.status).toBe(201);
    const invitationToken = tokenFrom(await issue.json());
    expect((await invited.request('POST', '/api/invitations/stage', { token: invitationToken })).status).toBe(201);
    expect(await (await invited.request('GET', '/api/invitations/pending')).json()).toMatchObject({
      kind: 'customer', candidates: [{ id: matching, name: 'Matching' }], hasMore: false, accepted: false,
    });
    for (const customerId of [wrongEmail, wrongWorkshop]) {
      expect((await invited.request('POST', '/api/invitations/accept', { choice: 'existing', customerId })).status).toBe(403);
    }
    const accepted = await invited.request('POST', '/api/invitations/accept', { choice: 'existing', customerId: matching });
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toEqual({ kind: 'customer', workshopId: id, customerId: matching });
    expect((await invited.request('POST', '/api/invitations/stage', { token: invitationToken })).status).toBe(201);
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(201);
    await pool.query('DELETE FROM customer_account_links WHERE customer_id=$1', [matching]);
    expect((await invited.request('POST', '/api/invitations/stage', { token: invitationToken })).status).toBe(201);
    expect((await invited.request('GET', '/api/invitations/pending')).status).toBe(403);
    expect((await invited.request('POST', '/api/invitations/accept', {})).status).toBe(403);
    const revoked = await owner.request('POST', `/api/workshops/${id}/customer-invitations`, { email: target.email });
    const revokedToken = tokenFrom(await revoked.json());
    await invited.request('POST', '/api/invitations/stage', { token: revokedToken });
    await pool.query("UPDATE workshop_memberships SET role='staff' WHERE workshop_id=$1 AND user_id=$2", [id, manager.id]);
    expect((await invited.request('POST', '/api/invitations/accept', { choice: 'new', name: 'Person', phone: '8095550100' })).status).toBe(403);
    await pool.query('UPDATE customer_invitations SET expires_at=now()-interval \'1 second\' WHERE token_hash=$1',
      [createHash('sha256').update(revokedToken).digest('hex')]);
    expect((await invited.request('POST', '/api/invitations/stage', { token: revokedToken })).status).toBe(400);
  });

  it('serializes competing customer invitations without duplicate links or customers', async () => {
    const manager = await user('parallel-manager@example.invalid');
    const target = await user('parallel-customer@example.invalid');
    const id = await workspace(manager.id, 'manager');
    const issuer = await browser(manager.id);
    const firstIssue = await issuer.request('POST', `/api/workshops/${id}/customer-invitations`, { email: target.email });
    const secondIssue = await issuer.request('POST', `/api/workshops/${id}/customer-invitations`, { email: target.email });
    const first = await browser(target.id);
    const second = await browser(target.id);
    await first.request('POST', '/api/invitations/stage', { token: tokenFrom(await firstIssue.json()) });
    await second.request('POST', '/api/invitations/stage', { token: tokenFrom(await secondIssue.json()) });
    const attempts = await Promise.all([first, second].map((client) =>
      client.request('POST', '/api/invitations/accept', { choice: 'new', name: 'Concurrent Person', phone: '8095550100' })));
    expect(attempts.map((response) => response.status).sort((a, b) => a - b)).toEqual([201, 409]);
    expect((await pool.query('SELECT 1 FROM customer_account_links WHERE workshop_id=$1', [id])).rowCount).toBe(1);
    expect((await pool.query('SELECT 1 FROM customers WHERE workshop_id=$1', [id])).rowCount).toBe(1);
  });
});

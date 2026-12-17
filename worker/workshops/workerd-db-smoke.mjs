import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare, convertV4MiniflareOptions, WebSocketPair, Response as MiniflareResponse } from 'miniflare';
import pg from 'pg';

const name = `kotailor-workerd-workshops-${randomBytes(8).toString('hex')}`;
let container;
let pool;
let worker;
try {
  container = execFileSync('docker', [
    'run', '--pull=never', '--rm', '-d', '--name', name,
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-p', '127.0.0.1::5432', 'postgres:17-alpine',
  ], { encoding: 'utf8' }).trim();
  const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
  pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
  }
  assert(ready, 'Isolated PostgreSQL did not start');
  for (const migration of ['001_identity.sql', '002_clients.sql', '009_administrator_invitations.sql', '010_customer_invitations.sql', '036_worker_rate_limits.sql']) {
    await pool.query(await readFile(`migrations/${migration}`, 'utf8'));
  }

  const user = async (email) => (await pool.query(
    "INSERT INTO app_users (google_subject,email,display_name) VALUES ($1,$2,'Synthetic') RETURNING id",
    [`synthetic-${randomBytes(8).toString('hex')}`, email],
  )).rows[0].id;
  const issuer = await user('issuer@example.invalid');
  const recipient = await user('recipient@example.invalid');
  await pool.query('INSERT INTO platform_administrators (user_id) VALUES ($1)', [issuer]);
  const secret = 'synthetic-session-secret-over-32-characters';
  const makeCookie = async (userId) => {
    const sid = randomBytes(24).toString('base64url');
    await pool.query('INSERT INTO sessions (sid,sess,expire) VALUES ($1,$2,now()+interval \'8 hours\')',
      [sid, JSON.stringify({ userId, authenticatedUntil: Date.now() + 8 * 60 * 60 * 1000 })]);
    const signature = createHmac('sha256', secret).update(sid).digest('base64').replace(/=+$/, '');
    return `kotailor.sid=${encodeURIComponent(`s:${sid}.${signature}`)}`;
  };
  const issuerCookie = await makeCookie(issuer);
  const recipientCookie = await makeCookie(recipient);
  const framesFor = (result, isExec) => isExec ? [
    { columns: [{ name: 'rowsAffected', typeOid: 20 }] },
    { values: [String(result.rowCount ?? 0)] },
    { complete: true },
  ] : [
    { columns: result.fields.map((field) => ({ name: field.name, typeOid: field.dataTypeID })) },
    ...result.rows.map((row) => ({ values: row.map((value) => {
      if (value === null) return null;
      if (typeof value === 'boolean') return value ? 't' : 'f';
      if (typeof value === 'object') return JSON.stringify(value);
      return String(value);
    }) })),
    { complete: true },
  ];
  const query = async (executor, descriptor) => executor.query({
    text: descriptor.query ?? descriptor.exec,
    values: (descriptor.parameters ?? []).map((parameter) => parameter.value),
    rowMode: 'array',
  });
  let transactions = 0;
  const options = convertV4MiniflareOptions({
    modules: [
      { type: 'ESModule', path: 'worker/dist/index.mjs' },
      { type: 'CompiledWasm', path: 'worker/dist/query_compiler_fast_bg.wasm' },
    ],
    compatibilityDate: '2026-12-17',
    compatibilityFlags: ['nodejs_compat'],
    cf: false,
    bindings: {
      ENVIRONMENT: 'production',
      FRONTEND_ORIGIN: 'https://tailor.kolectiv.com.do',
      GOOGLE_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
      GOOGLE_CLIENT_ID: 'synthetic-client',
      GOOGLE_CLIENT_SECRET: 'synthetic-client-secret',
      SESSION_SECRET: secret,
      DATABASE_URL: 'postgres://synthetic:synthetic@db.prisma.io:5432/postgres?sslmode=require',
    },
    outboundService: async (request) => {
      assert.equal(new URL(request.url).hostname, 'db.prisma.io', 'Unexpected outbound request');
      if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        transactions++;
        const pair = new WebSocketPair();
        const socket = pair[1];
        socket.accept();
        const client = await pool.connect();
        let authenticated = false;
        let urn;
        let pending = Promise.resolve();
        socket.addEventListener('message', (event) => {
          if (!authenticated) { authenticated = true; return; }
          if (!urn) { urn = event.data; return; }
          const descriptor = JSON.parse(event.data);
          urn = undefined;
          pending = pending.then(async () => {
            try {
              const result = await query(client, descriptor);
              for (const frame of framesFor(result, Boolean(descriptor.exec))) {
                const kind = frame.columns ? 'description' : frame.values ? 'datarow' : 'complete';
                socket.send(`urn:prisma:query:result:${kind}`);
                socket.send(JSON.stringify(frame));
              }
            } catch (error) {
              socket.send('urn:prisma:query:result:error');
              socket.send(JSON.stringify({ error: { message: 'Synthetic PostgreSQL query failed', code: error.code } }));
            }
          });
        });
        socket.addEventListener('close', () => { void pending.finally(() => client.release(true)); });
        return new MiniflareResponse(null, {
          status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': 'prisma-postgres-1.0' },
        });
      }
      const form = await request.formData();
      const descriptor = JSON.parse(form.get('urn:prisma:query:descriptor'));
      const result = await query(pool, descriptor);
      return new Response(`${framesFor(result, Boolean(descriptor.exec)).map((frame) => JSON.stringify(frame)).join('\n')}\n`);
    },
  });
  options.telemetry = { enabled: false };
  worker = new Miniflare(options);
  const call = (path, method, cookie, body) => worker.dispatchFetch(`http://worker.local${path}`, {
    redirect: 'manual', method,
    headers: { Cookie: cookie, Origin: 'https://tailor.kolectiv.com.do', 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const issued = await call('/api/admin/invitations', 'POST', issuerCookie,
    { kind: 'authorize_creator', email: 'recipient@example.invalid' });
  assert.equal(issued.status, 201);
  const token = new URL((await issued.json()).link).hash.slice(1);
  assert.equal((await call('/api/invitations/stage', 'POST', recipientCookie, { token })).status, 201);
  assert.equal((await call('/api/invitations/accept', 'POST', recipientCookie, {})).status, 201);
  const attempts = await Promise.all([
    call('/api/workshops', 'POST', recipientCookie, { name: 'Synthetic One' }),
    call('/api/workshops', 'POST', recipientCookie, { name: 'Synthetic Two' }),
  ]);
  assert.deepEqual(attempts.map((response) => response.status).sort((a, b) => a - b), [201, 403]);
  const createdWorkshop = await attempts.find((response) => response.status === 201).json();
  const workshopId = createdWorkshop.id;
  const grants = await pool.query('SELECT 1 FROM workshop_creation_grants WHERE user_id = $1 AND used_at IS NOT NULL', [recipient]);
  assert.equal(grants.rowCount, 1);
  const customerId = await user('customer@example.invalid');
  const customerCookie = await makeCookie(customerId);
  const customerIssue = await call(`/api/workshops/${workshopId}/customer-invitations`, 'POST', recipientCookie,
    { email: 'customer@example.invalid' });
  assert.equal(customerIssue.status, 201);
  const customerToken = new URL((await customerIssue.json()).link).hash.slice(1);
  assert.equal((await call('/api/invitations/stage', 'POST', customerCookie, { token: customerToken })).status, 201);
  const pending = await call('/api/invitations/pending', 'GET', customerCookie);
  assert.equal(pending.status, 200);
  assert.equal((await pending.json()).kind, 'customer');
  const customerAccepted = await call('/api/invitations/accept', 'POST', customerCookie,
    { choice: 'new', name: 'Synthetic Customer', phone: '8095550100' });
  assert.equal(customerAccepted.status, 201);
  assert.equal((await customerAccepted.json()).workshopId, workshopId);
  assert.equal((await pool.query('SELECT 1 FROM customer_account_links WHERE workshop_id = $1 AND user_id = $2',
    [workshopId, customerId])).rowCount, 1);
  assert.equal((await call('/api/invitations/stage', 'POST', customerCookie, { token: customerToken })).status, 201);
  assert.equal((await call('/api/invitations/accept', 'POST', customerCookie, {})).status, 201);

  const guestId = await user('guest@example.invalid');
  const guestCookie = await makeCookie(guestId);
  const ownerIssue = await call(`/api/workshops/${workshopId}/administrator-invitations`, 'POST', recipientCookie,
    { kind: 'authorize_creator', email: 'guest@example.invalid' });
  assert.equal(ownerIssue.status, 201);
  const ownerToken = new URL((await ownerIssue.json()).link).hash.slice(1);
  assert.equal((await call('/api/invitations/stage', 'POST', guestCookie, { token: ownerToken })).status, 201);
  await pool.query("UPDATE workshop_memberships SET role = 'staff' WHERE workshop_id = $1 AND user_id = $2", [workshopId, recipient]);
  assert.equal((await call('/api/invitations/accept', 'POST', guestCookie, {})).status, 403);
  await pool.query("UPDATE workshop_memberships SET role = 'owner' WHERE workshop_id = $1 AND user_id = $2", [workshopId, recipient]);
  assert.equal((await call('/api/invitations/accept', 'POST', guestCookie, {})).status, 201);
  const membership = await pool.query('SELECT role FROM workshop_memberships WHERE workshop_id = $1 AND user_id = $2',
    [workshopId, guestId]);
  assert.equal(membership.rows[0].role, 'owner');
  assert(transactions >= 8, 'Expected Prisma interactive transactions over WebSockets');
  console.log('Workerd Prisma WebSocket transactions passed with intercepted transport and isolated PostgreSQL.');
} finally {
  if (worker) await worker.dispose();
  if (pool) await pool.end();
  if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
}

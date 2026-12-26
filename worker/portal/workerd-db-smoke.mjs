import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare, convertV4MiniflareOptions, WebSocketPair, Response as MiniflareResponse } from 'miniflare';
import pg from 'pg';

let container;
let pool;
let worker;
try {
  container = execFileSync('docker', ['run', '--pull=never', '--rm', '-d', '--name',
    `kotailor-workerd-portal-${randomBytes(8).toString('hex')}`, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
    '-p', '127.0.0.1::5432', 'postgres:17-alpine'], { encoding: 'utf8' }).trim();
  const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
  pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
  }
  assert(ready, 'Isolated PostgreSQL did not start');
  for (const file of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '004_measurement_garments.sql',
    '005_garment_catalog.sql', '006_catalog_revision.sql', '007_orders.sql', '010_customer_invitations.sql',
    '011_client_measurement_drafts.sql', '012_measurement_submissions.sql', '015_appointments.sql', '016_appointment_operations.sql',
    '017_calendar_connections.sql', '019_calendar_selection.sql', '020_calendar_sync_retry.sql',
    '021_calendar_move.sql', '022_calendar_reconciliation.sql', '036_worker_rate_limits.sql', '041_customer_invitation_revocation.sql', '042_customer_portal_suspension.sql', '044_customer_email_changes.sql']) {
    await pool.query(await readFile(`migrations/${file}`, 'utf8'));
  }
  const user = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('synthetic','test@example.invalid','Synthetic') RETURNING id")).rows[0].id;
  const workshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Synthetic') RETURNING id")).rows[0].id;
  await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')", [workshop, user]);
  const customer = (await pool.query("INSERT INTO customers (workshop_id,name,phone,kind) VALUES ($1,'Synthetic','8095550100','person') RETURNING id", [workshop])).rows[0].id;
  await pool.query('INSERT INTO customer_account_links (workshop_id,customer_id,user_id) VALUES ($1,$2,$3)', [workshop, customer, user]);
  const secret = 'synthetic-session-secret-over-32-characters';
  const sid = randomBytes(24).toString('base64url');
  await pool.query("INSERT INTO sessions (sid,sess,expire) VALUES ($1,$2,now()+interval '8 hours')",
    [sid, JSON.stringify({ userId: user, authenticatedUntil: Date.now() + 8 * 60 * 60 * 1000 })]);
  const signature = createHmac('sha256', secret).update(sid).digest('base64').replace(/=+$/, '');
  const cookie = `kotailor.sid=${encodeURIComponent(`s:${sid}.${signature}`)}`;
  const frames = (result, isExec) => isExec ? [
    { columns: [{ name: 'rowsAffected', typeOid: 20 }] }, { values: [String(result.rowCount ?? 0)] }, { complete: true },
  ] : [
    { columns: result.fields.map((field) => ({ name: field.name, typeOid: field.dataTypeID })) },
    ...result.rows.map((row) => ({ values: row.map((value) => {
      if (value === null) return null;
      if (typeof value === 'boolean') return value ? 't' : 'f';
      if (typeof value === 'object') return JSON.stringify(value);
      return String(value);
    }) })), { complete: true },
  ];
  const query = async (executor, descriptor) => executor.query({
    text: descriptor.query ?? descriptor.exec,
    values: (descriptor.parameters ?? []).map((parameter) => parameter.value), rowMode: 'array',
  });
  let transactions = 0;
  const options = convertV4MiniflareOptions({
    modules: [{ type: 'ESModule', path: 'worker/dist/index.mjs' },
      { type: 'CompiledWasm', path: 'worker/dist/query_compiler_fast_bg.wasm' }],
    compatibilityDate: '2026-12-17', compatibilityFlags: ['nodejs_compat'], cf: false,
    bindings: {
      ENVIRONMENT: 'production', FRONTEND_ORIGIN: 'https://tailor.kolectiv.com.do',
      GOOGLE_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
      GOOGLE_CLIENT_ID: 'synthetic', GOOGLE_CLIENT_SECRET: 'synthetic', SESSION_SECRET: secret,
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
              for (const frame of frames(result, Boolean(descriptor.exec))) {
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
        return new MiniflareResponse(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': 'prisma-postgres-1.0' } });
      }
      const form = await request.formData();
      const descriptor = JSON.parse(form.get('urn:prisma:query:descriptor'));
      const result = await query(pool, descriptor);
      return new Response(`${frames(result, Boolean(descriptor.exec)).map((frame) => JSON.stringify(frame)).join('\n')}\n`);
    },
  });
  options.telemetry = { enabled: false };
  worker = new Miniflare(options);
  const call = (path, method, data) => worker.dispatchFetch(`http://worker.local${path}`, {
    method, headers: { Cookie: cookie, Origin: 'https://tailor.kolectiv.com.do', 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const base = `/api/client/workshops/${workshop}`;
  const values = { waist: 70, hip: 90, totalLength: 100, kneeWidth: 40, hemWidth: 30, rise: 25 };
  const draft = `${base}/measurement-drafts/womens_trousers`;
  assert.equal((await call('/api/client/workshops', 'GET')).status, 200);
  assert.equal((await call(draft, 'PUT', { revision: 0, measurements: values })).status, 200);
  const submissions = await Promise.all([call(`${draft}/submit`, 'POST', { revision: 1, confirmed: true }),
    call(`${draft}/submit`, 'POST', { revision: 1, confirmed: true })]);
  assert.deepEqual(submissions.map((r) => r.status), [201, 201]);
  const receipts = await Promise.all(submissions.map((r) => r.json()));
  assert.deepEqual(receipts[0], receipts[1]);
  assert.equal((await call(`${base}/measurements`, 'GET')).status, 200);
  assert.equal((await call(`${base}/measurement-submissions/${receipts[0].id}`, 'GET')).status, 200);
  const appointments = `${base}/appointments`;
  assert.equal((await call(`${appointments}/options`, 'GET')).status, 200);
  const input = { requestId: randomUUID(), customerId: customer, orderId: null, responsibleId: user,
    kind: 'fitting', startsAt: '2031-02-01T04:00:00Z', endsAt: '2031-02-01T04:30:00Z' };
  const attempts = await Promise.all([call(appointments, 'POST', input), call(appointments, 'POST', input)]);
  assert.deepEqual(attempts.map((r) => r.status), [201, 201]);
  const appointmentsCreated = await Promise.all(attempts.map((r) => r.json()));
  assert.deepEqual(appointmentsCreated[0], appointmentsCreated[1]);
  const overlap = await call(appointments, 'POST', { ...input, requestId: randomUUID() });
  assert.equal(overlap.status, 409);
  assert.equal((await overlap.json()).message, 'Responsible is unavailable');
  const list = await call(`${appointments}?from=2031-02-01&to=2031-02-02`, 'GET');
  assert.equal(list.status, 200);
  assert.equal((await list.json()).appointments.length, 1);
  const appointment = `${appointments}/${appointmentsCreated[0].id}`;
  assert.equal((await call(appointment, 'PUT', { expectedVersion: 1, responsibleId: user,
    startsAt: '2031-02-01T05:00:00Z', endsAt: '2031-02-01T05:30:00Z' })).status, 200);
  assert.equal((await call(`${appointment}/cancel`, 'POST', { expectedVersion: 2 })).status, 201);
  assert(transactions >= 6);
  console.log('Workerd portal and appointments passed with intercepted Prisma transport and isolated PostgreSQL.');
} finally {
  if (worker) await worker.dispose();
  if (pool) await pool.end();
  if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
}

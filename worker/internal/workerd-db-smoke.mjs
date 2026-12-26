import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare, convertV4MiniflareOptions, WebSocketPair, Response as MiniflareResponse } from 'miniflare';
import pg from 'pg';

let container;
let pool;
let worker;
try {
  const existingDatabase = process.env.KOTAILOR_TEST_DATABASE;
  if (existingDatabase) {
    assert.match(existingDatabase, /^kotailor_invitation_test_[a-f0-9]{32}$/);
    pool = new pg.Pool({ database: existingDatabase, max: 12 });
  } else {
    container = execFileSync('docker', ['run', '--pull=never', '--rm', '-d', '--name',
      `kotailor-workerd-internal-${randomBytes(8).toString('hex')}`, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
      '-p', '127.0.0.1::5432', 'postgres:17-alpine'], { encoding: 'utf8' }).trim();
    const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
    pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
  }
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
  }
  assert(ready, 'Isolated PostgreSQL did not start');
  if (existingDatabase) {
    const existing = await pool.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f') LIMIT 1`);
    assert.equal(existing.rowCount, 0, 'The internal test database must be empty');
  }
  for (const migration of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '004_measurement_garments.sql',
    '005_garment_catalog.sql', '006_catalog_revision.sql', '009_administrator_invitations.sql', '010_customer_invitations.sql',
    '011_client_measurement_drafts.sql', '012_measurement_submissions.sql', '032_customer_address.sql', '034_catalog_laundry.sql',
    '036_worker_rate_limits.sql', '041_customer_invitation_revocation.sql', '042_customer_portal_suspension.sql',
    '043_customer_profile_revision.sql', '044_customer_email_changes.sql', '045_workshop_employees.sql',
    '047_invitation_delivery_and_revocation.sql', '048_workshop_audit_events.sql', '049_audit_tax_settings.sql']) {
    await pool.query(await readFile(`migrations/${migration}`, 'utf8'));
  }
  const user = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('synthetic','test@example.invalid','Synthetic') RETURNING id")).rows[0].id;
  const workshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Synthetic') RETURNING id")).rows[0].id;
  await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'staff')", [workshop, user]);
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
  const catalog = `/api/workshops/${workshop}/catalog`;
  const item = { name: 'Synthetic jacket', category: 'tailoring', basePriceCents: 12345,
    taxTreatment: 'exempt', measurementGarments: ['jackets'], instructions: '' };
  const createdItem = await call(catalog, 'POST', item);
  assert.equal(createdItem.status, 201);
  const itemId = (await createdItem.json()).id;
  assert.equal((await call(`${catalog}/${itemId}`, 'PATCH', { ...item, revision: 1 })).status, 200);
  const listed = await call(catalog, 'GET');
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).items[0].basePriceCents, 12345);
  const customers = `/api/workshops/${workshop}/customers`;
  const created = await call(customers, 'POST', { name: 'Synthetic Customer', phone: '8095550100',
    email: null, kind: 'person', documentKind: null, documentNumber: null, contactAuthorized: true });
  assert.equal(created.status, 201);
  const customer = (await created.json()).id;
  assert.equal((await call(`${customers}/${customer}`, 'GET')).status, 200);
  await pool.query("UPDATE workshop_memberships SET role='manager' WHERE workshop_id=$1 AND user_id=$2", [workshop, user]);
  const edited = await call(`${customers}/${customer}`, 'PUT', {
    name: 'Updated synthetic', phone: '8095550100', address: null, kind: 'person',
    documentKind: null, documentNumber: null, contactAuthorized: true, revision: 1,
  });
  assert.equal(edited.status, 200);
  const audit = await pool.query('SELECT actor_id, changed_fields FROM workshop_audit_events WHERE workshop_id=$1 AND entity_id=$2', [workshop, customer]);
  assert.deepEqual(audit.rows, [{ actor_id: user, changed_fields: ['name'] }]);
  const history = await call(`/api/workshops/${workshop}/audit-events`, 'GET');
  assert.equal(history.status, 200);
  assert.deepEqual((await history.json()).events.map((event) => event.action), ['customer.profile_updated']);
  const customerList = await call(`${customers}?search=Synthetic`, 'GET');
  assert.equal(customerList.status, 200);
  assert.equal((await customerList.json()).pagination.total, 1);
  const data = { garment: 'womens_trousers', confirmed: true, measurements:
    { waist: 70, hip: 90, totalLength: 100, kneeWidth: 40, hemWidth: 30, rise: 25 } };
  const path = `${customers}/${customer}/measurements`;
  const versions = await Promise.all([call(path, 'POST', data), call(path, 'POST', data)]);
  assert.deepEqual(versions.map((r) => r.status), [201, 201]);
  assert.deepEqual((await Promise.all(versions.map((r) => r.json()))).map((r) => r.version).sort(), [1, 2]);
  const listedVersions = await call(`${path}?page=1&pageSize=10`, 'GET');
  assert.equal(listedVersions.status, 200);
  assert.equal((await listedVersions.json()).pagination.total, 2);
  const earlier = await call(`${path}?before=2`, 'GET');
  assert.equal(earlier.status, 200);
  assert.equal((await earlier.json()).versions[0].version, 1);
  const submission = (await pool.query(`INSERT INTO client_measurement_submissions
    (workshop_id,customer_id,submitted_by,garment,draft_id,draft_revision,measurements)
    VALUES ($1,$2,$3,'womens_trousers',gen_random_uuid(),1,$4::jsonb) RETURNING id`,
  [workshop, customer, user, JSON.stringify(data.measurements)])).rows[0].id;
  const verify = `${customers}/${customer}/measurement-submissions/${submission}/verify`;
  const pending = await call(`${customers}/${customer}/measurement-submissions?garment=womens_trousers`, 'GET');
  assert.equal(pending.status, 200);
  assert.equal((await pending.json()).submission.id, submission);
  const verified = await Promise.all([call(verify, 'POST', data), call(verify, 'POST', data)]);
  assert.deepEqual(verified.map((r) => r.status), [201, 201]);
  const results = await Promise.all(verified.map((r) => r.json()));
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].version, 3);
  assert.equal((await call(verify, 'POST', { ...data, measurements: { ...data.measurements, waist: 71 } })).status, 409);
  assert(transactions >= 4);
  console.log('Workerd catalog/customer Prisma transport and transaction smoke passed against isolated PostgreSQL.');
} finally {
  if (worker) await worker.dispose();
  if (pool) await pool.end();
  if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
}

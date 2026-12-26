import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import pg from 'pg';

const name = `kotailor-auth-test-${randomBytes(8).toString('hex')}`;
let container;
let pool;
let worker;
try {
  const existingDatabase = process.env.KOTAILOR_TEST_DATABASE;
  if (existingDatabase) {
    assert.match(existingDatabase, /^kotailor_invitation_test_[a-f0-9]{32}$/);
    pool = new pg.Pool({ database: existingDatabase, max: 8 });
    const existing = await pool.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') LIMIT 1`);
    assert.equal(existing.rowCount, 0, 'The test database must be empty');
  } else {
    container = execFileSync('docker', [
      'run', '--pull=never', '--rm', '-d', '--name', name,
      '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-p', '127.0.0.1::5432', 'postgres:17-alpine',
    ], { encoding: 'utf8' }).trim();
    const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
    pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 8 });
  }
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
  }
  assert(ready, 'Isolated PostgreSQL did not start');
  for (const migration of ['001_identity.sql', '002_clients.sql', '009_administrator_invitations.sql',
    '010_customer_invitations.sql', '036_worker_rate_limits.sql', '041_customer_invitation_revocation.sql', '042_customer_portal_suspension.sql', '044_customer_email_changes.sql']) {
    await pool.query(await readFile(`migrations/${migration}`, 'utf8'));
  }

  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'synthetic-key', alg: 'RS256', use: 'sig' };
  let nonce = '';
  let challenge = '';
  let identity = { subject: 'synthetic-subject', email: 'person@example.invalid' };
  let databaseRequests = 0;
  const outboundHosts = [];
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
      SESSION_SECRET: 'synthetic-session-secret-over-32-characters',
      DATABASE_URL: 'postgres://synthetic:synthetic@db.prisma.io:5432/postgres?sslmode=require',
    },
    outboundService: async (request) => {
      const url = new URL(request.url);
      outboundHosts.push(url.hostname);
      if (url.hostname === 'oauth2.googleapis.com') {
        const body = new URLSearchParams(await request.text());
        const { createHash } = await import('node:crypto');
        assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), challenge);
        const idToken = await new SignJWT({
          email: identity.email, email_verified: true, name: 'Synthetic Person', nonce,
        }).setProtectedHeader({ alg: 'RS256', kid: 'synthetic-key' })
          .setIssuer('https://accounts.google.com').setAudience('synthetic-client')
          .setSubject(identity.subject).setIssuedAt().setExpirationTime('5m').sign(privateKey);
        return Response.json({ id_token: idToken });
      }
      if (url.hostname === 'www.googleapis.com') {
        return Response.json({ keys: [jwk] }, { headers: { 'cache-control': 'public, max-age=60' } });
      }
      assert.equal(url.hostname, 'db.prisma.io', 'Unexpected outbound request');
      databaseRequests++;
      const form = await request.formData();
      const descriptor = JSON.parse(form.get('urn:prisma:query:descriptor'));
      const result = await pool.query({
        text: descriptor.query ?? descriptor.exec,
        values: (descriptor.parameters ?? []).map((parameter) => parameter.value),
        rowMode: 'array',
      });
      const frames = descriptor.exec ? [
        { columns: [{ name: 'rowsAffected', typeOid: 20 }] },
        { values: [String(result.rowCount)] },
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
      return new Response(`${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`);
    },
  });
  options.telemetry = { enabled: false };
  worker = new Miniflare(options);
  const fetchWorker = (path, init = {}) => worker.dispatchFetch(`http://worker.local${path}`, {
    ...init, redirect: 'manual', headers: { ...init.headers, 'CF-Connecting-IP': '192.0.2.1' },
  });
  const getCookie = (response) => response.headers.get('set-cookie').split(';')[0];

  const deniedStart = await fetchWorker('/api/auth/google');
  assert.equal(deniedStart.status, 302);
  const deniedAuth = new URL(deniedStart.headers.get('location'));
  nonce = deniedAuth.searchParams.get('nonce');
  challenge = deniedAuth.searchParams.get('code_challenge');
  const deniedCookie = getCookie(deniedStart);
  const denied = await fetchWorker(`/api/auth/google/callback?state=${deniedAuth.searchParams.get('state')}&code=synthetic-code`,
    { headers: { Cookie: deniedCookie } });
  assert.equal(denied.headers.get('location'), 'https://tailor.kolectiv.com.do/?authError=no_workshop');
  assert.equal((await fetchWorker('/api/auth/me', { headers: { Cookie: deniedCookie } })).status, 401);
  const inserted = await pool.query("SELECT id FROM app_users WHERE google_subject = 'synthetic-subject'");
  const userId = inserted.rows[0].id;
  const workshop = await pool.query("INSERT INTO workshops (name) VALUES ('Synthetic workshop') RETURNING id");
  await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')",
    [workshop.rows[0].id, userId]);

  const start = await fetchWorker('/api/auth/google');
  assert.equal(start.status, 302);
  const auth = new URL(start.headers.get('location'));
  const state = auth.searchParams.get('state');
  nonce = auth.searchParams.get('nonce');
  challenge = auth.searchParams.get('code_challenge');
  const oldCookie = getCookie(start);
  const callbackPath = `/api/auth/google/callback?state=${state}&code=synthetic-code`;
  const [first, second] = await Promise.all([
    fetchWorker(callbackPath, { headers: { Cookie: oldCookie } }),
    fetchWorker(callbackPath, { headers: { Cookie: oldCookie } }),
  ]);
  const successful = [first, second].filter((response) =>
    response.headers.get('location') === 'https://tailor.kolectiv.com.do/inicio');
  assert.equal(successful.length, 1, `OAuth state must be consumed once under concurrency: ${
    [first, second].map((response) => `${response.status} ${response.headers.get('location')}`).join(', ')
  }; outbound hosts: ${outboundHosts.join(', ')}`);
  const authCookie = getCookie(successful[0]);
  assert.notEqual(authCookie, oldCookie);
  await pool.query('INSERT INTO platform_administrators (user_id) VALUES ($1)', [userId]);
  const invitation = await pool.query(
    `INSERT INTO administrator_invitations
      (token_hash, recipient_email, kind, created_by, issued_by_platform, expires_at)
     VALUES (repeat('x',64), 'person@example.invalid', 'workshop_creator', $1, true, now() + interval '1 day')
     RETURNING id`, [userId],
  );
  await pool.query('INSERT INTO workshop_creation_grants (user_id, invitation_id) VALUES ($1,$2)',
    [userId, invitation.rows[0].id]);

  const me = await fetchWorker('/api/auth/me', { headers: { Cookie: authCookie } });
  assert.equal(me.status, 200);
  const result = await me.json();
  assert.equal(result.user.email, 'person@example.invalid');
  assert.equal(result.workshops[0].role, 'owner');
  assert.equal(result.platformAdministrator, true);
  assert.equal(result.canCreateWorkshop, true);
  await pool.query('DELETE FROM workshop_creation_grants WHERE user_id = $1', [userId]);
  await pool.query('DELETE FROM platform_administrators WHERE user_id = $1', [userId]);
  await pool.query('DELETE FROM workshop_memberships WHERE workshop_id = $1 AND user_id = $2', [workshop.rows[0].id, userId]);
  assert.equal((await fetchWorker('/api/workshops/creation-permission', { headers: { Cookie: authCookie } })).status, 401);
  assert.equal((await fetchWorker(`/api/workshops/${workshop.rows[0].id}/customers`, { headers: { Cookie: authCookie } })).status, 401);
  const revoked = await fetchWorker('/api/auth/me', { headers: { Cookie: authCookie } });
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json()).message, 'no_workshop');
  assert.equal((await fetchWorker('/api/auth/me', { headers: { Cookie: authCookie } })).status, 401);
  await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')",
    [workshop.rows[0].id, userId]);
  const restart = await fetchWorker('/api/auth/google');
  const restartAuth = new URL(restart.headers.get('location'));
  nonce = restartAuth.searchParams.get('nonce');
  challenge = restartAuth.searchParams.get('code_challenge');
  const reauthenticated = await fetchWorker(`/api/auth/google/callback?state=${restartAuth.searchParams.get('state')}&code=synthetic-code`,
    { headers: { Cookie: getCookie(restart) } });
  const restoredCookie = getCookie(reauthenticated);
  const forbidden = await fetchWorker('/api/auth/logout', { method: 'POST',
    headers: { Cookie: restoredCookie, Origin: 'https://attacker.invalid' } });
  assert.equal(forbidden.status, 403);
  const logout = await fetchWorker('/api/auth/logout', { method: 'POST',
    headers: { Cookie: restoredCookie, Origin: 'https://tailor.kolectiv.com.do' } });
  assert.equal(logout.status, 204);
  assert.equal((await fetchWorker('/api/auth/me', { headers: { Cookie: restoredCookie } })).status, 401);

  identity = { subject: 'synthetic-customer', email: 'customer@example.invalid' };
  const client = await pool.query(
    `INSERT INTO app_users (google_subject,email,display_name) VALUES ($1,$2,'Synthetic Customer') RETURNING id`,
    [identity.subject, identity.email],
  );
  const customer = await pool.query(
    `INSERT INTO customers (workshop_id,name,phone,email,kind)
     VALUES ($1,'Synthetic Customer','8095550100',$2,'person') RETURNING id`,
    [workshop.rows[0].id, identity.email],
  );
  const uninvitedStart = await fetchWorker('/api/auth/google/client');
  const uninvitedAuth = new URL(uninvitedStart.headers.get('location'));
  nonce = uninvitedAuth.searchParams.get('nonce');
  challenge = uninvitedAuth.searchParams.get('code_challenge');
  const uninvitedCallback = await fetchWorker(
    `/api/auth/google/callback?state=${uninvitedAuth.searchParams.get('state')}&code=synthetic-code`,
    { headers: { Cookie: getCookie(uninvitedStart) } },
  );
  assert.equal(uninvitedCallback.headers.get('location'), 'https://tailor.kolectiv.com.do/portal?authError=no_workshop');
  assert.equal(Number((await pool.query('SELECT count(*) FROM customer_account_links WHERE user_id = $1',
    [client.rows[0].id])).rows[0].count), 0);
  assert.equal(Number((await pool.query('SELECT count(*) FROM workshop_memberships WHERE user_id = $1',
    [client.rows[0].id])).rows[0].count), 0);
  await pool.query('INSERT INTO customer_account_links (workshop_id,customer_id,user_id) VALUES ($1,$2,$3)',
    [workshop.rows[0].id, customer.rows[0].id, client.rows[0].id]);
  const clientStart = await fetchWorker('/api/auth/google/client');
  const clientAuth = new URL(clientStart.headers.get('location'));
  nonce = clientAuth.searchParams.get('nonce');
  challenge = clientAuth.searchParams.get('code_challenge');
  const clientCallback = await fetchWorker(
    `/api/auth/google/callback?state=${clientAuth.searchParams.get('state')}&code=synthetic-code`,
    { headers: { Cookie: getCookie(clientStart) } },
  );
  assert.equal(clientCallback.headers.get('location'), 'https://tailor.kolectiv.com.do/portal/inicio');
  const clientCookie = getCookie(clientCallback);
  const clientMe = await fetchWorker('/api/auth/me', { headers: { Cookie: clientCookie } });
  assert.equal(clientMe.status, 200);
  assert.deepEqual((await clientMe.json()).workshops, []);
  const portal = await fetchWorker('/api/client/workshops', { headers: { Cookie: clientCookie } });
  assert.equal(portal.status, 200);
  assert.deepEqual((await portal.json()).workshops, [{ id: workshop.rows[0].id, name: 'Synthetic workshop' }]);
  assert.equal((await fetchWorker(`/api/workshops/${workshop.rows[0].id}/customers`,
    { headers: { Cookie: clientCookie } })).status, 401);
  await pool.query('DELETE FROM customer_account_links WHERE customer_id = $1', [customer.rows[0].id]);
  assert.equal((await fetchWorker('/api/client/workshops', { headers: { Cookie: clientCookie } })).status, 401);
  assert.equal((await fetchWorker('/api/auth/me', { headers: { Cookie: clientCookie } })).status, 401);
  const emailToken = randomBytes(32).toString('base64url');
  identity = { subject: 'synthetic-new-customer', email: 'new-customer@example.invalid' };
  await pool.query(`INSERT INTO customer_email_changes
    (customer_id,workshop_id,requested_by,previous_email,new_email,token_hash)
    VALUES ($1,$2,$3,$4,$5,$6)`, [customer.rows[0].id, workshop.rows[0].id, userId,
    'customer@example.invalid', identity.email, createHash('sha256').update(emailToken).digest('hex')]);
  const staged = await fetchWorker('/api/invitations/stage', {
    method: 'POST', headers: { Origin: 'https://tailor.kolectiv.com.do', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: emailToken }),
  });
  assert.equal(staged.status, 201);
  const changeStart = await fetchWorker('/api/auth/google/client', { headers: { Cookie: getCookie(staged) } });
  const changeAuth = new URL(changeStart.headers.get('location'));
  nonce = changeAuth.searchParams.get('nonce');
  challenge = changeAuth.searchParams.get('code_challenge');
  const changeCallback = await fetchWorker(
    `/api/auth/google/callback?state=${changeAuth.searchParams.get('state')}&code=synthetic-code`,
    { headers: { Cookie: getCookie(changeStart) } },
  );
  assert.equal(changeCallback.headers.get('location'), 'https://tailor.kolectiv.com.do/invitacion');
  const changeCookie = getCookie(changeCallback);
  assert.equal((await fetchWorker('/api/auth/me', { headers: { Cookie: changeCookie } })).status, 200);
  const pending = await fetchWorker('/api/invitations/pending', { headers: { Cookie: changeCookie } });
  assert.equal(pending.status, 200);
  assert.equal((await pending.json()).kind, 'customer_email_change');
  assert.equal((await fetchWorker('/api/client/workshops', { headers: { Cookie: changeCookie } })).status, 401);
  assert(databaseRequests >= 10);
  console.log('Worker auth integration passed against isolated PostgreSQL with intercepted synthetic OAuth and Prisma transport.');
} finally {
  if (worker) await worker.dispose();
  if (pool) await pool.end();
  if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
}

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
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
  container = execFileSync('docker', [
    'run', '--pull=never', '--rm', '-d', '--name', name,
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-p', '127.0.0.1::5432', 'postgres:17-alpine',
  ], { encoding: 'utf8' }).trim();
  const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
  pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 8 });
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
  }
  assert(ready, 'Isolated PostgreSQL did not start');
  for (const migration of ['001_identity.sql', '009_administrator_invitations.sql', '036_worker_rate_limits.sql']) {
    await pool.query(await readFile(`migrations/${migration}`, 'utf8'));
  }

  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'synthetic-key', alg: 'RS256', use: 'sig' };
  let nonce = '';
  let challenge = '';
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
          email: 'person@example.invalid', email_verified: true, name: 'Synthetic Person', nonce,
        }).setProtectedHeader({ alg: 'RS256', kid: 'synthetic-key' })
          .setIssuer('https://accounts.google.com').setAudience('synthetic-client')
          .setSubject('synthetic-subject').setIssuedAt().setExpirationTime('5m').sign(privateKey);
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
  const inserted = await pool.query("SELECT id FROM app_users WHERE google_subject = 'synthetic-subject'");
  const userId = inserted.rows[0].id;
  const workshop = await pool.query("INSERT INTO workshops (name) VALUES ('Synthetic workshop') RETURNING id");
  await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')",
    [workshop.rows[0].id, userId]);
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
  const forbidden = await fetchWorker('/api/auth/logout', { method: 'POST',
    headers: { Cookie: authCookie, Origin: 'https://attacker.invalid' } });
  assert.equal(forbidden.status, 403);
  const logout = await fetchWorker('/api/auth/logout', { method: 'POST',
    headers: { Cookie: authCookie, Origin: 'https://tailor.kolectiv.com.do' } });
  assert.equal(logout.status, 204);
  assert.equal((await fetchWorker('/api/auth/me', { headers: { Cookie: authCookie } })).status, 401);
  assert(databaseRequests >= 10);
  console.log('Worker auth integration passed against isolated PostgreSQL with intercepted synthetic OAuth and Prisma transport.');
} finally {
  if (worker) await worker.dispose();
  if (pool) await pool.end();
  if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import pg from 'pg';

let container;
let pool;
const workers = [];
let refresh;
try {
  container = execFileSync('docker', ['run', '--pull=never', '--rm', '-d', '--name',
    `kotailor-workerd-protections-${randomBytes(8).toString('hex')}`, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
    '-p', '127.0.0.1::5432', 'postgres:17-alpine'], { encoding: 'utf8' }).trim();
  const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
  pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 24 });
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
  }
  assert(ready, 'Isolated PostgreSQL did not start');
  for (const file of ['001_identity.sql', '036_worker_rate_limits.sql']) {
    await pool.query(await readFile(`migrations/${file}`, 'utf8'));
  }
  const secret = 'synthetic-session-secret-over-32-characters';
  let failDatabase = false;
  let healthProbes = 0;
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
      if (failDatabase) return new Response('synthetic-sensitive-error', { status: 503 });
      const form = await request.formData();
      const descriptor = JSON.parse(form.get('urn:prisma:query:descriptor'));
      if (descriptor.query.trim() === 'SELECT 1') healthProbes++;
      const result = await pool.query({
        text: descriptor.query, values: (descriptor.parameters ?? []).map(({ value }) => value), rowMode: 'array',
      });
      const frames = [
        { columns: result.fields.map((field) => ({ name: field.name, typeOid: field.dataTypeID })) },
        ...result.rows.map((row) => ({ values: row.map((value) =>
          value === null ? null : typeof value === 'boolean' ? value ? 't' : 'f' : String(value)) })),
        { complete: true },
      ];
      return new Response(`${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`);
    },
  });
  options.telemetry = { enabled: false };
  workers.push(new Miniflare(options), new Miniflare(options));
  const call = (path = '/', index = 0, init = {}) => workers[index].dispatchFetch(`http://worker.local${path}`, {
    ...init, redirect: 'manual', headers: {
      'CF-Connecting-IP': '192.0.2.1', Origin: 'https://tailor.kolectiv.com.do', ...init.headers,
    },
  });
  await Promise.all(workers.map((worker) => worker.ready));
  const responses = [];
  for (let i = 0; i < 11; i++) {
    responses.push(...await Promise.all(Array.from({ length: 10 }, (_, j) => call(`/?n=${i * 10 + j}`, j % 2))));
  }
  responses.push(...await Promise.all(Array.from({ length: 20 }, (_, j) => call('/', j % 2))));
  assert.equal(responses.filter(({ status }) => status === 200).length, 120);
  const blocked = responses.filter(({ status }) => status === 429);
  assert.equal(blocked.length, 10, 'Concurrent isolates must share one atomic quota');
  assert(blocked.every((response) => Number(response.headers.get('retry-after')) > 0));
  const lastAllowed = responses.filter(({ status }) => status === 200).map((response) =>
    Number(response.headers.get('x-ratelimit-remaining')));
  assert.deepEqual(lastAllowed.sort((a, b) => a - b), Array.from({ length: 120 }, (_, i) => i));
  const bucket = createHmac('sha256', secret).update(['rate:v1', 'GET /', '192.0.2.1'].join('\0')).digest('hex');
  const blockUntil = (await pool.query('SELECT blocked_until FROM worker_rate_limits WHERE bucket=$1', [bucket])).rows[0].blocked_until;
  assert.equal((await call('/', 1, { method: 'HEAD', headers: { 'X-Forwarded-For': '198.51.100.1' } })).status, 429);
  assert.deepEqual((await pool.query('SELECT blocked_until FROM worker_rate_limits WHERE bucket=$1', [bucket])).rows[0].blocked_until, blockUntil);
  assert.equal((await call('/', 1, { headers: { 'CF-Connecting-IP': '198.51.100.1' } })).status, 200);
  assert.equal((await call('/health', 1)).status, 200);
  await pool.query(`UPDATE worker_rate_limits SET blocked_until=now()-interval '1 second',
    window_expires_at=now()-interval '1 second',hit_expiries=ARRAY[now()-interval '1 second'],
    expires_at=now()-interval '1 second' WHERE bucket=$1`, [bucket]);
  assert.equal((await call('/')).status, 200);
  await pool.query(`UPDATE worker_rate_limits SET blocked_until=NULL,window_expires_at=now()-interval '1 second',
    hit_expiries=array_fill(now()+interval '60 seconds',ARRAY[120]) WHERE bucket=$1`, [bucket]);
  assert.equal((await call('/')).status, 429, 'A window boundary must not discard live sliding-window hits');
  const sensitive = [];
  for (let i = 0; i < 16; i++) sensitive.push(await call('/api/invitations/stage', i % 2, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  }));
  assert.equal(sensitive.filter(({ status }) => status === 400).length, 15);
  assert.equal(sensitive[15].status, 429);

  await pool.query(`INSERT INTO sessions (sid,sess,expire)
    SELECT 'expired-'||n,'{}',now()-interval '1 hour' FROM generate_series(1,10005) n`);
  await pool.query(`INSERT INTO sessions (sid,sess,expire) VALUES
    ('active','{}',now()+interval '1 hour'),('refreshing','{}',now()-interval '1 hour')`);
  await pool.query(`INSERT INTO worker_rate_limits (bucket,hit_expiries,window_expires_at,expires_at)
    SELECT md5('expired-'||n)||md5('bucket-'||n),'{}',now()-interval '1 hour',now()-interval '1 hour'
    FROM generate_series(1,1005) n`);
  refresh = await pool.connect();
  await refresh.query('BEGIN');
  await refresh.query("UPDATE sessions SET expire=now()+interval '1 hour' WHERE sid='refreshing'");
  const scheduled = await workers[0].getWorker();
  const firstCleanup = await scheduled.scheduled({ cron: '*/15 * * * *' });
  assert.equal(firstCleanup.outcome, 'ok');
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM sessions WHERE sid LIKE 'expired-%'")).rows[0].count, 5);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM worker_rate_limits WHERE expires_at<now()')).rows[0].count, 0);
  await refresh.query('COMMIT');
  refresh.release();
  refresh = undefined;
  const cleanupResults = await Promise.all(workers.map(async (worker) => (await worker.getWorker()).scheduled({ cron: '*/15 * * * *' })));
  assert(cleanupResults.every(({ outcome }) => outcome === 'ok'));
  assert.deepEqual((await pool.query('SELECT sid FROM sessions ORDER BY sid')).rows.map(({ sid }) => sid), ['active', 'refreshing']);
  assert((await pool.query('SELECT count(*)::int AS count FROM worker_rate_limits')).rows[0].count > 0);
  const probesBeforeFailure = healthProbes;
  failDatabase = true;
  const unavailable = await call('/health');
  assert.equal(unavailable.status, 503);
  assert.equal(healthProbes, probesBeforeFailure);
  assert.equal(await unavailable.text(), '{"statusCode":503,"message":"Request protection temporarily unavailable"}');
  console.log('Workerd shared throttling, exact limits, concurrency, sliding expiry, bounded cron cleanup and session-refresh safety passed.');
} finally {
  if (refresh) { await refresh.query('ROLLBACK'); refresh.release(); }
  for (const worker of workers) await worker.dispose();
  if (pool) await pool.end();
  if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
}

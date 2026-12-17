import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

let requests = 0;
let failDatabase = false;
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
    DATABASE_URL: 'postgres://synthetic:synthetic@db.prisma.io:5432/postgres?sslmode=require',
    SESSION_SECRET: 'synthetic-session-secret-over-32-characters',
  },
  outboundService: async (request) => {
    assert.equal(request.method, 'POST');
    const form = await request.formData();
    const descriptor = JSON.parse(form.get('urn:prisma:query:descriptor'));
    if (descriptor.query.includes('consume_worker_rate_limit')) {
      const frames = [
        { columns: [{ name: 'hits', typeOid: 23 }, { name: 'reset', typeOid: 23 },
          { name: 'blocked', typeOid: 16 }, { name: 'retry', typeOid: 23 }] },
        { values: ['1', '60', 'f', '0'] }, { complete: true },
      ];
      return new Response(`${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`);
    }
    requests++;
    assert.match(descriptor.query, /SELECT 1/);
    if (failDatabase) return new Response('synthetic failure', { status: 503 });
    const frames = [
      { columns: [{ name: '?column?', typeOid: 23 }] },
      { values: ['1'] },
      { complete: true },
    ];
    return new Response(`${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`);
  },
});
options.telemetry = { enabled: false };
const worker = new Miniflare(options);

try {
  const healthy = await worker.dispatchFetch('http://worker.local/health', {
    headers: { Origin: 'https://tailor.kolectiv.com.do', 'CF-Connecting-IP': '192.0.2.1' },
  });
  assert.equal(healthy.status, 200);
  assert.equal(healthy.headers.get('access-control-allow-origin'), 'https://tailor.kolectiv.com.do');
  assert.equal(healthy.headers.get('access-control-allow-credentials'), 'true');
  assert.deepEqual(await healthy.json(), { status: 'ok', databaseUrlConfigured: true, database: 'ok' });
  assert.equal(requests, 1);

  failDatabase = true;
  const unhealthy = await worker.dispatchFetch('http://worker.local/health', { headers: { 'CF-Connecting-IP': '192.0.2.1' } });
  assert.equal(unhealthy.status, 503);
  assert.deepEqual(await unhealthy.json(), {
    status: 'unavailable',
    databaseUrlConfigured: true,
    database: 'unavailable',
  });
  assert.equal(requests, 2);

  const preflight = await worker.dispatchFetch('http://worker.local/health', {
    method: 'OPTIONS',
    headers: { Origin: 'https://attacker.invalid' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  assert.equal(requests, 2);
  console.log('Worker smoke test passed with intercepted synthetic Prisma Postgres responses.');
} finally {
  await worker.dispose();
}

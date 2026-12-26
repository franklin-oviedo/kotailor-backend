import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Miniflare, convertV4MiniflareOptions, WebSocketPair, Response as MiniflareResponse } from 'miniflare';
import pg from 'pg';
import { buildWorker } from '../build.mjs';

let container;
let pool;
let worker;
let directory;
let releaseProvider;
try {
  container = execFileSync('docker', ['run', '--pull=never', '--rm', '-d', '--name',
    `kotailor-workerd-calendar-${randomBytes(8).toString('hex')}`, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
    '-p', '127.0.0.1::5432', 'postgres:17-alpine'], { encoding: 'utf8' }).trim();
  const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
  pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
  }
  assert(ready, 'Isolated PostgreSQL did not start');
  for (const file of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '004_measurement_garments.sql',
    '005_garment_catalog.sql', '006_catalog_revision.sql', '007_orders.sql', '010_customer_invitations.sql', '015_appointments.sql',
    '016_appointment_operations.sql', '017_calendar_connections.sql', '018_calendar_connection_epoch.sql',
    '019_calendar_selection.sql', '020_calendar_sync_retry.sql', '021_calendar_move.sql',
    '022_calendar_reconciliation.sql', '023_calendar_move_retry.sql', '036_worker_rate_limits.sql',
    '037_zoho_mail_tokens.sql', '041_customer_invitation_revocation.sql', '042_customer_portal_suspension.sql']) {
    await pool.query(await readFile(`migrations/${file}`, 'utf8'));
  }
  const user = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('synthetic','test@example.invalid','Synthetic') RETURNING id")).rows[0].id;
  const workshop = (await pool.query("INSERT INTO workshops (name) VALUES ('Synthetic') RETURNING id")).rows[0].id;
  const foreign = (await pool.query("INSERT INTO workshops (name) VALUES ('Foreign synthetic') RETURNING id")).rows[0].id;
  await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')", [workshop, user]);
  const customer = (await pool.query("INSERT INTO customers (workshop_id,name,phone,kind) VALUES ($1,'Synthetic','8095550100','person') RETURNING id", [workshop])).rows[0].id;
  const secret = 'synthetic-session-secret-over-32-characters';
  const key = Buffer.alloc(32, 7);
  const sessions = [randomBytes(24).toString('base64url'), randomBytes(24).toString('base64url')];
  for (const sid of sessions) await pool.query("INSERT INTO sessions (sid,sess,expire) VALUES ($1,$2,now()+interval '8 hours')",
    [sid, JSON.stringify({ userId: user, authenticatedUntil: Date.now() + 8 * 60 * 60 * 1000 })]);
  const cookie = (sid) => {
    const signature = createHmac('sha256', secret).update(sid).digest('base64').replace(/=+$/, '');
    return `kotailor.sid=${encodeURIComponent(`s:${sid}.${signature}`)}`;
  };
  const pair = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(pair.publicKey), alg: 'RS256', kid: 'synthetic' };
  const scopes = 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly';
  let oauthNonce;
  let invalidIdentity = false;
  let googleSubject = 'synthetic-calendar';
  let tokenExchanges = 0;
  let providerStarted;
  let providerBarrier;
  let eventFailure = false;
  const events = new Map();
  const writes = [];
  let mailTokens = 0;
  let mailFailure = false;
  let mailConfirmationFailure = false;
  const mailMessages = [];
  const google = async (request) => {
    const url = new URL(request.url);
    if (url.href === 'https://accounts.zoho.com/oauth/v2/token') {
      mailTokens++;
      const body = new URLSearchParams(await request.text());
      assert.equal(body.get('refresh_token'), 'synthetic-mail-refresh');
      return Response.json({ access_token: 'synthetic-mail-access', expires_in: 3600 });
    }
    if (url.href === 'https://mail.zoho.com/api/accounts/12345/messages') {
      assert.equal(request.headers.get('authorization'), 'Zoho-oauthtoken synthetic-mail-access');
      if (mailFailure) return Response.json({ status: { code: mailFailure } }, { status: mailFailure });
      const message = await request.json();
      if (mailConfirmationFailure && message.toAddress === 'person@example.invalid') {
        return Response.json({ status: { code: 503 } }, { status: 503 });
      }
      mailMessages.push(message);
      return Response.json({ status: { code: 200 } });
    }
    if (url.href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    if (url.href === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(await request.text());
      assert.equal(body.get('client_id'), 'synthetic');
      if (body.get('grant_type') === 'refresh_token') {
        assert.equal(body.get('refresh_token'), 'synthetic-refresh');
        return Response.json({ access_token: 'synthetic-access', token_type: 'Bearer' });
      }
      tokenExchanges++;
      assert(body.get('code_verifier'));
      assert.equal(body.get('redirect_uri'), 'https://tailor-api.kolectiv.com.do/api/calendar/google/callback');
      if (providerBarrier) { providerStarted(); await providerBarrier; providerBarrier = undefined; }
      const idToken = await new SignJWT({ nonce: invalidIdentity ? 'wrong-nonce' : oauthNonce, email: 'calendar@example.invalid', email_verified: true })
        .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer('https://accounts.google.com')
        .setAudience('synthetic').setSubject(googleSubject).setIssuedAt().setExpirationTime('5m').sign(pair.privateKey);
      return Response.json({ id_token: idToken, refresh_token: 'synthetic-refresh', scope: scopes });
    }
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.equal(request.headers.get('authorization'), 'Bearer synthetic-access');
    const base = '/calendar/v3/users/me/calendarList';
    if (url.pathname === base) {
      assert.equal(url.searchParams.get('minAccessRole'), 'writer');
      return Response.json({ kind: 'calendar#calendarList', items: [
        { id: 'first@example.invalid', summary: 'Synthetic calendar', accessRole: 'owner', primary: true },
        { id: 'read-only', summary: 'Read only', accessRole: 'reader' },
      ], nextPageToken: 'next-page' });
    }
    if (url.pathname.startsWith(`${base}/`)) {
      const id = decodeURIComponent(url.pathname.slice(base.length + 1));
      return Response.json({ kind: 'calendar#calendarListEntry', id, accessRole: id === 'read-only' ? 'reader' : 'writer' });
    }
    if (eventFailure) return Response.json({ error: { message: 'Synthetic unavailable' } }, { status: 503 });
    const target = url.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
    assert(target, 'Unexpected synthetic Google request');
    const calendar = decodeURIComponent(target[1]);
    const eventId = target[2];
    const name = `${calendar}:${eventId}`;
    if (request.method === 'GET') return events.has(name)
      ? Response.json(events.get(name)) : Response.json({ error: {} }, { status: 404 });
    if (request.method === 'DELETE') {
      assert.equal(request.headers.get('if-match'), events.get(name)?.etag);
      events.delete(name);
      writes.push('delete');
      return new Response(null, { status: 204 });
    }
    const body = await request.json();
    const id = eventId ?? body.id;
    if (request.method === 'PATCH') assert.equal(request.headers.get('if-match'), events.get(name)?.etag);
    const saved = { ...body, kind: 'calendar#event', id, status: 'confirmed', etag: `"synthetic-${writes.length}"` };
    events.set(`${calendar}:${id}`, saved);
    writes.push(request.method);
    return Response.json(saved, { status: request.method === 'POST' ? 201 : 200 });
  };
  const frames = (result, isExec) => isExec ? [
    { columns: [{ name: 'rowsAffected', typeOid: 20 }] }, { values: [String(result.rowCount ?? 0)] }, { complete: true },
  ] : [
    { columns: result.fields.map((field) => ({ name: field.name, typeOid: field.dataTypeID })) },
    ...result.rows.map((row) => ({ values: row.map((value) => {
      if (value === null) return null;
      if (value instanceof Date) return value.toISOString();
      if (Buffer.isBuffer(value)) return value.toString('base64');
      if (typeof value === 'boolean') return value ? 't' : 'f';
      if (typeof value === 'object') return JSON.stringify(value);
      return String(value);
    }) })), { complete: true },
  ];
  const hydrate = async (descriptor, parameters) => {
    const indexes = { text: 0, binary: 0 };
    for (const parameter of descriptor.parameters ?? []) {
      if (!Object.hasOwn(parameter, 'byteSize')) {
        if (parameter.type === 'binary' && parameter.value !== null) parameter.value = Buffer.from(parameter.value, 'base64');
        continue;
      }
      const value = parameters[parameter.type][indexes[parameter.type]++];
      assert.notEqual(value, undefined, 'Missing extended Prisma parameter');
      parameter.value = value instanceof Blob ? Buffer.from(await value.arrayBuffer()) : value;
    }
    return descriptor;
  };
  const query = (client, descriptor) => client.query({
    text: descriptor.query ?? descriptor.exec, values: (descriptor.parameters ?? []).map(({ value }) => value), rowMode: 'array',
  });
  directory = await mkdtemp(join(tmpdir(), 'kotailor-calendar-smoke-'));
  await buildWorker('worker/calendar/testing-entry.ts', join(directory, 'index.mjs'));
  const options = convertV4MiniflareOptions({
    modulesRoot: directory,
    modules: [{ type: 'ESModule', path: join(directory, 'index.mjs') },
      { type: 'CompiledWasm', path: join(directory, 'query_compiler_fast_bg.wasm') }],
    compatibilityDate: '2026-12-17', compatibilityFlags: ['nodejs_compat'], cf: false,
    bindings: {
      ENVIRONMENT: 'test', FRONTEND_ORIGIN: 'https://tailor.kolectiv.com.do',
      GOOGLE_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
      GOOGLE_CALENDAR_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/calendar/google/callback',
      CALENDAR_TOKEN_KEY: key.toString('base64url'),
      GOOGLE_CLIENT_ID: 'synthetic', GOOGLE_CLIENT_SECRET: 'synthetic', SESSION_SECRET: secret,
      DATABASE_URL: 'postgres://synthetic:synthetic@db.prisma.io:5432/postgres?sslmode=require',
      ZOHO_ACCOUNTS_DOMAIN: 'https://accounts.zoho.com', ZOHO_API_DOMAIN: 'https://mail.zoho.com',
      ZOHO_MAIL_ACCOUNT_ID: '12345', ZOHO_MAIL_FROM: 'sender@example.invalid',
      ZOHO_MAIL_CONFIRMATION_FROM: 'noreply@example.invalid',
      ZOHO_MAIL_TO: 'recipient@example.invalid', ZOHO_MAIL_CACHE_KEY: key.toString('base64url'),
      ZOHO_CLIENT_ID: 'synthetic-mail-client', ZOHO_CLIENT_SECRET: 'synthetic-mail-secret',
      ZOHO_REFRESH_TOKEN: 'synthetic-mail-refresh',
    },
    outboundService: async (request) => {
      if (new URL(request.url).hostname !== 'db.prisma.io') return google(request);
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        const form = await request.formData();
        const descriptor = await hydrate(JSON.parse(form.get('urn:prisma:query:descriptor')), {
          text: form.getAll('urn:prisma:query:param:text'), binary: form.getAll('urn:prisma:query:param:binary'),
        });
        const result = await query(pool, descriptor);
        return new Response(`${frames(result, Boolean(descriptor.exec)).map((frame) => JSON.stringify(frame)).join('\n')}\n`);
      }
      const pair = new WebSocketPair();
      const socket = pair[1];
      socket.accept();
      const client = await pool.connect();
      let authenticated = false;
      let urn;
      let descriptor;
      let parameters = { text: [], binary: [] };
      let expected = 0;
      let pending = Promise.resolve();
      socket.addEventListener('message', (event) => {
        if (!authenticated) { authenticated = true; return; }
        if (!urn) { urn = event.data; return; }
        const kind = urn;
        urn = undefined;
        if (kind === 'urn:prisma:query:descriptor') {
          descriptor = JSON.parse(event.data);
          expected = (descriptor.parameters ?? []).filter((p) => Object.hasOwn(p, 'byteSize')).length;
          parameters = { text: [], binary: [] };
        } else {
          assert(['urn:prisma:query:param:text', 'urn:prisma:query:param:binary'].includes(kind));
          const type = kind.endsWith(':binary') ? 'binary' : 'text';
          parameters[type].push(type === 'binary' ? Buffer.from(event.data) : event.data);
        }
        if (descriptor && parameters.text.length + parameters.binary.length === expected) {
          const current = descriptor;
          const currentParameters = parameters;
          descriptor = undefined;
          pending = pending.then(async () => {
            try {
              const result = await query(client, await hydrate(current, currentParameters));
              for (const frame of frames(result, Boolean(current.exec))) {
                socket.send(`urn:prisma:query:result:${frame.columns ? 'description' : frame.values ? 'datarow' : 'complete'}`);
                socket.send(JSON.stringify(frame));
              }
            } catch (error) {
              socket.send('urn:prisma:query:result:error');
              socket.send(JSON.stringify({ error: { message: 'Synthetic PostgreSQL query failed', code: error.code } }));
            }
          });
        }
      });
      socket.addEventListener('close', () => { void pending.finally(() => client.release(true)); });
      return new MiniflareResponse(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': 'prisma-postgres-1.0' } });
    },
  });
  options.telemetry = { enabled: false };
  worker = new Miniflare(options);
  const call = (path, method = 'GET', data, sid = sessions[0], origin = 'https://tailor.kolectiv.com.do') =>
    worker.dispatchFetch(`https://tailor-api.kolectiv.com.do${path}`, {
      method, redirect: 'manual', headers: { ...(sid && { Cookie: cookie(sid) }), Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
  const expectStatus = async (response, status) => {
    assert.equal(response.status, status, await response.clone().text());
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response;
  };
  const accessRequest = { kind: 'access', workshopName: 'Taller de prueba', contactName: 'Persona Prueba',
    email: 'person@example.invalid', phone: '809-555-0101', address: 'Calle de prueba 1' };
  const informationRequest = { kind: 'information', contactName: 'Persona Prueba',
    email: 'person@example.invalid', phone: '809-555-0101', message: 'Deseo información' };
  await expectStatus(await call('/api/public/requests', 'POST', accessRequest, '', 'https://attacker.invalid'), 403);
  await expectStatus(await call('/api/public/requests', 'POST', { ...informationRequest, phone: '' }, ''), 400);
  const mailResponses = await Promise.all([
    call('/api/public/requests', 'POST', accessRequest, ''),
    call('/api/public/requests', 'POST', informationRequest, ''),
  ]);
  for (const response of mailResponses) {
    await expectStatus(response, 201);
    assert.deepEqual(await response.json(), { sent: true, confirmationSent: true });
  }
  assert.equal(mailTokens, 1, 'Concurrent requests must share one OAuth refresh');
  assert.equal(mailMessages.length, 4);
  assert(mailMessages.every((message) => message.mailFormat === 'html'));
  assert(mailMessages.filter((message) => message.toAddress === 'person@example.invalid')
    .every((message) => message.subject === 'Hemos recibido tu solicitud | KOTAILOR'));
  assert(mailMessages.filter((message) => message.toAddress === 'recipient@example.invalid')
    .every((message) => message.subject === 'Nueva solicitud de KOTAILOR | Persona Prueba'));
  assert(mailMessages.some((message) => message.content.includes(accessRequest.address)));
  assert(mailMessages.some((message) => message.content.includes(informationRequest.message)));
  assert.equal(mailMessages.filter((message) => message.toAddress === 'person@example.invalid').length, 2);
  assert(mailMessages.filter((message) => message.toAddress === 'person@example.invalid')
    .every((message) => message.fromAddress === 'noreply@example.invalid' &&
      message.content.includes('Plataforma de gestión para sastrerías') && !message.attachments));
  mailConfirmationFailure = true;
  const partial = await expectStatus(await call('/api/public/requests', 'POST', informationRequest, ''), 202);
  assert.deepEqual(await partial.json(), { sent: true, confirmationSent: false });
  mailConfirmationFailure = false;
  const cachedMailToken = (await pool.query('SELECT encrypted_token FROM zoho_mail_tokens')).rows[0].encrypted_token;
  assert(!cachedMailToken.includes(Buffer.from('synthetic-mail-access')));
  mailFailure = 503;
  await expectStatus(await call('/api/public/requests', 'POST', informationRequest, ''), 503);
  mailFailure = 401;
  await expectStatus(await call('/api/public/requests', 'POST', informationRequest, ''), 503);
  mailFailure = false;
  await expectStatus(await call('/api/public/requests', 'POST', informationRequest, ''), 201);
  assert.equal(mailTokens, 2, 'An invalidated access token must be refreshed');
  const root = `/api/workshops/${workshop}/calendar`;
  const callback = (state, extra = 'code=synthetic-code') => `/api/calendar/google/callback?state=${state}&${extra}`;
  const begin = async () => {
    const response = await expectStatus(await call(`${root}/authorization`, 'POST'), 201);
    const url = new URL((await response.json()).url);
    oauthNonce = url.searchParams.get('nonce');
    assert.equal(url.searchParams.get('access_type'), 'offline');
    return url.searchParams.get('state');
  };
  await expectStatus(await call(root, 'GET', undefined, ''), 401);
  await expectStatus(await call(`/api/workshops/${foreign}/calendar`), 404);
  await expectStatus(await call(`${root}/authorization`, 'POST', undefined, sessions[0], 'https://attacker.invalid'), 403);
  await pool.query("UPDATE workshop_memberships SET role='staff' WHERE workshop_id=$1", [workshop]);
  await expectStatus(await call(`${root}/authorization`, 'POST'), 404);
  await pool.query("UPDATE workshop_memberships SET role='owner' WHERE workshop_id=$1", [workshop]);
  assert.deepEqual(await (await expectStatus(await call(root), 200)).json(), { connected: false, email: null });
  await expectStatus(await call(`${root}/selection`), 409);

  const state = await begin();
  const flow = (await pool.query('SELECT * FROM calendar_authorization_flows WHERE state_hash=$1', [createHash('sha256').update(state).digest('hex')])).rows[0];
  assert.equal(flow.session_hash, createHash('sha256').update(sessions[0]).digest('hex'));
  await expectStatus(await call(callback(state), 'GET', undefined, sessions[1]), 401);
  await expectStatus(await call(`${callback(state)}&state=duplicate`), 401);
  const completed = await expectStatus(await call(callback(state)), 302);
  assert.equal(completed.headers.get('location'), 'https://tailor.kolectiv.com.do/agenda/calendar?calendar=connected');
  assert.equal(completed.headers.get('referrer-policy'), 'no-referrer');
  await expectStatus(await call(callback(state)), 401);
  assert.equal(tokenExchanges, 1);
  const encrypted = (await pool.query('SELECT encrypted_refresh_token AS token FROM workshop_calendar_connections WHERE workshop_id=$1', [workshop])).rows[0].token;
  assert.equal(encrypted.length, 29 + Buffer.byteLength('synthetic-refresh'));
  assert.equal(encrypted[0], 1);
  assert(!encrypted.includes(Buffer.from('synthetic-refresh')));
  const cipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(1, 13));
  cipher.setAAD(Buffer.from(`kotailor:calendar-refresh:v1:${workshop}`));
  cipher.setAuthTag(encrypted.subarray(13, 29));
  assert.equal(Buffer.concat([cipher.update(encrypted.subarray(29)), cipher.final()]).toString(), 'synthetic-refresh');
  const calendars = await (await expectStatus(await call(`${root}/calendars?pageToken=page-one`), 200)).json();
  assert.deepEqual(calendars, { calendars: [{ id: 'first@example.invalid', name: 'Synthetic calendar', primary: true }], nextPageToken: 'next-page' });
  await expectStatus(await call(`${root}/calendars?pageToken=a&pageToken=b`), 400);
  await expectStatus(await call(`${root}/selection`, 'POST', { calendarId: 'read-only', expectedVersion: 0 }), 409);
  const selections = await Promise.all(['first@example.invalid', 'second@example.invalid'].map((calendarId) =>
    call(`${root}/selection`, 'POST', { calendarId, expectedVersion: 0 })));
  assert.deepEqual(selections.map(({ status }) => status).sort((a, b) => a - b), [200, 409]);
  const selected = await (await expectStatus(await call(`${root}/selection`), 200)).json();
  assert.equal(selected.version, 1);
  const source = selected.selectedCalendarId;
  const destination = source === 'first@example.invalid' ? 'second@example.invalid' : 'first@example.invalid';
  await expectStatus(await call(`${root}/selection`, 'POST', { calendarId: destination, expectedVersion: 1 }), 503);
  assert.equal(writes.length, 0, 'Production routes must not activate synchronization');
  assert.deepEqual(await (await expectStatus(await call(`${root}/move`), 200)).json(), { inProgress: false, failure: null, retryAt: null });

  // Only the test entrypoint invokes the queue; production has no scheduled handler.
  const appointment = (await pool.query(`INSERT INTO appointments
    (workshop_id,customer_id,responsible_id,kind,starts_at,ends_at,created_by,updated_by)
    VALUES ($1,$2,$3,'fitting','2031-02-01T14:00:00Z','2031-02-01T15:00:00Z',$3,$3) RETURNING id`, [workshop, customer, user])).rows[0].id;
  const process = async () => (await (await expectStatus(await call(`/_test/${workshop}/queue`, 'POST'), 200)).json()).result;
  assert.equal(await process(), 'processed');
  const eventKey = `${source}:k${appointment.replaceAll('-', '')}`;
  assert.equal(events.get(eventKey).summary, 'Prueba - Synthetic');
  assert.equal(events.get(eventKey).start.dateTime, '2031-02-01T14:00:00.000Z');
  assert.equal(events.get(eventKey).start.timeZone, 'America/Santo_Domingo');
  assert.equal(await process(), 'idle');
  const updateAppointment = () => pool.query(`UPDATE appointments SET version=version+1, starts_at=starts_at+interval '1 hour', ends_at=ends_at+interval '1 hour'
    WHERE id=$1`, [appointment]);
  await updateAppointment();
  eventFailure = true;
  assert.equal(await process(), 'deferred');
  const retry = (await pool.query('SELECT version,synced_version,calendar_retry_count,calendar_sync_failure FROM appointments WHERE id=$1', [appointment])).rows[0];
  assert.deepEqual(retry, { version: 2, synced_version: 1, calendar_retry_count: 1, calendar_sync_failure: 'unavailable' });
  assert.equal(await process(), 'idle');
  eventFailure = false;
  await pool.query("UPDATE appointments SET calendar_retry_at=now()-interval '1 second' WHERE id=$1", [appointment]);
  assert.equal(await process(), 'processed');
  assert.equal(events.get(eventKey).extendedProperties.private.kotailorVersion, '2');
  assert(writes.includes('PATCH'));

  await expectStatus(await call(`/_test/${workshop}/move`, 'POST', { calendarId: destination, expectedVersion: 1 }), 200);
  const moving = await (await expectStatus(await call(`${root}/move`), 200)).json();
  assert.equal(moving.inProgress, true);
  assert(Number.isFinite(Date.parse(moving.retryAt)));
  await expectStatus(await call(`${root}/disconnect`, 'POST'), 409);
  for (let i = 0; i < 3; i++) assert.equal(await process(), 'processed');
  const moved = await (await expectStatus(await call(`${root}/selection`), 200)).json();
  assert.deepEqual(moved, { selectedCalendarId: destination, pendingCalendarId: null, version: 3 });
  assert(!events.has(eventKey));
  const destinationKey = `${destination}:k${appointment.replaceAll('-', '')}`;
  assert(events.has(destinationKey));
  const owned = structuredClone(events.get(destinationKey));
  events.get(destinationKey).extendedProperties.private.kotailorWorkshopId = foreign;
  await updateAppointment();
  const beforeReconciliation = writes.length;
  assert.equal(await process(), 'reconciliation_required');
  assert.equal(writes.length, beforeReconciliation, 'Foreign events must never be overwritten');
  assert.equal(await process(), 'idle');
  events.set(destinationKey, owned);
  await updateAppointment();
  assert.equal(await process(), 'processed');
  events.delete(destinationKey);
  await pool.query("UPDATE appointments SET version=version+1,status='cancelled' WHERE id=$1", [appointment]);
  assert.equal(await process(), 'idle');
  const absence = (await pool.query('SELECT synced_version,version,calendar_absence_seen_at IS NOT NULL AS seen FROM appointments WHERE id=$1', [appointment])).rows[0];
  assert.equal(absence.seen, true);
  assert(absence.synced_version < absence.version, 'Missing events require delayed confirmation');
  await pool.query(`UPDATE appointments SET calendar_absence_seen_at=now()-interval '31 seconds',calendar_retry_at=now()-interval '1 second'
    WHERE id=$1`, [appointment]);
  assert.equal(await process(), 'processed');
  assert(!events.has(destinationKey));

  const cancelledState = await begin();
  await expectStatus(await call(callback(cancelledState, 'error=access_denied')), 302);
  await expectStatus(await call(callback(cancelledState)), 401);
  const expiredState = await begin();
  await pool.query("UPDATE calendar_authorization_flows SET expires_at=now()-interval '1 second'");
  await expectStatus(await call(callback(expiredState)), 401);
  const badState = await begin();
  invalidIdentity = true;
  await expectStatus(await call(callback(badState)), 401);
  invalidIdentity = false;
  const replacementState = await begin();
  googleSubject = 'synthetic-other-account';
  await expectStatus(await call(callback(replacementState)), 409);
  googleSubject = 'synthetic-calendar';
  assert.equal((await pool.query('SELECT google_subject FROM workshop_calendar_connections WHERE workshop_id=$1', [workshop])).rows[0].google_subject, googleSubject);
  const inFlightState = await begin();
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  providerStarted = started;
  providerBarrier = new Promise((resolve) => { releaseProvider = resolve; });
  const inFlight = call(callback(inFlightState));
  await entered;
  await expectStatus(await call(`${root}/disconnect`, 'POST'), 204);
  releaseProvider();
  await expectStatus(await inFlight, 409);
  assert.deepEqual(await (await expectStatus(await call(root), 200)).json(), { connected: false, email: null });
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM workshop_calendar_connections')).rows[0].count, 0);
  console.log('Workerd Calendar authorization, encryption, selection, queue, retries, moves and disconnect passed with synthetic Google and isolated PostgreSQL.');
} finally {
  if (releaseProvider) releaseProvider();
  if (worker) await worker.dispose();
  if (pool) await pool.end();
  if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
  if (directory) await rm(directory, { recursive: true, force: true });
}

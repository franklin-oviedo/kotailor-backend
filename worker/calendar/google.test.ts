import { createHash } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleCalendarOAuth, CalendarScope } from '../../src/calendar/google-calendar-oauth.js';
import { GoogleCalendarEvents } from '../../src/calendar/google-calendar-events.js';
import { readCalendarConfig } from './config.js';
import { createCalendarClients, createCalendarOAuthClient } from './google.js';

const env = {
  ENVIRONMENT: 'production', FRONTEND_ORIGIN: 'https://tailor.kolectiv.com.do',
  GOOGLE_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
  GOOGLE_CALENDAR_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/calendar/google/callback',
  GOOGLE_CLIENT_ID: 'synthetic', GOOGLE_CLIENT_SECRET: 'synthetic',
  SESSION_SECRET: 'synthetic-session-secret-over-32-characters',
  DATABASE_URL: 'postgres://synthetic:synthetic@db.prisma.io/postgres',
  CALENDAR_TOKEN_KEY: Buffer.alloc(32, 7).toString('base64url'),
};
const config = readCalendarConfig(env)!;
afterEach(() => vi.unstubAllGlobals());

describe('Worker Calendar configuration', () => {
  it('is optional but rejects partial configuration, foreign callbacks and invalid encryption keys', () => {
    expect(readCalendarConfig({})).toBeUndefined();
    for (const change of [
      { CALENDAR_TOKEN_KEY: '' },
      { GOOGLE_CALENDAR_REDIRECT_URI: '' },
      { CALENDAR_TOKEN_KEY: 'invalid' },
      { CALENDAR_TOKEN_KEY: `${'A'.repeat(42)}B` },
      { GOOGLE_CALENDAR_REDIRECT_URI: 'https://attacker.invalid/api/calendar/google/callback' },
      { GOOGLE_CALENDAR_REDIRECT_URI: `${env.GOOGLE_CALENDAR_REDIRECT_URI}?redirect=foreign` },
    ]) expect(() => readCalendarConfig({ ...env, ...change })).toThrow();
    expect(config.calendar.redirectUri).toBe(env.GOOGLE_CALENDAR_REDIRECT_URI);
  });
});

describe('Worker Calendar Google transport', () => {
  it('exchanges PKCE codes and verifies signature, audience, issuer, nonce, scopes and refresh token', async () => {
    const pair = await generateKeyPair('RS256');
    const jwk = { ...await exportJWK(pair.publicKey), alg: 'RS256', kid: 'synthetic' };
    const client = createCalendarOAuthClient(config, createLocalJWKSet({ keys: [jwk] }));
    const oauth = new GoogleCalendarOAuth(config, client);
    const { flow, url } = oauth.begin();
    const parameters = new URL(url).searchParams;
    expect(parameters.get('code_challenge')).toBe(createHash('sha256').update(flow.verifier).digest('base64url'));
    expect(parameters.get('scope')?.split(' ')).toEqual(['openid', 'email', ...Object.values(CalendarScope)]);
    expect(parameters.get('access_type')).toBe('offline');
    expect(parameters.get('prompt')).toBe('consent');
    expect(parameters.get('include_granted_scopes')).toBe('false');
    expect(parameters.get('redirect_uri')).toBe(config.calendar.redirectUri);
    const sign = (claims: Record<string, unknown> = {}, audience = config.googleClientId, issuer = 'https://accounts.google.com') =>
      new SignJWT({ nonce: flow.nonce, email: 'synthetic@example.invalid', email_verified: true, ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'synthetic' })
        .setSubject('synthetic-calendar').setIssuer(issuer).setAudience(audience)
        .setIssuedAt().setExpirationTime('5m').sign(pair.privateKey);
    let tokens = { id_token: await sign(), refresh_token: 'synthetic-refresh', scope: Object.values(CalendarScope).join(' ') };
    const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = init?.body;
      if (!(body instanceof URLSearchParams)) throw new Error('Expected encoded OAuth parameters');
      expect(body.get('code_verifier')).toBe(flow.verifier);
      expect(body.get('redirect_uri')).toBe(config.calendar.redirectUri);
      expect(init?.redirect).toBe('manual');
      return Response.json(tokens);
    });
    vi.stubGlobal('fetch', fetcher);
    await expect(oauth.exchange('synthetic-code', flow)).resolves.toEqual({
      subject: 'synthetic-calendar', email: 'synthetic@example.invalid', refreshToken: 'synthetic-refresh',
    });
    for (const invalid of [
      await sign({ nonce: 'wrong' }), await sign({ email_verified: false }),
      await sign({}, 'foreign-client'), await sign({}, config.googleClientId, 'https://attacker.invalid'),
      `${tokens.id_token.slice(0, -5)}xxxxx`,
    ]) {
      tokens = { ...tokens, id_token: invalid };
      await expect(oauth.exchange('synthetic-code', flow)).rejects.toThrow();
    }
    tokens = { ...tokens, id_token: await sign(), scope: CalendarScope.Events };
    await expect(oauth.exchange('synthetic-code', flow)).rejects.toThrow();
    tokens = { ...tokens, scope: Object.values(CalendarScope).join(' '), refresh_token: '' };
    await expect(oauth.exchange('synthetic-code', flow)).rejects.toThrow();
    const calls = fetcher.mock.calls.length;
    await expect(oauth.exchange('synthetic-code', { ...flow, expiresAt: 0 })).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });

  it('uses encoded targets, refreshes per request and forwards conditional writes without following redirects', async () => {
    const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-access', token_type: 'Bearer' });
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer synthetic-access');
      expect(init?.redirect).toBe('manual');
      return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({});
    });
    vi.stubGlobal('fetch', fetcher);
    const clients = createCalendarClients(config);
    await clients.list.list('synthetic-refresh', 'page+one');
    await clients.events.patch('synthetic-refresh', 'calendar/id@example.invalid', 'event/id', '"etag"', {
      summary: 'Synthetic', start: { dateTime: '2031-02-01T14:00:00Z', timeZone: 'America/Santo_Domingo' },
      end: { dateTime: '2031-02-01T15:00:00Z', timeZone: 'America/Santo_Domingo' }, extendedProperties: { private: {} },
    });
    await clients.events.remove('synthetic-refresh', 'calendar/id@example.invalid', 'event/id', '"etag"');
    expect(fetcher.mock.calls.filter(([url]) => url === 'https://oauth2.googleapis.com/token')).toHaveLength(1);
    expect(String(fetcher.mock.calls[2][0])).toContain('calendar%2Fid%40example.invalid/events/event%2Fid');
    expect(new Headers(fetcher.mock.calls[2][1]?.headers).get('If-Match')).toBe('"etag"');
    expect(new URL(String(fetcher.mock.calls[1][0])).searchParams.get('pageToken')).toBe('page+one');
    await createCalendarClients(config).list.list('synthetic-refresh');
    expect(fetcher.mock.calls.filter(([url]) => url === 'https://oauth2.googleapis.com/token')).toHaveLength(2);
  });

  it('preserves provider error semantics for retries and deletion confirmation without leaking error text', async () => {
    let status = 412;
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => String(input) === 'https://oauth2.googleapis.com/token'
      ? Response.json({ access_token: 'synthetic-access', token_type: 'Bearer' })
      : Response.json({ error: { errors: [{ reason: 'deleted' }], message: 'synthetic-sensitive-error' } }, { status })));
    const events = new GoogleCalendarEvents(createCalendarClients(config).events);
    const identity = { workshopId: '00000000-0000-4000-8000-000000000001', appointmentId: '00000000-0000-4000-8000-000000000002', version: 1 };
    await expect(events.remove('synthetic-refresh', 'calendar', identity)).rejects.toThrow('retry synchronization');
    status = 302;
    await expect(events.remove('synthetic-refresh', 'calendar', identity)).rejects.toThrow('could not be removed');
    status = 410;
    const clients = createCalendarClients(config);
    await expect(clients.events.remove('synthetic-refresh', 'calendar', 'event', '"etag"'))
      .rejects.toMatchObject({ response: { status: 410, data: { error: { errors: [{ reason: 'deleted' }] } } } });
  });
});

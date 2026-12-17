import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import type { CalendarEventClient } from '../../src/calendar/google-calendar-events.js';
import type { CalendarListClient } from '../../src/calendar/google-calendar-list.js';
import type { CalendarOAuthClient } from '../../src/calendar/google-calendar-oauth.js';
import type { CalendarConfig } from './config.js';

const tokensSchema = z.object({
  id_token: z.string().optional(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
});
const identitySchema = z.object({
  iss: z.string(), aud: z.string(), sub: z.string().min(1), iat: z.number(), exp: z.number(),
  email: z.string().optional(), email_verified: z.boolean().optional(), nonce: z.string().optional(),
});

async function tokenRequest(parameters: Record<string, string>): Promise<unknown> {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(parameters),
  });
  if (!response.ok) throw new Error('Google Calendar token request failed');
  return response.json();
}

export function createCalendarOAuthClient(config: CalendarConfig, keys?: JWTVerifyGetKey): CalendarOAuthClient {
  const verificationKeys = keys ?? createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
  return {
    generateAuthUrl(options) {
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search = new URLSearchParams({
        client_id: config.googleClientId, redirect_uri: config.calendar.redirectUri, response_type: 'code',
        scope: Array.isArray(options.scope) ? options.scope.join(' ') : options.scope ?? '',
        state: options.state ?? '', nonce: String(options.nonce ?? ''),
        code_challenge_method: 'S256', code_challenge: options.code_challenge ?? '',
        access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false',
      }).toString();
      return url.href;
    },
    async getToken(options) {
      const tokens = tokensSchema.parse(await tokenRequest({
        client_id: config.googleClientId, client_secret: config.googleClientSecret,
        redirect_uri: config.calendar.redirectUri, code: options.code,
        code_verifier: options.codeVerifier ?? '', grant_type: 'authorization_code',
      }));
      return { tokens };
    },
    async verifyIdToken(options) {
      const { payload } = await jwtVerify(options.idToken, verificationKeys, {
        audience: config.googleClientId,
        issuer: ['accounts.google.com', 'https://accounts.google.com'],
        algorithms: ['RS256'], requiredClaims: ['iss', 'aud', 'sub', 'iat', 'exp'],
      });
      const identity = identitySchema.parse(payload);
      if (identity.iat > Math.floor(Date.now() / 1000) + 300) throw new Error('Invalid Calendar identity');
      return { getPayload: () => identity };
    },
  };
}

export function createCalendarClients(config: CalendarConfig): { list: CalendarListClient; events: CalendarEventClient } {
  // Tokens and in-flight refreshes belong only to the current request/job.
  const accessTokens = new Map<string, Promise<string>>();
  async function accessToken(refreshToken: string): Promise<string> {
    let token = accessTokens.get(refreshToken);
    if (!token) {
      token = tokenRequest({
        client_id: config.googleClientId, client_secret: config.googleClientSecret,
        refresh_token: refreshToken, grant_type: 'refresh_token',
      }).then((result) => z.object({
        access_token: z.string().min(1), token_type: z.string().regex(/^Bearer$/i),
      }).parse(result).access_token);
      accessTokens.set(refreshToken, token);
    }
    return token;
  }
  async function request(refreshToken: string, path: string, init?: RequestInit): Promise<unknown> {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${await accessToken(refreshToken)}`);
    const response = await fetch(`https://www.googleapis.com/calendar/v3/${path}`, {
      ...init, redirect: 'manual', signal: AbortSignal.timeout(10_000),
      headers,
    });
    if (!response.ok) {
      let data: unknown;
      if (response.status === 410) data = await response.json();
      throw Object.assign(new Error('Google Calendar request failed'), { response: { status: response.status, data } });
    }
    return response.status === 204 ? undefined : response.json();
  }
  const calendar = (id: string) => `users/me/calendarList/${encodeURIComponent(id)}`;
  const event = (id: string, eventId?: string) =>
    `calendars/${encodeURIComponent(id)}/events${eventId ? `/${encodeURIComponent(eventId)}` : ''}`;
  return {
    list: {
      list(token, pageToken) {
        const parameters = new URLSearchParams({
          maxResults: '100', minAccessRole: 'writer', showHidden: 'true', ...(pageToken && { pageToken }),
        });
        return request(token, `users/me/calendarList?${parameters}`);
      },
      get: (token, id) => request(token, calendar(id)),
    },
    events: {
      get: (token, id, eventId) => request(token, event(id, eventId)),
      insert: (token, id, eventId, body) => request(token, event(id), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: eventId, ...body }),
      }),
      patch: (token, id, eventId, etag, body) => request(token, event(id, eventId), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', 'If-Match': etag }, body: JSON.stringify(body),
      }),
      async remove(token, id, eventId, etag) {
        await request(token, event(id, eventId), { method: 'DELETE', headers: { 'If-Match': etag } });
      },
      getCalendar: (token, id) => request(token, calendar(id)),
    },
  };
}

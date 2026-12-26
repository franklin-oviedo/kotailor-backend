import { describe, expect, it, vi } from 'vitest';
import { signSessionId } from '../auth/cookie.js';
import type { Database } from '../internal/common.js';
import { createCalendarRoutes } from './routes.js';

const env = {
  ENVIRONMENT: 'production', FRONTEND_ORIGIN: 'https://tailor.kolectiv.com.do',
  GOOGLE_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
  GOOGLE_CLIENT_ID: 'synthetic', GOOGLE_CLIENT_SECRET: 'synthetic',
  SESSION_SECRET: 'synthetic-session-secret-over-32-characters',
  DATABASE_URL: 'postgres://synthetic:synthetic@db.prisma.io/postgres',
};
const workshop = '00000000-0000-4000-8000-000000000001';
const cookie = `kotailor.sid=${encodeURIComponent(signSessionId('synthetic-session', env.SESSION_SECRET))}`;
const paths = [
  ['GET', `/workshops/${workshop}/calendar`],
  ['POST', `/workshops/${workshop}/calendar/authorization`],
  ['GET', `/workshops/${workshop}/calendar/calendars`],
  ['GET', `/workshops/${workshop}/calendar/selection`],
  ['POST', `/workshops/${workshop}/calendar/selection`],
  ['GET', `/workshops/${workshop}/calendar/move`],
  ['POST', `/workshops/${workshop}/calendar/disconnect`],
  ['GET', '/calendar/google/callback?state=synthetic&code=synthetic'],
] as const;

function fixture(authenticatedUntil = Date.now() + 60_000, writable = true) {
  const db = {
    $queryRaw: vi.fn().mockImplementation(async (parts: TemplateStringsArray) =>
      parts.join('').includes('workshop_subscription_can_write')
        ? [{ writable }]
        : [{ sess: { userId: workshop, authenticatedUntil } }]),
    $transaction: vi.fn(),
    $disconnect: vi.fn().mockResolvedValue(undefined),
  } satisfies Database;
  return { db, routes: createCalendarRoutes(() => db) };
}

describe('Calendar route protection and optional configuration', () => {
  it('requires a valid authenticated session for every endpoint, including the callback', async () => {
    const { db, routes } = fixture(0);
    for (const [method, path] of paths) {
      for (const Cookie of ['', cookie]) {
        const response = await routes.request(path, { method, headers: { Cookie } }, env);
        expect(response.status).toBe(401);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    }
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.$disconnect).toHaveBeenCalledTimes(paths.length * 2);
  });

  it('returns an explicit 503 for absent or invalid Calendar configuration without leaking secrets', async () => {
    const { db, routes } = fixture();
    const logger = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const calendar of [{}, {
        GOOGLE_CALENDAR_REDIRECT_URI: 'https://attacker.invalid/api/calendar/google/callback',
        CALENDAR_TOKEN_KEY: 'synthetic-invalid-secret',
      }]) {
        for (const [method, path] of paths) {
          const response = await routes.request(path, { method, headers: { Cookie: cookie } }, { ...env, ...calendar });
          expect(response.status).toBe(503);
          expect(await response.json()).toEqual({
            statusCode: 503, error: 'Service Unavailable', message: 'Google Calendar is not configured',
          });
        }
      }
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(JSON.stringify(logger.mock.calls)).not.toContain('synthetic-invalid-secret');
    } finally {
      logger.mockRestore();
    }
  });

  it('rejects Calendar writes when the subscription is read-only', async () => {
    const { db, routes } = fixture(Date.now() + 60_000, false);
    for (const [method, path] of paths.filter(([method]) => method === 'POST')) {
      const response = await routes.request(path, { method, headers: { Cookie: cookie } }, env);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ message: 'Subscription is expired or read-only' });
    }
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

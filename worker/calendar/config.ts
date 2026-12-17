import type { Configuration } from '../../src/config.js';
import type { WorkerBindings } from '../index.js';
import { readAuthConfig } from '../auth/config.js';

export type CalendarConfig = {
  googleClientId: string;
  googleClientSecret: string;
  calendar: NonNullable<Configuration['calendar']>;
};

export function readCalendarConfig(env: WorkerBindings): CalendarConfig | undefined {
  const redirectUri = env.GOOGLE_CALENDAR_REDIRECT_URI?.trim();
  const tokenKey = env.CALENDAR_TOKEN_KEY?.trim();
  if (!redirectUri && !tokenKey) return undefined;
  const auth = readAuthConfig(env);
  if (!redirectUri || !tokenKey) throw new Error('Calendar configuration unavailable');
  const redirect = new URL(redirectUri);
  if (redirect.origin !== new URL(auth.redirectUri).origin ||
      redirect.pathname !== '/api/calendar/google/callback' ||
      redirect.username || redirect.password || redirect.search || redirect.hash ||
      !/^[A-Za-z0-9_-]{43}$/.test(tokenKey) ||
      Buffer.from(tokenKey, 'base64url').toString('base64url') !== tokenKey) {
    throw new Error('Calendar configuration unavailable');
  }
  return {
    googleClientId: auth.clientId,
    googleClientSecret: auth.clientSecret,
    calendar: { redirectUri: redirect.href, tokenKey },
  };
}

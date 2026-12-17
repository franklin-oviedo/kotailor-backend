import type { WorkerBindings } from '../index.js';

export type AuthConfig = {
  production: boolean;
  frontendOrigin: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  databaseUrl: string;
};

export function readAuthConfig(env: WorkerBindings): AuthConfig {
  const required = (value: string | undefined): string => {
    const result = value?.trim();
    if (!result) throw new Error('Authentication configuration unavailable');
    return result;
  };
  if (!['production', 'development', 'test'].includes(env.ENVIRONMENT ?? '')) {
    throw new Error('Authentication configuration unavailable');
  }
  const production = env.ENVIRONMENT === 'production';
  const frontendOrigin = required(env.FRONTEND_ORIGIN);
  if (frontendOrigin !== 'https://tailor.kolectiv.com.do' &&
      !(env.ENVIRONMENT === 'development' && frontendOrigin === 'http://localhost:4200')) {
    throw new Error('Authentication configuration unavailable');
  }
  const redirect = new URL(required(env.GOOGLE_REDIRECT_URI));
  if (redirect.username || redirect.password || redirect.search || redirect.hash ||
      redirect.pathname !== '/api/auth/google/callback' ||
      (production ? redirect.origin !== 'https://tailor-api.kolectiv.com.do'
        : !['http:', 'https:'].includes(redirect.protocol))) {
    throw new Error('Authentication configuration unavailable');
  }
  const sessionSecret = required(env.SESSION_SECRET);
  if (sessionSecret.length < 32) throw new Error('Authentication configuration unavailable');
  return {
    production,
    frontendOrigin,
    redirectUri: redirect.href,
    clientId: required(env.GOOGLE_CLIENT_ID),
    clientSecret: required(env.GOOGLE_CLIENT_SECRET),
    sessionSecret,
    databaseUrl: required(env.DATABASE_URL),
  };
}

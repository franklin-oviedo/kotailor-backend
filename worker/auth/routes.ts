import { timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { WorkerBindings } from '../index.js';
import { readAuthConfig, type AuthConfig } from './config.js';
import { newSessionId, readSessionId, signSessionId } from './cookie.js';
import { GoogleProvider } from './google.js';
import { PrismaAuthStore } from './store.js';
import {
  SESSION_COOKIE, SESSION_DURATION_MS,
  type AuthStore, type Destination, type Identity, type OAuthFlow, type SessionData,
} from './types.js';

type Env = { Bindings: WorkerBindings };
type Google = { begin(): { flow: OAuthFlow; url: string }; verify(code: string, flow: OAuthFlow): Promise<Identity> };
type AuthDependencies = { store: AuthStore; google: Google };
export type AuthDependenciesFactory = (config: AuthConfig) => AuthDependencies;

const defaultDependencies: AuthDependenciesFactory = (config) => ({
  store: new PrismaAuthStore(config.databaseUrl),
  google: new GoogleProvider(config),
});

function sessionCookie(context: Context<Env>, config: AuthConfig, sid: string, expiresAt: number): void {
  setCookie(context, SESSION_COOKIE, signSessionId(sid, config.sessionSecret), {
    path: '/', httpOnly: true, secure: config.production, sameSite: 'Lax', expires: new Date(expiresAt),
  });
}

function cookieData(config: AuthConfig, expiresAt: number, duration: number): Record<string, unknown> {
  return {
    originalMaxAge: duration, expires: new Date(expiresAt).toISOString(),
    secure: config.production, httpOnly: true, path: '/', sameSite: 'lax',
  };
}

function sessionId(context: Context<Env>, config: AuthConfig): string | undefined {
  return readSessionId(getCookie(context, SESSION_COOKIE), config.sessionSecret);
}

function equalState(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function failure(context: Context<Env>, config: AuthConfig, reason: string, destination?: Destination): Response {
  const path = destination === 'client_portal' ? '/portal' : '/';
  return context.redirect(`${config.frontendOrigin}${path}?authError=${reason}`, 302);
}

function error(context: Context<Env>, status: 401 | 403 | 503, message: string): Response {
  const label = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Service Unavailable';
  return context.json({ message, error: label, statusCode: status }, status);
}

export function createAuthRoutes(factory: AuthDependenciesFactory = defaultDependencies) {
  const routes = new Hono<Env>();

  async function withAuth(
    context: Context<Env>,
    handler: (config: AuthConfig, deps: AuthDependencies) => Promise<Response>,
  ): Promise<Response> {
    let config: AuthConfig;
    try {
      config = readAuthConfig(context.env);
    } catch {
      console.error('Worker authentication configuration is unavailable');
      return error(context, 503, 'Authentication configuration unavailable');
    }
    let deps: AuthDependencies | undefined;
    try {
      deps = factory(config);
      return await handler(config, deps);
    } catch (failure) {
      console.error('Worker authentication handler failed', failure instanceof Error ? failure.name : 'UnknownError');
      return error(context, 503, 'Authentication temporarily unavailable');
    } finally {
      if (deps) {
        try {
          await deps.store.close();
        } catch (failure) {
          console.error('Worker authentication store cleanup failed', failure instanceof Error ? failure.name : 'UnknownError');
        }
      }
    }
  }

  const start = (destination: Destination) => (context: Context<Env>) => withAuth(context, async (config, deps) => {
    const oldSid = sessionId(context, config);
    const oldSession = oldSid ? await deps.store.getSession(oldSid) : undefined;
    const { flow, url } = deps.google.begin();
    const sid = newSessionId();
    const data: SessionData = {
      cookie: cookieData(config, flow.expiresAt, flow.expiresAt - Date.now()),
      oauth: flow,
      authDestination: destination,
      pendingInvitation: oldSession?.pendingInvitation,
    };
    await deps.store.replaceSession(oldSid, sid, data, flow.expiresAt, false);
    sessionCookie(context, config, sid, flow.expiresAt);
    return context.redirect(url, 302);
  });

  routes.get('/google', start('workshop'));
  routes.get('/google/client', start('client_portal'));

  routes.get('/google/callback', (context) => withAuth(context, async (config, deps) => {
    const sid = sessionId(context, config);
    const session = sid ? await deps.store.consumeOAuth(sid) : undefined;
    const flow = session?.oauth;
    const destination = session?.authDestination;
    const params = new URL(context.req.url).searchParams;
    const state = params.getAll('state');
    const code = params.getAll('code');
    const googleError = params.getAll('error');
    if (!flow || typeof flow.state !== 'string' || typeof flow.expiresAt !== 'number' ||
        flow.expiresAt <= Date.now() || state.length !== 1 || !equalState(state[0], flow.state) ||
        code.length > 1 || googleError.length > 1) {
      return failure(context, config, 'invalid_flow', destination);
    }
    if (googleError[0] === 'access_denied') return failure(context, config, 'cancelled', destination);
    if (googleError.length || code.length !== 1 || !code[0]) {
      return failure(context, config, 'invalid_flow', destination);
    }

    let identity: Identity;
    try {
      identity = await deps.google.verify(code[0], flow);
    } catch {
      console.warn('Google identity verification failed');
      return failure(context, config, 'google_unavailable', destination);
    }
    const user = await deps.store.signIn(identity);
    const authorized = destination === 'client_portal'
      ? await deps.store.hasCustomerAccess(user.id, session?.pendingInvitation)
      : await deps.store.hasWorkshopAccess(user.id, session?.pendingInvitation);
    if (!authorized) {
      if (sid) await deps.store.destroySession(sid);
      deleteCookie(context, SESSION_COOKIE, {
        path: '/', httpOnly: true, secure: config.production, sameSite: 'Lax',
      });
      return failure(context, config, 'no_workshop', destination);
    }
    const now = Date.now();
    const expiresAt = now + SESSION_DURATION_MS;
    const newSid = newSessionId();
    const data: SessionData = {
      cookie: cookieData(config, expiresAt, SESSION_DURATION_MS),
      pendingInvitation: session?.pendingInvitation,
      authDestination: destination,
      userId: user.id,
      authenticatedUntil: expiresAt,
    };
    if (!await deps.store.replaceSession(sid, newSid, data, expiresAt, true)) {
      return failure(context, config, 'invalid_flow', destination);
    }
    sessionCookie(context, config, newSid, expiresAt);
    const path = data.pendingInvitation ? 'invitacion' : destination === 'client_portal' ? 'portal/inicio' : 'inicio';
    return context.redirect(`${config.frontendOrigin}/${path}`, 302);
  }));

  routes.get('/me', (context) => withAuth(context, async (config, deps) => {
    context.header('Cache-Control', 'no-store');
    const sid = sessionId(context, config);
    const session = sid ? await deps.store.getSession(sid) : undefined;
    if (!session?.userId || !session.authenticatedUntil || session.authenticatedUntil <= Date.now()) {
      return error(context, 401, 'Sign in with Google to continue');
    }
    const user = await deps.store.findUser(session.userId);
    if (!user) return error(context, 401, 'User no longer exists');
    const authorized = session.authDestination === 'client_portal'
      ? await deps.store.hasCustomerAccess(session.userId, session.pendingInvitation)
      : await deps.store.hasWorkshopAccess(session.userId, session.pendingInvitation);
    if (!authorized) {
      if (sid) await deps.store.destroySession(sid);
      deleteCookie(context, SESSION_COOKIE, {
        path: '/', httpOnly: true, secure: config.production, sameSite: 'Lax',
      });
      return error(context, 401, 'no_workshop');
    }
    const workshops = await deps.store.memberships(session.userId);
    return context.json({
      user,
      workshops,
      platformAdministrator: await deps.store.isPlatformAdministrator(session.userId),
      canCreateWorkshop: await deps.store.canCreateWorkshop(session.userId),
    });
  }));

  routes.post('/logout', (context) => withAuth(context, async (config, deps) => {
    if (context.req.header('Origin') !== config.frontendOrigin) return error(context, 403, 'Invalid request origin');
    const sid = sessionId(context, config);
    if (sid) await deps.store.destroySession(sid);
    deleteCookie(context, SESSION_COOKIE, {
      path: '/', httpOnly: true, secure: config.production, sameSite: 'Lax',
    });
    return context.body(null, 204);
  }));

  return routes;
}

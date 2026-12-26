import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { WorkerBindings } from '../index.js';
import { createTestApp as createApp } from '../testing/app.js';
import { GoogleProvider } from './google.js';
import { readAuthConfig } from './config.js';
import { signSessionId } from './cookie.js';
import type { AuthStore, Identity, SessionData, User } from './types.js';

const env: WorkerBindings = {
  ENVIRONMENT: 'production',
  FRONTEND_ORIGIN: 'https://tailor.kolectiv.com.do',
  GOOGLE_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
  GOOGLE_CLIENT_ID: 'synthetic-client',
  GOOGLE_CLIENT_SECRET: 'synthetic-client-secret',
  SESSION_SECRET: 'synthetic-session-secret-over-32-characters',
  DATABASE_URL: 'synthetic-database-url',
};
const user: User = { id: '00000000-0000-4000-8000-000000000001', email: 'person@example.invalid', name: 'Person' };
const identity: Identity = { subject: 'synthetic-subject', email: user.email, name: user.name };

class MemoryStore implements AuthStore {
  readonly sessions = new Map<string, { data: SessionData; expiresAt: number }>();
  signIn = vi.fn(async () => user);
  findUser = vi.fn(async () => user);
  memberships = vi.fn(async () => [{ id: 'workshop-id', name: 'Workshop', role: 'owner' }]);
  isPlatformAdministrator = vi.fn(async () => true);
  canCreateWorkshop = vi.fn(async () => true);
  hasWorkshopAccess = vi.fn(async (_id: string, _pendingInvitation: string | undefined) => true);
  hasCustomerAccess = vi.fn(async (_id: string, _pendingInvitation: string | undefined) => true);
  close = vi.fn(async () => {});

  async getSession(sid: string) {
    const row = this.sessions.get(sid);
    return row && row.expiresAt > Date.now() ? structuredClone(row.data) : undefined;
  }
  async consumeOAuth(sid: string) {
    const data = await this.getSession(sid);
    if (data) {
      const current = this.sessions.get(sid)!;
      delete current.data.oauth;
      delete current.data.authDestination;
    }
    return data;
  }
  async replaceSession(oldSid: string | undefined, sid: string, data: SessionData, expiresAt: number, requireOld: boolean) {
    if (requireOld && (!oldSid || !await this.getSession(oldSid))) return false;
    if (oldSid) this.sessions.delete(oldSid);
    this.sessions.set(sid, { data: structuredClone(data), expiresAt });
    return true;
  }
  async destroySession(sid: string) { this.sessions.delete(sid); }
}

function harness() {
  const store = new MemoryStore();
  const provider = new GoogleProvider(readAuthConfig(env));
  const google = { begin: () => provider.begin(), verify: vi.fn(async () => identity) };
  const app = createApp(vi.fn(), () => ({ store, google }));
  const request = (path: string, init: RequestInit = {}) => app.request(path, init, env);
  return { app, store, google, request };
}

function cookie(response: Response): string {
  return response.headers.get('set-cookie')!.split(';')[0];
}

function sid(value: string): string {
  return decodeURIComponent(value.split('=')[1]).slice(2).split('.')[0];
}

describe('Worker Google authentication', () => {
  it('binds PKCE, state and nonce; rotates and restores a persisted session; logs out safely', async () => {
    const { request, store, google } = harness();
    expect((await request('/api/auth/me')).status).toBe(401);
    const start = await request('/api/auth/google');
    expect(start.status).toBe(302);
    const startCookie = cookie(start);
    expect(start.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    expect(start.headers.get('set-cookie')).toMatch(/Secure/i);
    expect(start.headers.get('set-cookie')).toMatch(/SameSite=Lax/i);
    expect(start.headers.get('set-cookie')).toMatch(/Path=\//i);
    const flow = store.sessions.get(sid(startCookie))!.data.oauth!;
    const authUrl = new URL(start.headers.get('location')!);
    expect(authUrl.searchParams.get('state')).toBe(flow.state);
    expect(authUrl.searchParams.get('nonce')).toBe(flow.nonce);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBe(createHash('sha256').update(flow.verifier).digest('base64url'));
    expect(authUrl.searchParams.get('scope')).toBe('openid email profile');
    const callback = await request(`/api/auth/google/callback?state=${flow.state}&code=synthetic-code`,
      { headers: { Cookie: startCookie } });
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(`${env.FRONTEND_ORIGIN}/inicio`);
    const sessionCookie = cookie(callback);
    expect(sessionCookie).not.toBe(startCookie);
    expect(store.sessions.has(sid(startCookie))).toBe(false);
    expect(google.verify).toHaveBeenCalledWith('synthetic-code', flow);
    expect((await request('/api/auth/me', { headers: { Cookie: startCookie } })).status).toBe(401);
    const me = await request('/api/auth/me', { headers: { Cookie: sessionCookie } });
    expect(me.status).toBe(200);
    expect(me.headers.get('cache-control')).toBe('no-store');
    expect(await me.json()).toEqual({ user, workshops: [{ id: 'workshop-id', name: 'Workshop', role: 'owner' }],
      platformAdministrator: true, canCreateWorkshop: true });
    const denied = await request('/api/auth/logout', { method: 'POST',
      headers: { Cookie: sessionCookie, Origin: 'https://attacker.invalid' } });
    expect(denied.status).toBe(403);
    expect((await request('/api/auth/me', { headers: { Cookie: sessionCookie } })).status).toBe(200);
    const logout = await request('/api/auth/logout', { method: 'POST',
      headers: { Cookie: sessionCookie, Origin: env.FRONTEND_ORIGIN! } });
    expect(logout.status).toBe(204);
    expect(logout.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    expect((await request('/api/auth/me', { headers: { Cookie: sessionCookie } })).status).toBe(401);
  });

  it('rejects missing, mismatched, expired and replayed state without signing in', async () => {
    const { request, store, google } = harness();
    expect((await request('/api/auth/google/callback?state=x&code=x')).headers.get('location'))
      .toBe(`${env.FRONTEND_ORIGIN}/?authError=invalid_flow`);
    const start = await request('/api/auth/google');
    const startCookie = cookie(start);
    const flow = store.sessions.get(sid(startCookie))!.data.oauth!;
    const bad = await request('/api/auth/google/callback?state=wrong&code=x', { headers: { Cookie: startCookie } });
    expect(bad.headers.get('location')).toBe(`${env.FRONTEND_ORIGIN}/?authError=invalid_flow`);
    const replay = await request(`/api/auth/google/callback?state=${flow.state}&code=x`, { headers: { Cookie: startCookie } });
    expect(replay.headers.get('location')).toBe(`${env.FRONTEND_ORIGIN}/?authError=invalid_flow`);
    const second = await request('/api/auth/google');
    const secondCookie = cookie(second);
    const expired = store.sessions.get(sid(secondCookie))!.data.oauth!;
    expired.expiresAt = Date.now() - 1;
    const response = await request(`/api/auth/google/callback?state=${expired.state}&code=x`, { headers: { Cookie: secondCookie } });
    expect(response.headers.get('location')).toBe(`${env.FRONTEND_ORIGIN}/?authError=invalid_flow`);
    expect(google.verify).not.toHaveBeenCalled();
    expect(store.signIn).not.toHaveBeenCalled();
  });

  it('supports client redirects, cancellation and Google verification failures', async () => {
    const { request, store, google } = harness();
    const start = await request('/api/auth/google/client');
    const firstCookie = cookie(start);
    const state = store.sessions.get(sid(firstCookie))!.data.oauth!.state;
    const denied = await request(`/api/auth/google/callback?state=${state}&error=access_denied`,
      { headers: { Cookie: firstCookie } });
    expect(denied.headers.get('location')).toBe(`${env.FRONTEND_ORIGIN}/portal?authError=cancelled`);
    const second = await request('/api/auth/google/client');
    const secondCookie = cookie(second);
    const secondState = store.sessions.get(sid(secondCookie))!.data.oauth!.state;
    google.verify.mockRejectedValueOnce(new Error('synthetic error'));
    const failed = await request(`/api/auth/google/callback?state=${secondState}&code=x`, { headers: { Cookie: secondCookie } });
    expect(failed.headers.get('location')).toBe(`${env.FRONTEND_ORIGIN}/portal?authError=google_unavailable`);
    expect(store.signIn).not.toHaveBeenCalled();
    const third = await request('/api/auth/google/client');
    const thirdCookie = cookie(third);
    const thirdState = store.sessions.get(sid(thirdCookie))!.data.oauth!.state;
    const success = await request(`/api/auth/google/callback?state=${thirdState}&code=x`, { headers: { Cookie: thirdCookie } });
    expect(success.headers.get('location')).toBe(`${env.FRONTEND_ORIGIN}/portal/inicio`);
  });

  it.each([
    ['/api/auth/google', `${env.FRONTEND_ORIGIN}/?authError=no_workshop`],
    ['/api/auth/google/client', `${env.FRONTEND_ORIGIN}/portal?authError=no_workshop`],
  ])('does not create a session without a workshop for %s', async (path, redirect) => {
    const { request, store } = harness();
    store.memberships.mockResolvedValue([]);
    store.hasWorkshopAccess.mockResolvedValue(false);
    store.hasCustomerAccess.mockResolvedValue(false);
    const start = await request(path);
    const startCookie = cookie(start);
    const state = store.sessions.get(sid(startCookie))!.data.oauth!.state;
    const response = await request(`/api/auth/google/callback?state=${state}&code=x`,
      { headers: { Cookie: startCookie } });
    expect(response.headers.get('location')).toBe(redirect);
    expect(store.sessions.size).toBe(0);
    expect((await request('/api/auth/me', { headers: { Cookie: startCookie } })).status).toBe(401);
  });

  it('invalidates an existing session after the last membership is removed', async () => {
    const { request, store } = harness();
    const start = await request('/api/auth/google');
    const startCookie = cookie(start);
    const state = store.sessions.get(sid(startCookie))!.data.oauth!.state;
    const callback = await request(`/api/auth/google/callback?state=${state}&code=x`,
      { headers: { Cookie: startCookie } });
    const sessionCookie = cookie(callback);
    store.memberships.mockResolvedValue([]);
    store.hasWorkshopAccess.mockResolvedValue(false);
    const me = await request('/api/auth/me', { headers: { Cookie: sessionCookie } });
    expect(me.status).toBe(401);
    expect(await me.json()).toMatchObject({ message: 'no_workshop' });
    expect(store.sessions.size).toBe(0);
  });

  it('rejects modified cookies, expired sessions and duplicate state parameters', async () => {
    const { request, store } = harness();
    const start = await request('/api/auth/google');
    const startCookie = cookie(start);
    const state = store.sessions.get(sid(startCookie))!.data.oauth!.state;
    const duplicate = await request(`/api/auth/google/callback?state=${state}&state=${state}&code=x`,
      { headers: { Cookie: startCookie } });
    expect(duplicate.headers.get('location')).toBe(`${env.FRONTEND_ORIGIN}/?authError=invalid_flow`);
    expect((await request('/api/auth/me', { headers: { Cookie: `${startCookie}x` } })).status).toBe(401);
    const next = await request('/api/auth/google');
    const nextCookie = cookie(next);
    const nextState = store.sessions.get(sid(nextCookie))!.data.oauth!.state;
    const loggedIn = await request(`/api/auth/google/callback?state=${nextState}&code=x`, { headers: { Cookie: nextCookie } });
    const authCookie = cookie(loggedIn);
    store.sessions.get(sid(authCookie))!.data.authenticatedUntil = Date.now() - 1;
    expect((await request('/api/auth/me', { headers: { Cookie: authCookie } })).status).toBe(401);
  });

  it('preserves a staged invitation across both session rotations', async () => {
    const { request, store } = harness();
    const invitationHash = 'synthetic-invitation-hash';
    store.memberships.mockResolvedValue([]);
    store.isPlatformAdministrator.mockResolvedValue(false);
    store.canCreateWorkshop.mockResolvedValue(false);
    store.hasWorkshopAccess.mockImplementation(async (_id, pendingInvitation) => pendingInvitation === invitationHash);
    const oldSid = 'synthetic-old-session';
    const oldCookie = `kotailor.sid=${encodeURIComponent(signSessionId(oldSid, env.SESSION_SECRET!))}`;
    store.sessions.set(oldSid, { data: { pendingInvitation: invitationHash }, expiresAt: Date.now() + 60_000 });
    const start = await request('/api/auth/google', { headers: { Cookie: oldCookie } });
    const oauthCookie = cookie(start);
    expect(store.sessions.has(oldSid)).toBe(false);
    const oauth = store.sessions.get(sid(oauthCookie))!.data;
    expect(oauth.pendingInvitation).toBe(invitationHash);
    const callback = await request(`/api/auth/google/callback?state=${oauth.oauth!.state}&code=x`,
      { headers: { Cookie: oauthCookie } });
    expect(callback.headers.get('location')).toBe(`${env.FRONTEND_ORIGIN}/invitacion`);
    const sessionCookie = cookie(callback);
    expect(store.sessions.get(sid(sessionCookie))!.data.pendingInvitation).toBe(invitationHash);
    const me = await request('/api/auth/me', { headers: { Cookie: sessionCookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user, workshops: [], platformAdministrator: false, canCreateWorkshop: false,
    });
  });

  it('fails closed if the session is destroyed while Google verification is pending', async () => {
    const { request, store, google } = harness();
    const start = await request('/api/auth/google');
    const startCookie = cookie(start);
    const state = store.sessions.get(sid(startCookie))!.data.oauth!.state;
    google.verify.mockImplementationOnce(async () => {
      await store.destroySession(sid(startCookie));
      return identity;
    });
    const response = await request(`/api/auth/google/callback?state=${state}&code=x`, { headers: { Cookie: startCookie } });
    expect(response.headers.get('location')).toBe(`${env.FRONTEND_ORIGIN}/?authError=invalid_flow`);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(store.sessions.size).toBe(0);
  });

  it('requires a valid auth configuration without affecting health', async () => {
    const { app } = harness();
    const response = await app.request('/api/auth/google', {}, { ...env, SESSION_SECRET: undefined });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('synthetic-client-secret');
  });
});

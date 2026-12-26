import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../index.js';
import { rateLimit } from './rate-limit.js';

const env = {
  ENVIRONMENT: 'production', DATABASE_URL: 'synthetic-db',
  SESSION_SECRET: 'synthetic-session-secret-over-32-characters',
};
const allowed = { hits: 1, reset: 60, blocked: false, retry: 0 };

function fixture() {
  const db = { $queryRaw: vi.fn().mockResolvedValue([allowed]), $disconnect: vi.fn().mockResolvedValue(undefined) };
  const probe = vi.fn().mockResolvedValue(undefined);
  const app = createApp(probe, undefined, undefined, undefined, undefined, undefined, undefined, undefined, rateLimit(() => db));
  const request = (path: string, method = 'GET', headers: Record<string, string> = {}) =>
    app.request(path, { method, headers: { 'CF-Connecting-IP': '192.0.2.1', ...headers } }, env);
  return { db, probe, app, request };
}

afterEach(() => vi.restoreAllMocks());

describe('shared Worker request protection', () => {
  it('uses the existing route limits and groups dynamic IDs, query strings, HEAD and IPv6 subnet addresses', async () => {
    const { db, request } = fixture();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const [method, path] of [
      ['GET', '/api/auth/google'], ['GET', '/api/auth/google/client'],
      ['POST', '/api/admin/invitations'], ['POST', '/api/invitations/stage'],
      ['POST', '/api/public/requests'],
      ['POST', '/api/workshops/one/administrator-invitations'], ['POST', '/api/workshops/one/staff-invitations'],
      ['POST', '/api/workshops/one/employees/two/remove'],
      ['POST', '/api/workshops/one/customer-invitations'],
      ['POST', '/api/workshops/one/customers/two/customer-invitations/revoke'],
      ['POST', '/api/workshops/one/customers/two/portal-access/suspend'],
    ]) {
      await request(path, method);
      expect(db.$queryRaw.mock.calls.at(-1)?.[2]).toBe(15);
    }
    await request('/api/workshops/one/customers?search=synthetic', 'GET');
    const first = db.$queryRaw.mock.calls.at(-1)?.[1];
    expect(db.$queryRaw.mock.calls.at(-1)?.[2]).toBe(120);
    await request('/api/workshops/two/customers?page=2', 'GET');
    expect(db.$queryRaw.mock.calls.at(-1)?.[1]).toBe(first);
    await request('/api/workshops/two/customers', 'HEAD');
    expect(db.$queryRaw.mock.calls.at(-1)?.[1]).toBe(first);
    await request('/health', 'GET', { 'CF-Connecting-IP': '2001:db8:1:2::1' });
    const subnet = db.$queryRaw.mock.calls.at(-1)?.[1];
    await request('/health', 'GET', { 'CF-Connecting-IP': '2001:0db8:0001:0002:ffff::1' });
    expect(db.$queryRaw.mock.calls.at(-1)?.[1]).toBe(subnet);
    expect(String(subnet)).toMatch(/^[a-f0-9]{64}$/);
    await request('/health', 'GET', { 'CF-Connecting-IP': '::ffff:192.0.2.1' });
    const mapped = db.$queryRaw.mock.calls.at(-1)?.[1];
    await request('/health');
    expect(db.$queryRaw.mock.calls.at(-1)?.[1]).toBe(mapped);
    expect(mapped).toBe(createHmac('sha256', env.SESSION_SECRET).update(['rate:v1', 'GET /health', '192.0.2.1'].join('\0')).digest('hex'));
  });

  it('blocks before handlers and exposes Retry-After to the allowed frontend without trusting forwarded headers', async () => {
    const { db, probe, request } = fixture();
    db.$queryRaw.mockResolvedValue([{ hits: 121, reset: 20, blocked: true, retry: 45 }]);
    const headers = { Origin: 'https://tailor.kolectiv.com.do', 'X-Forwarded-For': '198.51.100.1' };
    const response = await request('/health', 'GET', headers);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' });
    expect(response.headers.get('retry-after')).toBe('45');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('access-control-allow-origin')).toBe(headers.Origin);
    expect(response.headers.get('access-control-expose-headers')).toContain('Retry-After');
    const key = db.$queryRaw.mock.calls.at(-1)?.[1];
    await request('/health', 'GET', { ...headers, 'X-Forwarded-For': '198.51.100.2', Cookie: 'kotailor.sid=forged' });
    expect(db.$queryRaw.mock.calls.at(-1)?.[1]).toBe(key);
    expect(probe).not.toHaveBeenCalled();
    expect(db.$disconnect).toHaveBeenCalledTimes(2);
  });

  it('fails closed without configuration or trusted IP and on storage failure; preflights never consume quota', async () => {
    const { db, probe, app, request } = fixture();
    const logger = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const bindings of [env, { ...env, SESSION_SECRET: '' }, { ...env, DATABASE_URL: '' }]) {
      const response = await app.request('/health', { headers: { 'X-Forwarded-For': '192.0.2.1' } }, bindings);
      expect(response.status).toBe(503);
    }
    expect(db.$queryRaw).not.toHaveBeenCalled();
    const preflight = await request('/api/auth/google', 'OPTIONS', {
      Origin: 'https://tailor.kolectiv.com.do', 'Access-Control-Request-Method': 'GET',
    });
    expect(preflight.status).toBe(204);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    db.$queryRaw.mockRejectedValue(new Error('synthetic-sensitive-error'));
    const failure = await request('/health');
    expect(failure.status).toBe(503);
    expect(await failure.text()).not.toContain('synthetic-sensitive-error');
    expect(JSON.stringify(logger.mock.calls)).not.toContain('synthetic-sensitive-error');
    expect(probe).not.toHaveBeenCalled();
    expect(db.$disconnect).toHaveBeenCalledOnce();
  });
});

import { describe, expect, it, vi } from 'vitest';
import { createTestApp as createApp } from './testing/app.js';

describe('Worker health and CORS', () => {
  it('serves the public API root response', async () => {
    const app = createApp();
    const response = await app.request('/', {}, { ENVIRONMENT: 'production' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('Hello World!');
  });

  it('checks the bound database and returns a non-cacheable healthy response', async () => {
    const probe = vi.fn().mockResolvedValue(undefined);
    const app = createApp(probe);
    const response = await app.request('/health', {}, { DATABASE_URL: 'synthetic-db-url' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ok', databaseUrlConfigured: true, database: 'ok' });
    expect(probe).toHaveBeenCalledExactlyOnceWith('synthetic-db-url');
  });

  it('fails closed without a configured database', async () => {
    const probe = vi.fn();
    const app = createApp(probe);
    for (const DATABASE_URL of [undefined, '   ']) {
      const response = await app.request('/health', {}, { DATABASE_URL });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ status: 'unavailable', databaseUrlConfigured: false, database: 'unavailable' });
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it('rejects oversized JSON on routes without a local body limit before opening a database', async () => {
    const database = vi.fn(() => { throw new Error('must not connect'); });
    const app = createApp(undefined, undefined, undefined, undefined, database);
    const response = await app.request('/api/workshops/00000000-0000-0000-0000-000000000000/appointments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(180 * 1024 + 1),
    }, {});
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ statusCode: 413, message: 'request entity too large' });
    expect(database).not.toHaveBeenCalled();
  });

  it('does not expose errors or connection details when the database fails', async () => {
    const app = createApp(vi.fn().mockRejectedValue(new Error('synthetic-sensitive-error')));
    const response = await app.request('/health', {}, { DATABASE_URL: 'synthetic-db-url' });
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"status":"unavailable","databaseUrlConfigured":true,"database":"unavailable"}');
  });

  it.each([
    ['https://tailor.kolectiv.com.do', 'production', true],
    ['http://localhost:4200', 'development', true],
    ['http://localhost:4200', 'production', false],
    ['http://localhost:4200', undefined, false],
    ['https://tailor.kolectiv.com.do.attacker.invalid', 'development', false],
    ['null', 'development', false],
  ])('enforces CORS for %s in %s', async (origin, ENVIRONMENT, allowed) => {
    const app = createApp(vi.fn().mockResolvedValue(undefined));
    for (const method of ['GET', 'OPTIONS']) {
      const response = await app.request('/health', {
        method,
        headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' },
      }, { ENVIRONMENT, DATABASE_URL: 'synthetic-db-url' });
      expect(response.status).toBe(method === 'OPTIONS' ? 204 : 200);
      expect(response.headers.get('access-control-allow-origin')).toBe(allowed ? origin : null);
      expect(response.headers.get('access-control-allow-credentials')).toBe(allowed ? 'true' : null);
      expect(response.headers.get('vary')).toContain('Origin');
    }
  });
});

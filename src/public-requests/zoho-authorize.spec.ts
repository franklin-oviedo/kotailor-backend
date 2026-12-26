import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runZohoSetup } from './zoho-authorize.js';

const config = {
  ZOHO_REGION: 'us',
  ZOHO_CLIENT_ID: 'synthetic-client',
  ZOHO_CLIENT_SECRET: 'synthetic-secret',
  ZOHO_REDIRECT_URI: 'http://localhost:3000/api/auth/zoho/callback',
  ZOHO_REFRESH_TOKEN: '',
  ZOHO_MAIL_CACHE_KEY: '',
};
let directory = '';
let envPath = '';

async function fixture() {
  directory = await mkdtemp(join(tmpdir(), 'kotailor-zoho-test-'));
  envPath = join(directory, '.env');
  await writeFile(envPath, 'OTHER_SETTING=keep\nZOHO_REFRESH_TOKEN=\nZOHO_MAIL_CACHE_KEY=\n');
}

afterEach(async () => {
  if (envPath) await unlink(envPath);
  if (directory) await rmdir(directory);
  envPath = '';
  directory = '';
});

describe('local Zoho authorization', () => {
  it('validates state, exchanges the code and stores the token without exposing it in the browser', async () => {
    await fixture();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      access_token: 'synthetic-access', refresh_token: 'synthetic-refresh-token',
    }));
    let ready!: (url: string) => void;
    const address = new Promise<string>((resolve) => { ready = resolve; });
    const result = runZohoSetup({
      env: { ...config, ZOHO_REGION: '', ZOHO_ACCOUNTS_DOMAIN: 'https://accounts.zoho.com', ZOHO_API_DOMAIN: 'https://mail.zoho.com' },
      envPath, port: 0, timeoutMs: 20000, fetcher, onReady: ready,
    });
    const startUrl = await address;
    const start = await fetch(startUrl, { redirect: 'manual' });
    expect(start.status).toBe(303);
    const authorization = new URL(start.headers.get('location')!);
    expect(authorization.origin).toBe('https://accounts.zoho.com');
    expect(authorization.searchParams.get('scope')).toBe('ZohoMail.messages.CREATE');
    expect(authorization.searchParams.get('access_type')).toBe('offline');
    expect(authorization.searchParams.get('redirect_uri')).toBe(config.ZOHO_REDIRECT_URI);
    const callback = new URL('/api/auth/zoho/callback', startUrl);
    callback.searchParams.set('code', 'synthetic-code');
    callback.searchParams.set('state', 'incorrect-state');
    expect((await fetch(callback, { redirect: 'manual' })).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    callback.searchParams.set('state', authorization.searchParams.get('state')!);
    const response = await fetch(callback, { redirect: 'manual' });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/api/auth/zoho/result');
    expect(response.headers.get('location')).not.toContain('synthetic');
    const confirmation = await fetch(new URL(response.headers.get('location')!, startUrl));
    expect(await confirmation.text()).not.toContain('synthetic');
    await result;
    const saved = parseEnv(await readFile(envPath, 'utf8'));
    expect(saved.OTHER_SETTING).toBe('keep');
    expect(saved.ZOHO_REFRESH_TOKEN).toBe('synthetic-refresh-token');
    expect(saved.ZOHO_MAIL_CACHE_KEY).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fetcher).toHaveBeenCalledOnce();
    const body = fetcher.mock.calls[0][1]?.body;
    expect(body).toBeInstanceOf(URLSearchParams);
    if (!(body instanceof URLSearchParams)) throw new Error('Expected form body');
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('redirect_uri')).toBe(config.ZOHO_REDIRECT_URI);
  }, 30000);

  it('refuses to overwrite an existing token or use an unregistered callback', async () => {
    await fixture();
    const ready = vi.fn();
    await expect(runZohoSetup({ env: { ...config, ZOHO_REFRESH_TOKEN: 'existing' }, envPath, onReady: ready }))
      .rejects.toThrow('No se reemplazará automáticamente');
    await expect(runZohoSetup({ env: { ...config, ZOHO_REDIRECT_URI: 'http://other.invalid/callback' }, envPath, onReady: ready }))
      .rejects.toThrow('redirección local registrada');
    expect(ready).not.toHaveBeenCalled();
    expect(parseEnv(await readFile(envPath, 'utf8')).ZOHO_REFRESH_TOKEN).toBe('');
  });

  it('refuses to start without an existing regular environment file', async () => {
    await fixture();
    const ready = vi.fn();
    await expect(runZohoSetup({ env: config, envPath: join(directory, 'missing.env'), onReady: ready }))
      .rejects.toThrow('No se encontró un archivo .env');
    expect(ready).not.toHaveBeenCalled();
  });

  it.each([
    ['a denied authorization', { error: 'access_denied' }],
    ['a different Zoho region', { code: 'synthetic-code', 'accounts-server': 'https://accounts.zoho.eu' }],
  ])('does not contact Zoho or write a token for %s', async (_description, parameters) => {
    await fixture();
    const fetcher = vi.fn<typeof fetch>();
    let ready!: (url: string) => void;
    const address = new Promise<string>((resolve) => { ready = resolve; });
    const setup = runZohoSetup({ env: config, envPath, port: 0, timeoutMs: 20000, fetcher, onReady: ready })
      .then(() => null, (error: Error) => error);
    const startUrl = await address;
    const start = await fetch(startUrl, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const callback = new URL('/api/auth/zoho/callback', startUrl);
    callback.searchParams.set('state', state);
    for (const [key, value] of Object.entries(parameters)) callback.searchParams.set(key, value);
    const response = await fetch(callback, { redirect: 'manual' });
    expect((await fetch(new URL(response.headers.get('location')!, startUrl))).status).toBe(400);
    expect((await setup)?.message).toContain('Zoho no confirmó');
    expect(fetcher).not.toHaveBeenCalled();
    expect(parseEnv(await readFile(envPath, 'utf8')).ZOHO_REFRESH_TOKEN).toBe('');
  }, 30000);

  it('does not save anything if Zoho does not return a refresh token', async () => {
    await fixture();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ access_token: 'synthetic-access' }));
    let ready!: (url: string) => void;
    const address = new Promise<string>((resolve) => { ready = resolve; });
    const setup = runZohoSetup({ env: config, envPath, port: 0, timeoutMs: 20000, fetcher, onReady: ready })
      .then(() => null, (error: Error) => error);
    const startUrl = await address;
    const start = await fetch(startUrl, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const callback = new URL('/api/auth/zoho/callback', startUrl);
    callback.searchParams.set('code', 'synthetic-code');
    callback.searchParams.set('state', state);
    const response = await fetch(callback, { redirect: 'manual' });
    expect(response.status).toBe(303);
    expect((await fetch(new URL(response.headers.get('location')!, startUrl))).status).toBe(400);
    expect((await setup)?.message).toContain('Zoho no devolvió un token');
    expect(parseEnv(await readFile(envPath, 'utf8')).ZOHO_REFRESH_TOKEN).toBe('');
  }, 30000);
});

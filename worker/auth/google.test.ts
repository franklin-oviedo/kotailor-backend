import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleProvider } from './google.js';
import type { AuthConfig } from './config.js';
import type { OAuthFlow } from './types.js';

const config: AuthConfig = {
  production: true,
  frontendOrigin: 'https://tailor.kolectiv.com.do',
  redirectUri: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
  clientId: 'synthetic-client',
  clientSecret: 'synthetic-secret',
  sessionSecret: 'synthetic-session-secret-over-32-characters',
  databaseUrl: 'synthetic-db',
};
const flow: OAuthFlow = { state: 'state', nonce: 'synthetic-nonce', verifier: 'synthetic-verifier', expiresAt: Date.now() + 60_000 };

afterEach(() => vi.unstubAllGlobals());

describe('Google identity verification', () => {
  it('verifies Google token signature, audience, issuer, expiration, nonce and verified email', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const key = { ...await exportJWK(publicKey), kid: 'synthetic-key', alg: 'RS256', use: 'sig' };
    const provider = new GoogleProvider(config, createLocalJWKSet({ keys: [key] }));
    const token = async (claims: Record<string, unknown> = {}) => new SignJWT({
      email: 'person@example.invalid', email_verified: true, nonce: flow.nonce, name: 'Person', ...claims,
    }).setProtectedHeader({ alg: 'RS256', kid: 'synthetic-key' })
      .setIssuer('https://accounts.google.com').setAudience(config.clientId)
      .setSubject('synthetic-subject').setIssuedAt().setExpirationTime('5m').sign(privateKey);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id_token: await token() }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await provider.verify('synthetic-code', flow)).toEqual({
      subject: 'synthetic-subject', email: 'person@example.invalid', name: 'Person',
    });
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://oauth2.googleapis.com/token');
    expect((options.body as URLSearchParams).get('code_verifier')).toBe(flow.verifier);
    expect((options.body as URLSearchParams).get('redirect_uri')).toBe(config.redirectUri);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id_token: await token({ nonce: 'wrong' }) }), { status: 200 }));
    await expect(provider.verify('synthetic-code', flow)).rejects.toThrow();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id_token: await token({ email_verified: false }) }), { status: 200 }));
    await expect(provider.verify('synthetic-code', flow)).rejects.toThrow();
    const wrongAudience = await new SignJWT({ email: 'person@example.invalid', email_verified: true, nonce: flow.nonce })
      .setProtectedHeader({ alg: 'RS256', kid: 'synthetic-key' }).setIssuer('https://accounts.google.com')
      .setAudience('other-client').setSubject('synthetic-subject').setIssuedAt().setExpirationTime('5m').sign(privateKey);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id_token: wrongAudience }), { status: 200 }));
    await expect(provider.verify('synthetic-code', flow)).rejects.toThrow();
    const expired = await new SignJWT({ email: 'person@example.invalid', email_verified: true, nonce: flow.nonce })
      .setProtectedHeader({ alg: 'RS256', kid: 'synthetic-key' }).setIssuer('https://accounts.google.com')
      .setAudience(config.clientId).setSubject('synthetic-subject').setIssuedAt().setExpirationTime('1 second ago').sign(privateKey);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id_token: expired }), { status: 200 }));
    await expect(provider.verify('synthetic-code', flow)).rejects.toThrow();
    const wrongIssuer = await new SignJWT({ email: 'person@example.invalid', email_verified: true, nonce: flow.nonce })
      .setProtectedHeader({ alg: 'RS256', kid: 'synthetic-key' }).setIssuer('https://attacker.invalid')
      .setAudience(config.clientId).setSubject('synthetic-subject').setIssuedAt().setExpirationTime('5m').sign(privateKey);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id_token: wrongIssuer }), { status: 200 }));
    await expect(provider.verify('synthetic-code', flow)).rejects.toThrow();
    const otherKey = await generateKeyPair('RS256');
    const wrongSignature = await new SignJWT({ email: 'person@example.invalid', email_verified: true, nonce: flow.nonce })
      .setProtectedHeader({ alg: 'RS256', kid: 'synthetic-key' }).setIssuer('https://accounts.google.com')
      .setAudience(config.clientId).setSubject('synthetic-subject').setIssuedAt().setExpirationTime('5m').sign(otherKey.privateKey);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id_token: wrongSignature }), { status: 200 }));
    await expect(provider.verify('synthetic-code', flow)).rejects.toThrow();
  });
});

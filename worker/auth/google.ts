import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { AuthConfig } from './config.js';
import { OAUTH_DURATION_MS, type Identity, type OAuthFlow } from './types.js';

export class GoogleProvider {
  private readonly keys: JWTVerifyGetKey;

  constructor(
    private readonly config: AuthConfig,
    keys?: JWTVerifyGetKey,
  ) {
    // Keep in-flight key fetches within the request that initiated them.
    this.keys = keys ?? createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
  }

  begin(): { flow: OAuthFlow; url: string } {
    const flow = {
      state: randomBytes(32).toString('base64url'),
      nonce: randomBytes(32).toString('base64url'),
      verifier: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + OAUTH_DURATION_MS,
    };
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state: flow.state,
      nonce: flow.nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'),
      prompt: 'select_account',
    }).toString();
    return { flow, url: url.href };
  }

  async verify(code: string, flow: OAuthFlow): Promise<Identity> {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        code_verifier: flow.verifier,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        redirect_uri: this.config.redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    if (!response.ok) throw new Error('Google authentication failed');
    const tokens: unknown = await response.json();
    if (!tokens || typeof tokens !== 'object' || !('id_token' in tokens) ||
        typeof tokens.id_token !== 'string') throw new Error('Google authentication failed');
    const { payload } = await jwtVerify(tokens.id_token, this.keys, {
      issuer: ['accounts.google.com', 'https://accounts.google.com'],
      audience: this.config.clientId,
      algorithms: ['RS256'],
      requiredClaims: ['iss', 'aud', 'sub', 'exp', 'iat'],
    });
    if (typeof payload.sub !== 'string' || !payload.sub ||
        typeof payload.email !== 'string' || !payload.email ||
        payload.email_verified !== true || payload.nonce !== flow.nonce ||
        typeof payload.iat !== 'number' || payload.iat > Math.floor(Date.now() / 1000) + 300) {
      throw new Error('Google authentication failed');
    }
    return { subject: payload.sub, email: payload.email,
      name: typeof payload.name === 'string' && payload.name ? payload.name : payload.email };
  }
}

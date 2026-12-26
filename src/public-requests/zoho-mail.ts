import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { TaggedDatabase, TaggedSql } from '../database/tagged-database.js';
import { administrativeEmail, confirmationEmail, customerEmailChangeNotice, customerEmailVerification, invitationEmail,
  type InvitationAudience } from './email-templates.js';
import type { PublicRequest } from './schema.js';

export type TokenSql = TaggedSql;
export type TokenDatabase = TaggedDatabase;

type MailConfig = {
  accountsOrigin: string;
  mailOrigin: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accountId: string;
  from: string;
  confirmationFrom: string;
  to: string;
  cacheKey: Buffer;
};

type MailConfigField =
  | 'ZOHO_REGION' | 'ZOHO_ACCOUNTS_DOMAIN' | 'ZOHO_API_DOMAIN'
  | 'ZOHO_MAIL_ACCOUNT_ID' | 'ZOHO_MAIL_FROM' | 'ZOHO_MAIL_CONFIRMATION_FROM'
  | 'ZOHO_MAIL_TO' | 'ZOHO_MAIL_CACHE_KEY' | 'ZOHO_CLIENT_ID' | 'ZOHO_CLIENT_SECRET' | 'ZOHO_REFRESH_TOKEN';

class MailConfigurationError extends Error {
  constructor(readonly field: MailConfigField) {
    super('Zoho Mail configuration unavailable');
  }
}

class MailProviderError extends Error {
  constructor(readonly stage: 'authorization' | 'delivery' | 'connection') {
    super(stage === 'authorization' ? 'Zoho Mail authorization failed'
      : stage === 'delivery' ? 'Zoho Mail delivery failed' : 'Zoho Mail connection failed');
  }
}

export function describeMailFailure(error: unknown): string {
  if (error instanceof MailConfigurationError) return `invalid or missing configuration: ${error.field}`;
  if (error instanceof MailProviderError) return `Zoho ${error.stage} failed`;
  return 'unexpected internal error';
}

const regions: Record<string, string> = {
  us: 'com', eu: 'eu', in: 'in', au: 'com.au', jp: 'jp', ca: 'ca',
};

export function zohoAccountsOrigin(region: string): string {
  const normalized = region.trim().toLowerCase();
  if (!Object.hasOwn(regions, normalized)) throw new MailConfigurationError('ZOHO_REGION');
  return `https://accounts.zoho.${regions[normalized]}`;
}

export function resolveZohoOrigins(env: Record<string, string | undefined>): { accountsOrigin: string; mailOrigin: string } {
  const region = env.ZOHO_REGION?.trim().toLowerCase();
  const accounts = env.ZOHO_ACCOUNTS_DOMAIN?.trim().replace(/\/$/, '');
  const mail = env.ZOHO_API_DOMAIN?.trim().replace(/\/$/, '');
  if (accounts || mail) {
    if (!accounts) throw new MailConfigurationError('ZOHO_ACCOUNTS_DOMAIN');
    if (!mail) throw new MailConfigurationError('ZOHO_API_DOMAIN');
    const suffix = Object.values(regions).find((candidate) => accounts === `https://accounts.zoho.${candidate}`);
    if (!suffix) throw new MailConfigurationError('ZOHO_ACCOUNTS_DOMAIN');
    if (mail !== `https://mail.zoho.${suffix}`) throw new MailConfigurationError('ZOHO_API_DOMAIN');
    if (region && zohoAccountsOrigin(region) !== accounts) throw new MailConfigurationError('ZOHO_REGION');
    return { accountsOrigin: accounts, mailOrigin: mail };
  }
  if (!region) throw new MailConfigurationError('ZOHO_REGION');
  return { accountsOrigin: zohoAccountsOrigin(region), mailOrigin: `https://mail.zoho.${regions[region]}` };
}

export function readMailConfig(env: Record<string, string | undefined>): MailConfig {
  const required = (name: MailConfigField): string => {
    const value = env[name]?.trim();
    if (!value) throw new MailConfigurationError(name);
    return value;
  };
  const { accountsOrigin, mailOrigin } = resolveZohoOrigins(env);
  const accountId = required('ZOHO_MAIL_ACCOUNT_ID');
  const from = required('ZOHO_MAIL_FROM');
  const confirmationFrom = required('ZOHO_MAIL_CONFIRMATION_FROM');
  const to = required('ZOHO_MAIL_TO');
  const key = required('ZOHO_MAIL_CACHE_KEY');
  if (!/^\d+$/.test(accountId)) throw new MailConfigurationError('ZOHO_MAIL_ACCOUNT_ID');
  if (!z.email().safeParse(from).success) throw new MailConfigurationError('ZOHO_MAIL_FROM');
  if (!z.email().safeParse(confirmationFrom).success) throw new MailConfigurationError('ZOHO_MAIL_CONFIRMATION_FROM');
  if (!z.email().safeParse(to).success) throw new MailConfigurationError('ZOHO_MAIL_TO');
  if (!/^[A-Za-z0-9_-]{43}$/.test(key) || Buffer.from(key, 'base64url').toString('base64url') !== key) {
    throw new MailConfigurationError('ZOHO_MAIL_CACHE_KEY');
  }
  return {
    accountsOrigin,
    mailOrigin,
    clientId: required('ZOHO_CLIENT_ID'),
    clientSecret: required('ZOHO_CLIENT_SECRET'),
    refreshToken: required('ZOHO_REFRESH_TOKEN'),
    accountId, from, confirmationFrom, to, cacheKey: Buffer.from(key, 'base64url'),
  };
}

function encrypt(key: Buffer, value: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

function decrypt(key: Buffer, value: Uint8Array): string {
  const data = Buffer.from(value);
  if (data.length < 29) throw new Error('Invalid cached mail token');
  const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
}

export class ZohoMail {
  constructor(
    private readonly config: MailConfig,
    private readonly database: TokenDatabase,
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async send(request: PublicRequest): Promise<{ confirmationSent: boolean }> {
    const receivedAt = new Date();
    const { token, encrypted } = await this.accessToken();
    await this.sendMessage(token, encrypted, this.config.from, this.config.to,
      `Nueva solicitud de KOTAILOR | ${request.contactName}`, administrativeEmail(request, receivedAt));

    try {
      await this.sendMessage(token, encrypted, this.config.confirmationFrom, request.email,
        'Hemos recibido tu solicitud | KOTAILOR', confirmationEmail(request));
      return { confirmationSent: true };
    } catch (error) {
      console.warn('Public request confirmation failed:', describeMailFailure(error));
      return { confirmationSent: false };
    }
  }

  async sendCustomerEmailVerification(to: string, workshopName: string, verificationUrl: string): Promise<void> {
    const { token, encrypted } = await this.accessToken();
    await this.sendMessage(token, encrypted, this.config.confirmationFrom, to,
      'Verifica tu nuevo correo | KOTAILOR', customerEmailVerification(workshopName, verificationUrl));
  }

  async sendCustomerEmailChangeNotice(to: string, workshopName: string): Promise<void> {
    const { token, encrypted } = await this.accessToken();
    await this.sendMessage(token, encrypted, this.config.confirmationFrom, to,
      'Solicitud de cambio de correo | KOTAILOR', customerEmailChangeNotice(workshopName));
  }

  async sendInvitation(to: string, audience: InvitationAudience, workshopName: string | null, invitationUrl: string,
    expiresAt: Date): Promise<void> {
    const { token, encrypted } = await this.accessToken();
    await this.sendMessage(token, encrypted, this.config.confirmationFrom, to,
      'Tu invitación | KOTAILOR', invitationEmail(audience, workshopName, invitationUrl, expiresAt));
  }

  private async sendMessage(token: string, encrypted: string, from: string, to: string, subject: string, content: string): Promise<void> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.config.mailOrigin}/api/accounts/${this.config.accountId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          fromAddress: from,
          toAddress: to,
          subject,
          content,
          mailFormat: 'html',
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new MailProviderError('connection');
    }
    if (response.status === 401) await this.invalidateToken(encrypted);
    if (!response.ok) throw new MailProviderError('delivery');
    const result: unknown = await response.json();
    const parsed = z.object({ status: z.object({ code: z.number() }) }).safeParse(result);
    if (parsed.success && parsed.data.status.code === 401) await this.invalidateToken(encrypted);
    if (!parsed.success || (parsed.data.status.code !== 200 && parsed.data.status.code !== 201)) {
      throw new MailProviderError('delivery');
    }
  }

  private async invalidateToken(encrypted: string): Promise<void> {
    await this.database.$transaction(async (tx) => {
      await tx.$queryRaw`
        DELETE FROM zoho_mail_tokens WHERE id = true AND encrypted_token = decode(${encrypted}, 'base64') RETURNING id
      `;
    }, { timeout: 15000, maxWait: 10000 });
  }

  private async accessToken(): Promise<{ token: string; encrypted: string }> {
    const { config } = this;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([config.accountsOrigin, config.clientId, config.clientSecret, config.refreshToken, config.accountId, config.cacheKey.toString('base64url')]))
      .digest('hex');
    return this.database.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended('kotailor:zoho-mail-token', 0))) locked`;
      const cached = await tx.$queryRaw<{ encrypted_token_base64: string }[]>`
        SELECT encode(encrypted_token, 'base64') AS encrypted_token_base64 FROM zoho_mail_tokens
        WHERE id = true AND configuration_hash = ${fingerprint} AND expires_at > now() + interval '2 minutes'
      `;
      if (cached.length) {
        const encrypted = cached[0].encrypted_token_base64;
        return { token: decrypt(config.cacheKey, Buffer.from(encrypted, 'base64')), encrypted };
      }
      let response: Response;
      try {
        response = await this.fetcher(`${config.accountsOrigin}/oauth/v2/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token', client_id: config.clientId,
            client_secret: config.clientSecret, refresh_token: config.refreshToken,
          }),
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
        });
      } catch {
        throw new MailProviderError('connection');
      }
      if (!response.ok) throw new MailProviderError('authorization');
      const result: unknown = await response.json();
      const token = z.object({ access_token: z.string().min(1), expires_in: z.number().int().min(180).max(86400) }).safeParse(result);
      if (!token.success) throw new MailProviderError('authorization');
      const encrypted = encrypt(config.cacheKey, token.data.access_token).toString('base64');
      await tx.$queryRaw`
        INSERT INTO zoho_mail_tokens (id, configuration_hash, encrypted_token, expires_at)
        VALUES (true, ${fingerprint}, decode(${encrypted}, 'base64'), now() + ${token.data.expires_in} * interval '1 second')
        ON CONFLICT (id) DO UPDATE SET configuration_hash = EXCLUDED.configuration_hash,
          encrypted_token = EXCLUDED.encrypted_token, expires_at = EXCLUDED.expires_at
        RETURNING id
      `;
      return { token: token.data.access_token, encrypted };
    }, { timeout: 15000, maxWait: 10000 });
  }
}

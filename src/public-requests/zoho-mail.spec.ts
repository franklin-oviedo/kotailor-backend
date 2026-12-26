import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIGURATION } from '../config.js';
import { CustomerEmailChangeService } from '../customers/customer-email-change.service.js';
import { deliverCustomerEmailChange } from '../customers/customer-email-delivery.js';
import { Database } from '../database/database.js';
import { deliverInvitation } from '../workshops/invitation-delivery.js';
import { administrativeEmail, confirmationEmail } from './email-templates.js';
import { PublicRequestsController } from './public-requests.controller.js';
import { publicRequestSchema, type PublicRequest } from './schema.js';
import { describeMailFailure, readMailConfig, ZohoMail, type TokenDatabase, type TokenSql } from './zoho-mail.js';

const settings = {
  ZOHO_REGION: 'us',
  ZOHO_MAIL_ACCOUNT_ID: '12345',
  ZOHO_MAIL_FROM: 'sender@example.invalid',
  ZOHO_MAIL_CONFIRMATION_FROM: 'noreply@example.invalid',
  ZOHO_MAIL_TO: 'recipient@example.invalid',
  ZOHO_MAIL_CACHE_KEY: Buffer.alloc(32, 1).toString('base64url'),
  ZOHO_CLIENT_ID: 'synthetic-client',
  ZOHO_CLIENT_SECRET: 'synthetic-secret',
  ZOHO_REFRESH_TOKEN: 'synthetic-refresh',
};
const config = () => readMailConfig(settings);

const access: PublicRequest = {
  kind: 'access', workshopName: 'Taller de prueba', contactName: 'Persona Prueba',
  email: 'person@example.invalid', phone: '809-555-0101', address: 'Calle de prueba 1',
};
const information: PublicRequest = {
  kind: 'information', contactName: 'Otra Persona', email: 'person@example.invalid',
  phone: '809-555-0101', message: 'Me interesa conocer la plataforma.',
};

function database() {
  let token: Uint8Array | undefined;
  const sql: TokenSql = {
    $queryRaw: async <T>(parts: TemplateStringsArray, ...values: unknown[]): Promise<T> => {
      const statement = parts.join('?');
      if (statement.includes('SELECT encode(encrypted_token')) return (token ? [{ encrypted_token_base64: Buffer.from(token).toString('base64') }] : []) as T;
      if (statement.includes('INSERT INTO zoho_mail_tokens')) token = Buffer.from(String(values[1]), 'base64');
      if (statement.includes('DELETE FROM zoho_mail_tokens') && token && Buffer.from(token).toString('base64') === values[0]) token = undefined;
      return [] as T;
    },
  };
  const db: TokenDatabase = { $transaction: async (callback) => callback(sql) };
  return { db, sql, token: () => token };
}

describe('public requests', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('accepts distinct forms and rejects missing, extra, or invalid fields', () => {
    expect(publicRequestSchema.safeParse(access).success).toBe(true);
    expect(publicRequestSchema.safeParse(information).success).toBe(true);
    expect(publicRequestSchema.safeParse({ ...access, address: '  ' }).success).toBe(false);
    expect(publicRequestSchema.safeParse({ ...information, phone: '' }).success).toBe(false);
    expect(publicRequestSchema.safeParse({ ...access, role: 'owner' }).success).toBe(false);
  });

  it('sends both types to the configured mailbox and reuses an encrypted access token', async () => {
    const { db, token } = database();
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockImplementation(async () => Response.json({ status: { code: 200 } }));
    const mail = new ZohoMail(config(), db, fetcher);
    await expect(mail.send(access)).resolves.toEqual({ confirmationSent: true });
    await expect(mail.send(information)).resolves.toEqual({ confirmationSent: true });
    expect(fetcher).toHaveBeenCalledTimes(5);
    const first = fetcher.mock.calls[1][1];
    const confirmation = fetcher.mock.calls[2][1];
    const second = fetcher.mock.calls[3][1];
    const informationConfirmation = fetcher.mock.calls[4][1];
    if (typeof first?.body !== 'string' || typeof second?.body !== 'string' ||
        typeof confirmation?.body !== 'string' || typeof informationConfirmation?.body !== 'string') {
      throw new Error('Expected JSON request bodies');
    }
    const accessBody = JSON.parse(first.body);
    const informationBody = JSON.parse(second.body);
    const confirmationBody = JSON.parse(confirmation.body);
    const informationConfirmationBody = JSON.parse(informationConfirmation.body);
    expect(accessBody).toMatchObject({
      fromAddress: 'sender@example.invalid', toAddress: 'recipient@example.invalid',
      subject: `Nueva solicitud de KOTAILOR | ${access.contactName}`, mailFormat: 'html',
    });
    expect(accessBody.content).toContain(access.address);
    expect(informationBody.subject).toBe(`Nueva solicitud de KOTAILOR | ${information.contactName}`);
    expect(informationBody.content).toContain(information.message);
    expect(confirmationBody).toMatchObject({
      fromAddress: 'noreply@example.invalid', toAddress: access.email,
      subject: 'Hemos recibido tu solicitud | KOTAILOR', mailFormat: 'html',
    });
    expect(confirmationBody.content).toContain(`Hola, ${access.contactName}:`);
    expect(confirmationBody.content).toContain('Plataforma de gestión para sastrerías<br>en República Dominicana');
    expect(confirmationBody.content).toContain('href="https://tailor.kolectiv.com.do"');
    expect(confirmationBody.content).not.toContain('<img');
    expect(confirmationBody).not.toHaveProperty('attachments');
    expect(confirmationBody.content).toContain('requiere una invitación');
    expect(confirmationBody.content).not.toContain(access.address);
    expect(informationConfirmationBody.toAddress).toBe(information.email);
    expect(informationConfirmationBody.subject).toBe('Hemos recibido tu solicitud | KOTAILOR');
    expect(informationConfirmationBody.content).not.toContain(information.message);
    expect(Buffer.from(token()!).toString()).not.toContain('synthetic-access-token');
    expect(fetcher.mock.calls[0][0]).toBe('https://accounts.zoho.com/oauth/v2/token');
    expect(fetcher.mock.calls[1][0]).toBe('https://mail.zoho.com/api/accounts/12345/messages');
    expect(fetcher.mock.calls[0][1]?.body).toBeInstanceOf(URLSearchParams);
  });

  it('escapes user-supplied HTML in both emails and preserves message line breaks', () => {
    const unsafe = '<img src=x onerror="alert(1)">&';
    const info: PublicRequest = { ...information, contactName: unsafe, message: `${unsafe}\nSegunda línea` };
    const admin = administrativeEmail(info, new Date('2026-12-11T06:05:07.732Z'));
    const confirmation = confirmationEmail(info);
    for (const html of [admin, confirmation]) {
      expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;');
      expect(html).not.toContain(unsafe);
    }
    expect(admin).toContain('&amp;<br>Segunda línea');
    expect(admin).toContain('Santo Domingo');
    expect(confirmation).toContain('¿Qué sigue?');
    const accessAdmin = administrativeEmail({ ...access, workshopName: unsafe, address: unsafe }, new Date());
    expect(accessAdmin).not.toContain(unsafe);
    expect(accessAdmin).toContain('&lt;img src=x');
  });

  it('sends verification only to the new address and a token-free notice to the old address', async () => {
    const { db } = database();
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockImplementation(async () => Response.json({ status: { code: 200 } }));
    const mail = new ZohoMail(config(), db, fetcher);
    const link = 'https://tailor.example.invalid/cambio-correo#synthetic-token';
    await mail.sendCustomerEmailVerification('new@example.invalid', '<Taller>', link);
    await mail.sendCustomerEmailChangeNotice('old@example.invalid', '<Taller>');
    const verificationBody = fetcher.mock.calls[1][1]?.body;
    const noticeBody = fetcher.mock.calls[2][1]?.body;
    if (typeof verificationBody !== 'string' || typeof noticeBody !== 'string') {
      throw new Error('Expected JSON request bodies');
    }
    const verification = JSON.parse(verificationBody);
    const notice = JSON.parse(noticeBody);
    expect(verification.toAddress).toBe('new@example.invalid');
    expect(verification.fromAddress).toBe('noreply@example.invalid');
    expect(verification.content).toContain(link);
    expect(verification.content).toContain('&lt;Taller&gt;');
    expect(notice.toAddress).toBe('old@example.invalid');
    expect(notice.content).toContain('&lt;Taller&gt;');
    expect(notice.content).not.toContain('synthetic-token');
    expect(notice.content).not.toContain('new@example.invalid');
  });

  it('sends an escaped, role-specific invitation without giving customers administrative permissions', async () => {
    const { db } = database();
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockImplementation(async () => Response.json({ status: { code: 200 } }));
    const mail = new ZohoMail(config(), db, fetcher);
    await mail.sendInvitation('customer@example.invalid', 'customer', '<Taller>',
      'https://tailor.example.invalid/invitacion#synthetic-token', new Date('2031-02-01T04:30:00Z'));
    await mail.sendInvitation('staff@example.invalid', 'staff', '<Taller>',
      'https://tailor.example.invalid/invitacion#another-token', new Date('2031-02-01T04:30:00Z'));
    const customerBody = fetcher.mock.calls[1][1]?.body;
    const staffBody = fetcher.mock.calls[2][1]?.body;
    if (typeof customerBody !== 'string' || typeof staffBody !== 'string') throw new Error('Expected JSON request bodies');
    const customer = JSON.parse(customerBody);
    const staff = JSON.parse(staffBody);
    expect(customer).toMatchObject({ toAddress: 'customer@example.invalid', fromAddress: 'noreply@example.invalid' });
    expect(customer.content).toContain('&lt;Taller&gt;');
    expect(customer.content).toContain('cuenta de cliente');
    expect(customer.content).not.toContain('como administrador');
    expect(customer.content).toContain('https://tailor.example.invalid/invitacion#synthetic-token');
    expect(staff.content).toContain('sin permisos administrativos');
    expect(staff.content).toContain('hora de Santo Domingo');
  });

  it('returns an explicit unconfirmed invitation delivery and keeps its manual link', async () => {
    const { db } = database();
    const saved: unknown[] = [];
    const sql: TokenSql = {
      $queryRaw: async <T>(parts: TemplateStringsArray, ...values: unknown[]): Promise<T> => {
        expect(values).not.toContain('synthetic-token');
        if (parts.join('?').includes('UPDATE customer_invitations')) {
          saved.push(values[0]);
          return [{ id: 'synthetic-id' }] as T;
        }
        return [{ recipient_email: 'customer@example.invalid', workshop_name: 'Synthetic' }] as T;
      },
    };
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const log = vi.fn();
    const issued = { link: 'https://tailor.example.invalid/invitacion#synthetic-token',
      expiresAt: new Date('2031-02-01T04:30:00Z') };
    const result = await deliverInvitation(sql, () => new ZohoMail(config(), db, fetcher), issued, 'customer', log);
    expect(result).toEqual({ ...issued, delivery: 'not_confirmed' });
    expect(saved).toEqual(['not_confirmed']);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).not.toContain('synthetic-token');
    expect(log.mock.calls[0][0]).not.toContain('customer@example.invalid');
  });

  it('preserves a committed invitation when its recipient lookup fails', async () => {
    const { db } = database();
    const sql: TokenSql = {
      $queryRaw: async () => { throw new Error('sensitive database detail'); },
    };
    const log = vi.fn();
    const mail = vi.fn(() => new ZohoMail(config(), db, vi.fn<typeof fetch>()));
    const issued = { link: 'https://tailor.example.invalid/invitacion#synthetic-token',
      expiresAt: new Date('2031-02-01T04:30:00Z') };
    await expect(deliverInvitation(sql, mail, issued, 'customer', log))
      .resolves.toEqual({ ...issued, delivery: 'not_confirmed' });
    expect(mail).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(2);
    for (const [message] of log.mock.calls) {
      expect(message).not.toContain('sensitive database detail');
      expect(message).not.toContain('synthetic-token');
    }
  });

  it('records provider acceptance without logging the invitation or recipient', async () => {
    const { db } = database();
    const saved: unknown[] = [];
    const sql: TokenSql = {
      $queryRaw: async <T>(parts: TemplateStringsArray, ...values: unknown[]): Promise<T> => {
        if (parts.join('?').includes('UPDATE administrator_invitations')) {
          saved.push(values[0]);
          return [{ id: 'synthetic-id' }] as T;
        }
        return [{ recipient_email: 'owner@example.invalid', workshop_name: 'Synthetic' }] as T;
      },
    };
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ status: { code: 200 } }));
    const log = vi.fn();
    const issued = { link: 'https://tailor.example.invalid/invitacion#synthetic-token',
      expiresAt: new Date('2031-02-01T04:30:00Z') };
    expect(await deliverInvitation(sql, () => new ZohoMail(config(), db, fetcher), issued, 'owner', log))
      .toEqual({ ...issued, delivery: 'accepted' });
    expect(saved).toEqual(['accepted']);
    expect(log).not.toHaveBeenCalled();
  });

  it('surfaces failed delivery of a customer verification message', async () => {
    const { db } = database();
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(new ZohoMail(config(), db, fetcher).sendCustomerEmailVerification(
      'new@example.invalid', 'Taller', 'https://tailor.example.invalid/cambio-correo#synthetic-token',
    )).rejects.toThrow('Zoho Mail delivery failed');
  });

  it('records an unconfirmed notice without blocking a successfully accepted verification', async () => {
    const { db, sql } = database();
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ status: { code: 200 } }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const service = new CustomerEmailChangeService({ ...db, ...sql });
    const record = vi.spyOn(service, 'recordDelivery').mockResolvedValue();
    const log = vi.fn();
    const result = await deliverCustomerEmailChange(service, () => new ZohoMail(config(), db, fetcher), {
      id: 'synthetic-id', token: 'synthetic-token', previousEmail: 'old@example.invalid', workshopName: 'Taller',
    }, 'new@example.invalid', 'https://tailor.example.invalid', log);
    expect(result).toEqual({ verificationDelivery: 'accepted', previousNotification: 'not_confirmed' });
    expect(record.mock.calls).toEqual([
      ['synthetic-id', 'verification', 'accepted'], ['synthetic-id', 'previous', 'not_confirmed'],
    ]);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).not.toContain('synthetic-token');
  });

  it('uses the correct Australian Zoho Mail domain', () => {
    const australian = readMailConfig({
      ZOHO_REGION: 'au', ZOHO_MAIL_ACCOUNT_ID: '12345',
      ZOHO_MAIL_FROM: 'sender@example.invalid', ZOHO_MAIL_TO: 'recipient@example.invalid',
      ZOHO_MAIL_CONFIRMATION_FROM: 'noreply@example.invalid',
      ZOHO_MAIL_CACHE_KEY: Buffer.alloc(32, 1).toString('base64url'),
      ZOHO_CLIENT_ID: 'synthetic-client', ZOHO_CLIENT_SECRET: 'synthetic-secret',
      ZOHO_REFRESH_TOKEN: 'synthetic-refresh',
    });
    expect(australian.mailOrigin).toBe('https://mail.zoho.com.au');
  });

  it('accepts explicit matching Zoho domains without a region', () => {
    const configured = readMailConfig({
      ...settings, ZOHO_REGION: '',
      ZOHO_ACCOUNTS_DOMAIN: 'https://accounts.zoho.com/',
      ZOHO_API_DOMAIN: 'https://mail.zoho.com',
    });
    expect(configured.accountsOrigin).toBe('https://accounts.zoho.com');
    expect(configured.mailOrigin).toBe('https://mail.zoho.com');
  });

  it.each([
    [{ ZOHO_ACCOUNTS_DOMAIN: 'https://accounts.zoho.com' }, 'ZOHO_API_DOMAIN'],
    [{ ZOHO_API_DOMAIN: 'https://mail.zoho.com' }, 'ZOHO_ACCOUNTS_DOMAIN'],
    [{ ZOHO_ACCOUNTS_DOMAIN: 'https://accounts.zoho.com.evil.invalid', ZOHO_API_DOMAIN: 'https://mail.zoho.com' }, 'ZOHO_ACCOUNTS_DOMAIN'],
    [{ ZOHO_ACCOUNTS_DOMAIN: 'https://accounts.zoho.com', ZOHO_API_DOMAIN: 'https://mail.zoho.eu' }, 'ZOHO_API_DOMAIN'],
    [{ ZOHO_ACCOUNTS_DOMAIN: 'https://accounts.zoho.eu', ZOHO_API_DOMAIN: 'https://mail.zoho.eu', ZOHO_REGION: 'us' }, 'ZOHO_REGION'],
  ])('rejects invalid or conflicting explicit domains', (domains, field) => {
    try {
      readMailConfig({ ...settings, ...domains });
      throw new Error('Expected configuration validation to fail');
    } catch (error) {
      expect(describeMailFailure(error)).toBe(`invalid or missing configuration: ${field}`);
    }
  });

  it.each([
    ['ZOHO_REGION', 'invalid-region'],
    ['ZOHO_MAIL_ACCOUNT_ID', ''],
    ['ZOHO_MAIL_CACHE_KEY', 'invalid-key'],
    ['ZOHO_REFRESH_TOKEN', ''],
  ])('reports only the name of an invalid configuration field: %s', (field, value) => {
    try {
      readMailConfig({ ...settings, [field]: value });
      throw new Error('Expected configuration validation to fail');
    } catch (error) {
      expect(describeMailFailure(error)).toBe(`invalid or missing configuration: ${field}`);
      expect(describeMailFailure(error)).not.toContain('synthetic-secret');
    }
  });

  it('distinguishes authorization failures without exposing provider responses', async () => {
    const { db } = database();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ error: 'synthetic-sensitive-provider-response' }),
    );
    const error: unknown = await new ZohoMail(config(), db, fetcher).send(access).catch((failure: unknown) => failure);
    expect(describeMailFailure(error)).toBe('Zoho authorization failed');
    expect(describeMailFailure(new Error('synthetic-secret'))).toBe('unexpected internal error');
  });

  it('does not report success when Zoho rejects the request or returns an error body', async () => {
    const { db } = database();
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ status: { code: 500 } }));
    await expect(new ZohoMail(config(), db, fetcher).send(access)).rejects.toThrow('Zoho Mail delivery failed');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reports an uncertain confirmation separately after the team notification succeeds', async () => {
    const { db } = database();
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ status: { code: 200 } }))
      .mockRejectedValueOnce(new Error('Synthetic network error'));
    await expect(new ZohoMail(config(), db, fetcher).send(access)).resolves.toEqual({ confirmationSent: false });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('discards a rejected token so a later request can obtain a fresh one', async () => {
    const { db } = database();
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'expired-token', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'fresh-token', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ status: { code: 200 } }))
      .mockResolvedValueOnce(Response.json({ status: { code: 200 } }));
    const mail = new ZohoMail(config(), db, fetcher);
    await expect(mail.send(access)).rejects.toThrow('Zoho Mail delivery failed');
    await expect(mail.send(access)).resolves.toEqual({ confirmationSent: true });
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it('rejects invalid origin and invalid bodies before touching the database', async () => {
    const connect = vi.fn();
    const module = await Test.createTestingModule({
      controllers: [PublicRequestsController],
      providers: [
        { provide: CONFIGURATION, useValue: { frontendOrigin: 'https://example.invalid' } },
        { provide: Database, useValue: { pool: { connect } } },
      ],
    }).compile();
    const app = module.createNestApplication();
    await app.init();
    await request(app.getHttpServer()).post('/public/requests').set('Origin', 'https://other.invalid').send(access).expect(403);
    await request(app.getHttpServer()).post('/public/requests').set('Origin', 'https://example.invalid').send({ ...access, phone: '' }).expect(400);
    expect(connect).not.toHaveBeenCalled();
    await app.close();
  }, 30000);

  it('uses the PostgreSQL transaction adapter to send an authorized request in Nest', async () => {
    const env = {
      ZOHO_REGION: 'us', ZOHO_MAIL_ACCOUNT_ID: '12345',
      ZOHO_MAIL_FROM: 'sender@example.invalid', ZOHO_MAIL_TO: 'recipient@example.invalid',
      ZOHO_MAIL_CONFIRMATION_FROM: 'noreply@example.invalid',
      ZOHO_MAIL_CACHE_KEY: Buffer.alloc(32, 1).toString('base64url'),
      ZOHO_CLIENT_ID: 'synthetic-client', ZOHO_CLIENT_SECRET: 'synthetic-secret',
      ZOHO_REFRESH_TOKEN: 'synthetic-refresh',
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ status: { code: 200 } }))
      .mockResolvedValueOnce(Response.json({ status: { code: 200 } }));
    vi.stubGlobal('fetch', fetcher);
    const query = vi.fn<(text: string, values?: unknown[]) => Promise<{ rows: never[] }>>().mockResolvedValue({ rows: [] });
    const release = vi.fn();
    const module = await Test.createTestingModule({
      controllers: [PublicRequestsController],
      providers: [
        { provide: CONFIGURATION, useValue: { frontendOrigin: 'https://example.invalid' } },
        { provide: Database, useValue: { pool: { connect: async () => ({ query, release }) } } },
      ],
    }).compile();
    const app = module.createNestApplication();
    await app.init();
    const response = await request(app.getHttpServer()).post('/public/requests')
      .set('Origin', 'https://example.invalid').send(access).expect(201);
    expect(response.body).toEqual({ sent: true, confirmationSent: true });
    const insert = query.mock.calls.find(([text]) => String(text).includes('INSERT INTO zoho_mail_tokens'));
    expect(insert?.[0]).toContain("decode($2, 'base64')");
    expect(query.mock.calls.some(([text]) => text === 'COMMIT')).toBe(true);
    expect(release).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(3);
    fetcher.mockResolvedValueOnce(Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ status: { code: 200 } }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const partial = await request(app.getHttpServer()).post('/public/requests')
      .set('Origin', 'https://example.invalid').send(access).expect(202);
    expect(partial.body).toEqual({ sent: true, confirmationSent: false });
    await app.close();
  }, 30000);
});

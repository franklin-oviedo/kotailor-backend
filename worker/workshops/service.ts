import { createHash, randomBytes } from 'node:crypto';
import {
  customerAcceptanceSchema, CustomerInvitationChoice,
  type platformInvitationSchema, PlatformInviteKind,
} from '../../src/workshops/invitation.schema.js';
import type { z } from 'zod';

export interface SqlClient {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): PromiseLike<T>;
}

export interface WorkshopsDatabase extends SqlClient {
  $transaction<T>(
    callback: (tx: SqlClient) => Promise<T>,
    options?: { timeout?: number; maxWait?: number; isolationLevel?: 'ReadCommitted' | 'RepeatableRead' | 'Serializable' },
  ): Promise<T>;
  $disconnect(): Promise<void>;
}

export class WorkshopError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 409, message: string) { super(message); }
}

const transactionOptions = { timeout: 15_000, maxWait: 10_000 };
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');
const token = (): string => randomBytes(32).toString('base64url');
const forbidden = (message: string): never => { throw new WorkshopError(403, message); };
const invalid = (message: string): never => { throw new WorkshopError(400, message); };

type PlatformInput = z.infer<typeof platformInvitationSchema>;
type Invitation = {
  id: string; kind: string; workshop_id: string | null; role: string | null;
  accepted_by: string | null; issued_by_platform: boolean; created_by: string;
};
type CustomerInvitation = {
  id: string; workshop_id: string; created_by: string; accepted_by: string | null; customer_id: string | null;
};
type Expiry = { expiresAt: Date };
type Id = { id: string };

export class WorkshopsService {
  constructor(private readonly db: WorkshopsDatabase, private readonly frontendOrigin: string) {}

  private async createInvitation(tx: SqlClient, email: string, workshopId: string | null, issuer: string, platform: boolean) {
    const raw = token();
    const policy = await tx.$queryRaw<{ ttl_hours: number }[]>`
      SELECT ttl_hours FROM administrator_invitation_policy WHERE id = true
    `;
    if (!policy.length) throw new Error('Invitation policy is missing');
    const rows = await tx.$queryRaw<Expiry[]>`
      INSERT INTO administrator_invitations
      (token_hash, recipient_email, kind, workshop_id, role, created_by, issued_by_platform, expires_at)
      VALUES (${hashToken(raw)}, ${email}, ${workshopId ? 'workshop_member' : 'workshop_creator'}::administrator_invitation_kind,
        ${workshopId}::uuid, ${workshopId ? 'owner' : null}::membership_role, ${issuer}::uuid, ${platform},
        now() + (${policy[0].ttl_hours}::int * interval '1 hour'))
      RETURNING expires_at AS "expiresAt"
    `;
    return { link: `${this.frontendOrigin}/invitacion#${raw}`, expiresAt: rows[0].expiresAt };
  }

  async invitePlatform(userId: string, input: PlatformInput) {
    return this.db.$transaction(async (tx) => {
      const admin = await tx.$queryRaw<Id[]>`SELECT user_id AS id FROM platform_administrators WHERE user_id = ${userId}::uuid FOR SHARE`;
      if (!admin.length) return forbidden('Platform administrator required');
      let workshopId: string | null = null;
      if (input.kind === PlatformInviteKind.CreateWorkshop) {
        const rows = await tx.$queryRaw<Id[]>`INSERT INTO workshops (name) VALUES (${input.workshopName}) RETURNING id`;
        workshopId = rows[0].id;
      }
      return this.createInvitation(tx, input.email, workshopId, userId, true);
    }, transactionOptions);
  }

  async inviteOwner(userId: string, workshopId: string, email: string) {
    return this.db.$transaction(async (tx) => {
      const membership = await tx.$queryRaw<Id[]>`
        SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${workshopId}::uuid
        AND user_id = ${userId}::uuid AND role = 'owner' FOR SHARE
      `;
      if (!membership.length) return forbidden('Workshop administrator required');
      return this.createInvitation(tx, email, workshopId, userId, false);
    }, transactionOptions);
  }

  async inviteCustomer(userId: string, workshopId: string, email: string) {
    const raw = token();
    const rows = await this.db.$queryRaw<Expiry[]>`
      INSERT INTO customer_invitations (token_hash, recipient_email, workshop_id, created_by, expires_at)
      SELECT ${hashToken(raw)}, ${email}, m.workshop_id, m.user_id, now() + (p.ttl_hours * interval '1 hour')
      FROM workshop_memberships m CROSS JOIN administrator_invitation_policy p
      WHERE m.workshop_id = ${workshopId}::uuid AND m.user_id = ${userId}::uuid AND m.role IN ('owner', 'manager')
      RETURNING expires_at AS "expiresAt"
    `;
    if (!rows.length) return forbidden('Workshop manager required');
    return { link: `${this.frontendOrigin}/invitacion#${raw}`, expiresAt: rows[0].expiresAt };
  }

  async checkInvitation(hash: string): Promise<void> {
    const rows = await this.db.$queryRaw<{ present: number }[]>`
      SELECT 1 AS present FROM administrator_invitations WHERE token_hash = ${hash} AND expires_at > now()
      UNION ALL SELECT 1 AS present FROM customer_invitations WHERE token_hash = ${hash} AND expires_at > now()
    `;
    if (!rows.length) invalid('Invitation unavailable');
  }

  async pending(userId: string, hash: string | null) {
    const admin = await this.db.$queryRaw<{ kind: string; workshopName: string | null; expiresAt: Date }[]>`
      SELECT i.kind, w.name AS "workshopName", i.expires_at AS "expiresAt"
      FROM administrator_invitations i JOIN app_users u ON u.id = ${userId}::uuid
      LEFT JOIN workshops w ON w.id = i.workshop_id
      WHERE i.token_hash = ${hash} AND lower(i.recipient_email) = lower(u.email)
        AND i.expires_at > now() AND (i.accepted_at IS NULL OR i.accepted_by = u.id)
    `;
    if (admin.length) return admin[0];
    const rows = await this.db.$queryRaw<{
      kind: string; workshopName: string; expiresAt: Date; workshopId: string;
      acceptedBy: string | null; alreadyLinked: boolean; acceptedLinkExists: boolean;
    }[]>`
      SELECT 'customer' AS kind, w.name AS "workshopName", i.expires_at AS "expiresAt",
        i.workshop_id AS "workshopId", i.accepted_by AS "acceptedBy",
        EXISTS (SELECT 1 FROM customer_account_links l
          WHERE l.workshop_id = i.workshop_id AND l.user_id = u.id) AS "alreadyLinked",
        EXISTS (SELECT 1 FROM customer_account_links l
          WHERE l.customer_id = i.customer_id AND l.user_id = u.id) AS "acceptedLinkExists"
      FROM customer_invitations i JOIN app_users u ON u.id = ${userId}::uuid
      JOIN workshops w ON w.id = i.workshop_id
      WHERE i.token_hash = ${hash} AND lower(i.recipient_email) = lower(u.email)
        AND i.expires_at > now() AND (i.accepted_at IS NULL OR i.accepted_by = u.id)
        AND (i.accepted_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = i.workshop_id
          AND m.user_id = i.created_by AND m.role IN ('owner', 'manager')))
    `;
    const invitation = rows[0];
    if (!invitation) return forbidden('Invitation unavailable for this account');
    if (invitation.acceptedBy && !invitation.acceptedLinkExists) return forbidden('Customer association is no longer available');
    const candidates = await this.db.$queryRaw<{ id: string; name: string }[]>`
      SELECT c.id, c.name FROM customers c JOIN app_users u ON u.id = ${userId}::uuid
      LEFT JOIN customer_account_links l ON l.customer_id = c.id
      WHERE c.workshop_id = ${invitation.workshopId}::uuid AND lower(c.email) = lower(u.email)
        AND (l.user_id IS NULL OR l.user_id = u.id)
      ORDER BY c.name, c.id LIMIT 101
    `;
    return { kind: 'customer', workshopName: invitation.workshopName, expiresAt: invitation.expiresAt,
      candidates: candidates.slice(0, 100), hasMore: candidates.length > 100,
      accepted: Boolean(invitation.acceptedBy), alreadyLinked: invitation.alreadyLinked };
  }

  async accept(userId: string, hash: string | null, body: unknown) {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Invitation[]>`
        SELECT i.id, i.kind, i.workshop_id, i.role, i.accepted_by, i.issued_by_platform, i.created_by
        FROM administrator_invitations i JOIN app_users u ON u.id = ${userId}::uuid
        WHERE i.token_hash = ${hash} AND lower(i.recipient_email) = lower(u.email) AND i.expires_at > now()
        FOR UPDATE OF i
      `;
      if (!rows.length) return this.acceptCustomer(tx, userId, hash, body);
      const invitation = rows[0];
      if (invitation.accepted_by && invitation.accepted_by !== userId) return forbidden('Invitation unavailable for this account');
      if (!invitation.accepted_by) {
        const issuer = invitation.issued_by_platform
          ? await tx.$queryRaw<Id[]>`SELECT user_id AS id FROM platform_administrators WHERE user_id = ${invitation.created_by}::uuid FOR SHARE`
          : await tx.$queryRaw<Id[]>`
            SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${invitation.workshop_id}::uuid
            AND user_id = ${invitation.created_by}::uuid AND role = 'owner' FOR SHARE
          `;
        if (!issuer.length) return forbidden('Invitation is no longer authorized');
        if (invitation.kind === 'workshop_creator') {
          await tx.$queryRaw<Id[]>`
            INSERT INTO workshop_creation_grants (user_id, invitation_id)
            VALUES (${userId}::uuid, ${invitation.id}::uuid) RETURNING user_id AS id
          `;
        } else {
          await tx.$queryRaw<Id[]>`
            INSERT INTO workshop_memberships (workshop_id, user_id, role)
            VALUES (${invitation.workshop_id}::uuid, ${userId}::uuid, ${invitation.role}::membership_role)
            ON CONFLICT (workshop_id, user_id) DO UPDATE SET role = EXCLUDED.role RETURNING user_id AS id
          `;
        }
        await tx.$queryRaw<Id[]>`
          UPDATE administrator_invitations SET accepted_at = now(), accepted_by = ${userId}::uuid
          WHERE id = ${invitation.id}::uuid RETURNING id
        `;
      }
      return { kind: invitation.kind, workshopId: invitation.workshop_id };
    }, transactionOptions);
  }

  private async acceptCustomer(tx: SqlClient, userId: string, hash: string | null, body: unknown) {
    const rows = await tx.$queryRaw<CustomerInvitation[]>`
      SELECT i.id, i.workshop_id, i.created_by, i.accepted_by, i.customer_id
      FROM customer_invitations i JOIN app_users u ON u.id = ${userId}::uuid
      WHERE i.token_hash = ${hash} AND lower(i.recipient_email) = lower(u.email) AND i.expires_at > now()
      FOR UPDATE OF i
    `;
    const invitation = rows[0];
    if (!invitation) return forbidden('Invitation unavailable for this account');
    if (invitation.accepted_by) {
      if (invitation.accepted_by !== userId) return forbidden('Invitation unavailable for this account');
      const link = await tx.$queryRaw<Id[]>`
        SELECT customer_id AS id FROM customer_account_links
        WHERE customer_id = ${invitation.customer_id}::uuid AND user_id = ${userId}::uuid
      `;
      if (!link.length) return forbidden('Customer association is no longer available');
      return { kind: 'customer', workshopId: invitation.workshop_id, customerId: invitation.customer_id };
    }
    const parsed = customerAcceptanceSchema.safeParse(body);
    if (!parsed.success) return invalid('Invalid customer selection');
    const issuer = await tx.$queryRaw<Id[]>`
      SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${invitation.workshop_id}::uuid
      AND user_id = ${invitation.created_by}::uuid AND role IN ('owner', 'manager') FOR SHARE
    `;
    if (!issuer.length) return forbidden('Invitation is no longer authorized');
    await tx.$queryRaw<Id[]>`SELECT id FROM workshops WHERE id = ${invitation.workshop_id}::uuid FOR UPDATE`;
    const existing = await tx.$queryRaw<{ customer_id: string }[]>`
      SELECT customer_id FROM customer_account_links WHERE workshop_id = ${invitation.workshop_id}::uuid AND user_id = ${userId}::uuid
    `;
    if (existing.length) throw new WorkshopError(409, 'Account already linked to this workshop');
    let customerId: string;
    if (parsed.data.choice === CustomerInvitationChoice.Existing) {
      const customer = await tx.$queryRaw<Id[]>`
        SELECT c.id FROM customers c JOIN app_users u ON u.id = ${userId}::uuid
        LEFT JOIN customer_account_links l ON l.customer_id = c.id
        WHERE c.workshop_id = ${invitation.workshop_id}::uuid AND c.id = ${parsed.data.customerId}::uuid
          AND lower(c.email) = lower(u.email) AND l.customer_id IS NULL FOR UPDATE OF c
      `;
      if (!customer.length) return forbidden('Customer record unavailable for this account');
      customerId = customer[0].id;
    } else {
      const customer = await tx.$queryRaw<Id[]>`
        INSERT INTO customers (workshop_id, name, phone, email, kind)
        SELECT ${invitation.workshop_id}::uuid, ${parsed.data.name}, ${parsed.data.phone}, email, 'person'
        FROM app_users WHERE id = ${userId}::uuid RETURNING id
      `;
      customerId = customer[0].id;
    }
    await tx.$queryRaw<Id[]>`
      INSERT INTO customer_account_links (customer_id, workshop_id, user_id)
      VALUES (${customerId}::uuid, ${invitation.workshop_id}::uuid, ${userId}::uuid) RETURNING customer_id AS id
    `;
    await tx.$queryRaw<Id[]>`
      UPDATE customer_invitations SET accepted_at = now(), accepted_by = ${userId}::uuid, customer_id = ${customerId}::uuid
      WHERE id = ${invitation.id}::uuid RETURNING id
    `;
    return { kind: 'customer', workshopId: invitation.workshop_id, customerId };
  }

  async creationPermission(userId: string) {
    const grants = await this.db.$queryRaw<Id[]>`
      SELECT invitation_id AS id FROM workshop_creation_grants WHERE user_id = ${userId}::uuid AND used_at IS NULL LIMIT 1
    `;
    return { canCreate: grants.length > 0 };
  }

  async createWorkshop(userId: string, name: string) {
    return this.db.$transaction(async (tx) => {
      const grant = await tx.$queryRaw<{ invitation_id: string }[]>`
        SELECT invitation_id FROM workshop_creation_grants WHERE user_id = ${userId}::uuid AND used_at IS NULL
        ORDER BY invitation_id LIMIT 1 FOR UPDATE
      `;
      if (!grant.length) return forbidden('Workshop creation invitation required');
      const workshop = await tx.$queryRaw<{ id: string; name: string }[]>`
        INSERT INTO workshops (name) VALUES (${name}) RETURNING id, name
      `;
      await tx.$queryRaw<Id[]>`
        INSERT INTO workshop_memberships (workshop_id, user_id, role)
        VALUES (${workshop[0].id}::uuid, ${userId}::uuid, 'owner') RETURNING user_id AS id
      `;
      await tx.$queryRaw<Id[]>`
        UPDATE workshop_creation_grants SET used_at = now()
        WHERE user_id = ${userId}::uuid AND invitation_id = ${grant[0].invitation_id}::uuid RETURNING user_id AS id
      `;
      return workshop[0];
    }, transactionOptions);
  }
}

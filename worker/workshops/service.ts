import { createHash, randomBytes } from 'node:crypto';
import {
  customerAcceptanceSchema, invitationEmailSchema,
  type platformInvitationSchema, PlatformInviteKind,
} from '../../src/workshops/invitation.schema.js';
import { CustomerEmailChangeError, CustomerEmailChangeService } from '../../src/customers/customer-email-change.service.js';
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
  id: string; workshop_id: string; created_by: string; customer_id: string;
};
type Expiry = { expiresAt: Date };
type IssuedExpiry = Expiry & { id: string };
type Id = { id: string };

export class WorkshopsService {
  constructor(private readonly db: WorkshopsDatabase, private readonly frontendOrigin: string) {}

  private async createInvitation(tx: SqlClient, email: string, workshopId: string | null, issuer: string,
    platform: boolean, role: 'owner' | 'staff' = 'owner') {
    const raw = token();
    const policy = await tx.$queryRaw<{ ttl_hours: number }[]>`
      SELECT ttl_hours FROM administrator_invitation_policy WHERE id = true
    `;
    if (!policy.length) throw new Error('Invitation policy is missing');
    const rows = await tx.$queryRaw<IssuedExpiry[]>`
      INSERT INTO administrator_invitations
      (token_hash, recipient_email, kind, workshop_id, role, created_by, issued_by_platform, expires_at)
      VALUES (${hashToken(raw)}, ${email}, ${workshopId ? 'workshop_member' : 'workshop_creator'}::administrator_invitation_kind,
        ${workshopId}::uuid, ${workshopId ? role : null}::membership_role, ${issuer}::uuid, ${platform},
        now() + (${policy[0].ttl_hours}::int * interval '1 hour'))
      RETURNING id, expires_at AS "expiresAt"
    `;
    return { id: rows[0].id, link: `${this.frontendOrigin}/invitacion#${raw}`, expiresAt: rows[0].expiresAt };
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

  async inviteOwner(userId: string, workshopId: string, email: string, resend = false) {
    return this.inviteMember(userId, workshopId, email, 'owner', resend);
  }

  async inviteStaff(userId: string, workshopId: string, email: string, resend = false) {
    return this.inviteMember(userId, workshopId, email, 'staff', resend);
  }

  private async inviteMember(userId: string, workshopId: string, email: string, role: 'owner' | 'staff', resend: boolean) {
    return this.db.$transaction(async (tx) => {
      const membership = await tx.$queryRaw<Id[]>`
        SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${workshopId}::uuid
        AND user_id = ${userId}::uuid AND role = 'owner'
      `;
      if (!membership.length) return forbidden('Workshop administrator required');
      await tx.$queryRaw<Id[]>`SELECT id FROM workshops WHERE id = ${workshopId}::uuid FOR UPDATE`;
      const currentMembership = await tx.$queryRaw<Id[]>`
        SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${workshopId}::uuid
        AND user_id = ${userId}::uuid AND role = 'owner' FOR SHARE
      `;
      if (!currentMembership.length) return forbidden('Workshop administrator required');
      if (resend) {
        await tx.$queryRaw<Id[]>`
          UPDATE administrator_invitations SET expires_at=statement_timestamp(), revoked_at=statement_timestamp(), revoked_by=${userId}::uuid
          WHERE workshop_id=${workshopId}::uuid AND lower(recipient_email)=lower(${email})
            AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp() RETURNING id
        `;
      }
      await this.requireAdministratorCapacity(tx, workshopId, null);
      return this.createInvitation(tx, email, workshopId, userId, false, role);
    }, transactionOptions);
  }

  async inviteCustomer(userId: string, workshopId: string, customerId: string, resend = false) {
    return this.db.$transaction(async (tx) => {
      const membership = await tx.$queryRaw<Id[]>`
        SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${workshopId}::uuid
          AND user_id = ${userId}::uuid AND role IN ('owner', 'manager')
      `;
      if (!membership.length) return forbidden('Customer unavailable');
      await tx.$queryRaw<Id[]>`SELECT id FROM workshops WHERE id = ${workshopId}::uuid FOR UPDATE`;
      const currentMembership = await tx.$queryRaw<Id[]>`
        SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${workshopId}::uuid
          AND user_id = ${userId}::uuid AND role IN ('owner', 'manager') FOR SHARE
      `;
      if (!currentMembership.length) return forbidden('Customer unavailable');
      const customers = await tx.$queryRaw<{ email: string | null }[]>`
        SELECT email FROM customers WHERE id = ${customerId}::uuid AND workshop_id = ${workshopId}::uuid FOR UPDATE
      `;
      if (!customers.length) return forbidden('Customer unavailable');
      const email = invitationEmailSchema.safeParse(customers[0].email);
      if (!email.success) return invalid('Customer must have a valid email');
      const linked = await tx.$queryRaw<Id[]>`
        SELECT customer_id AS id FROM customer_account_links WHERE customer_id = ${customerId}::uuid
      `;
      if (linked.length) throw new WorkshopError(409, 'Customer already linked');
      const pendingEmail = await tx.$queryRaw<Id[]>`
        SELECT id FROM customer_email_changes WHERE customer_id = ${customerId}::uuid
          AND workshop_id = ${workshopId}::uuid AND cancelled_at IS NULL AND verified_at IS NULL
      `;
      if (pendingEmail.length) throw new WorkshopError(409, 'Customer email verification pending');
      if (resend) {
        await tx.$queryRaw<Id[]>`
          UPDATE customer_invitations SET revoked_at=clock_timestamp(), revoked_by=${userId}::uuid
          WHERE customer_id=${customerId}::uuid AND workshop_id=${workshopId}::uuid
            AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp() RETURNING id
        `;
      }
      const raw = token();
      const rows = await tx.$queryRaw<Expiry[]>`
        INSERT INTO customer_invitations (token_hash, recipient_email, workshop_id, customer_id, created_by, expires_at)
        SELECT ${hashToken(raw)}, ${email.data}, ${workshopId}::uuid, ${customerId}::uuid, ${userId}::uuid,
          now() + (ttl_hours * interval '1 hour')
        FROM administrator_invitation_policy WHERE id = true RETURNING expires_at AS "expiresAt"
      `;
      if (!rows.length) throw new Error('Invitation policy is missing');
      return { link: `${this.frontendOrigin}/invitacion#${raw}`, expiresAt: rows[0].expiresAt };
    }, transactionOptions);
  }

  async customerInvitationStatus(userId: string, workshopId: string, customerId: string) {
    const rows = await this.db.$queryRaw<{ pendingCount: number }[]>`
      SELECT count(i.id)::int AS "pendingCount"
      FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
      LEFT JOIN customer_invitations i ON i.customer_id = c.id AND i.workshop_id = c.workshop_id
        AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
      WHERE c.id = ${customerId}::uuid AND c.workshop_id = ${workshopId}::uuid
        AND m.user_id = ${userId}::uuid AND m.role IN ('owner', 'manager')
      GROUP BY c.id
    `;
    if (!rows.length) return forbidden('Customer unavailable');
    return rows[0];
  }

  async customerPortalAccess(userId: string, workshopId: string, customerId: string) {
    const rows = await this.db.$queryRaw<{ status: string }[]>`
      SELECT CASE WHEN l.customer_id IS NULL THEN 'NOT_LINKED'
        WHEN l.suspended_at IS NULL THEN 'ACTIVE' ELSE 'SUSPENDED' END AS status
      FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
      LEFT JOIN customer_account_links l ON l.customer_id = c.id AND l.workshop_id = c.workshop_id
      WHERE c.id = ${customerId}::uuid AND c.workshop_id = ${workshopId}::uuid
        AND m.user_id = ${userId}::uuid AND m.role = 'owner'
    `;
    if (!rows.length) return forbidden('Customer unavailable');
    return rows[0];
  }

  async changeCustomerPortalAccess(userId: string, workshopId: string, customerId: string, action: 'suspend' | 'reactivate') {
    return this.db.$transaction(async (tx) => {
      const membership = await tx.$queryRaw<Id[]>`
        SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${workshopId}::uuid
          AND user_id = ${userId}::uuid AND role = 'owner' FOR SHARE
      `;
      if (!membership.length) return forbidden('Workshop owner required');
      const links = await tx.$queryRaw<{ user_id: string; suspended_at: Date | null; suspension_reason: string | null }[]>`
        SELECT user_id, suspended_at, suspension_reason FROM customer_account_links
        WHERE workshop_id = ${workshopId}::uuid AND customer_id = ${customerId}::uuid FOR UPDATE
      `;
      const link = links[0];
      if (!link) return forbidden('Customer link unavailable');
      if (action === 'reactivate') {
        const identity = await tx.$queryRaw<{ email_matches: boolean }[]>`
          SELECT lower(c.email) = lower(u.email) AS email_matches FROM customers c
          JOIN app_users u ON u.id = ${link.user_id}::uuid
          WHERE c.id = ${customerId}::uuid AND c.workshop_id = ${workshopId}::uuid FOR SHARE OF c, u
        `;
        if (!identity[0]?.email_matches || link.suspension_reason === 'email_change') {
          throw new WorkshopError(409, 'Customer email requires verification');
        }
      }
      const change = action === 'suspend' ? link.suspended_at === null : link.suspended_at !== null;
      if (change) {
        await tx.$queryRaw<Id[]>`
          UPDATE customer_account_links SET suspended_at = CASE WHEN ${action === 'suspend'}::boolean THEN now() ELSE NULL END,
            suspended_by = CASE WHEN ${action === 'suspend'}::boolean THEN ${userId}::uuid ELSE NULL END,
            suspension_reason = CASE WHEN ${action === 'suspend'}::boolean THEN 'manual' ELSE NULL END
          WHERE workshop_id = ${workshopId}::uuid AND customer_id = ${customerId}::uuid RETURNING customer_id AS id
        `;
        await tx.$queryRaw<Id[]>`
          INSERT INTO customer_portal_access_events (workshop_id, customer_id, actor_id, action)
          VALUES (${workshopId}::uuid, ${customerId}::uuid, ${userId}::uuid,
            ${action === 'suspend' ? 'suspended' : 'reactivated'}) RETURNING id
        `;
      }
      if (action === 'suspend') {
        await tx.$queryRaw<Id[]>`
          UPDATE app_users SET portal_sessions_revoked_at_ms =
            GREATEST(portal_sessions_revoked_at_ms, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint)
          WHERE id = ${link.user_id}::uuid RETURNING id
        `;
        await tx.$queryRaw<{ sid: string }[]>`
          DELETE FROM sessions WHERE sess->>'userId' = ${link.user_id} AND sess->>'authDestination' = 'client_portal' RETURNING sid
        `;
      }
      return { status: action === 'suspend' ? 'SUSPENDED' : 'ACTIVE' };
    }, transactionOptions);
  }

  async revokeCustomerInvitations(userId: string, workshopId: string, customerId: string) {
    return this.db.$transaction(async (tx) => {
      const membership = await tx.$queryRaw<Id[]>`
        SELECT c.id FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
        WHERE c.id = ${customerId}::uuid AND c.workshop_id = ${workshopId}::uuid
          AND m.user_id = ${userId}::uuid AND m.role IN ('owner', 'manager')
        FOR SHARE OF m
      `;
      if (!membership.length) return forbidden('Customer unavailable');
      const revoked = await tx.$queryRaw<Id[]>`
        UPDATE customer_invitations SET revoked_at = now(), revoked_by = ${userId}::uuid
        WHERE customer_id = ${customerId}::uuid AND workshop_id = ${workshopId}::uuid
          AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING id
      `;
      return { revoked: revoked.length };
    }, transactionOptions);
  }

  async checkInvitation(hash: string): Promise<'administrator' | 'customer'> {
    const rows = await this.db.$queryRaw<{ kind: 'administrator' | 'customer' }[]>`
      SELECT 'administrator' AS kind FROM administrator_invitations WHERE token_hash = ${hash} AND expires_at > now()
      UNION ALL SELECT 'customer' AS kind FROM customer_invitations
        WHERE token_hash = ${hash} AND expires_at > now() AND accepted_at IS NULL
          AND revoked_at IS NULL AND customer_id IS NOT NULL
      UNION ALL SELECT 'customer' AS kind FROM customer_email_changes
        WHERE token_hash = ${hash} AND expires_at > clock_timestamp() AND verified_at IS NULL AND cancelled_at IS NULL
    `;
    if (!rows.length) invalid('Invitation unavailable');
    return rows[0].kind;
  }

  async pending(userId: string, hash: string | null) {
    const admin = await this.db.$queryRaw<{ kind: string; role: string | null; workshopName: string | null; expiresAt: Date }[]>`
      SELECT i.kind, i.role, w.name AS "workshopName", i.expires_at AS "expiresAt"
      FROM administrator_invitations i JOIN app_users u ON u.id = ${userId}::uuid
      LEFT JOIN workshops w ON w.id = i.workshop_id
      WHERE i.token_hash = ${hash} AND lower(i.recipient_email) = lower(u.email)
        AND i.expires_at > now() AND (i.accepted_at IS NULL OR i.accepted_by = u.id)
    `;
    if (admin.length) return admin[0];
    const rows = await this.db.$queryRaw<{
      kind: string; workshopName: string; expiresAt: Date; workshopId: string;
      alreadyLinked: boolean;
    }[]>`
      SELECT 'customer' AS kind, w.name AS "workshopName", i.expires_at AS "expiresAt",
        i.workshop_id AS "workshopId",
        EXISTS (SELECT 1 FROM customer_account_links l
          WHERE l.customer_id = i.customer_id AND l.workshop_id = i.workshop_id AND l.user_id = u.id) AS "alreadyLinked"
      FROM customer_invitations i JOIN app_users u ON u.id = ${userId}::uuid
      JOIN customers c ON c.id = i.customer_id AND c.workshop_id = i.workshop_id
      JOIN workshops w ON w.id = i.workshop_id
      WHERE i.token_hash = ${hash} AND lower(i.recipient_email) = lower(u.email)
        AND lower(c.email) = lower(i.recipient_email)
        AND i.expires_at > now() AND i.accepted_at IS NULL AND i.revoked_at IS NULL
        AND EXISTS (
          SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = i.workshop_id
          AND m.user_id = i.created_by AND m.role IN ('owner', 'manager'))
    `;
    const invitation = rows[0];
    if (!invitation) {
      const changes = await this.db.$queryRaw<{ kind: string; workshopName: string; expiresAt: Date }[]>`
        SELECT 'customer_email_change' AS kind, w.name AS "workshopName", e.expires_at AS "expiresAt"
        FROM customer_email_changes e JOIN app_users u ON u.id = ${userId}::uuid
        JOIN customers c ON c.id = e.customer_id AND c.workshop_id = e.workshop_id
        JOIN workshops w ON w.id = e.workshop_id
        WHERE e.token_hash = ${hash} AND lower(e.new_email) = lower(u.email)
          AND c.email IS NOT DISTINCT FROM e.previous_email
          AND e.expires_at > clock_timestamp() AND e.cancelled_at IS NULL AND e.verified_at IS NULL
          AND EXISTS (SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = e.workshop_id
            AND m.user_id = e.requested_by AND m.role IN ('owner', 'manager'))
      `;
      if (!changes.length) return forbidden('Invitation unavailable for this account');
      return changes[0];
    }
    return { kind: 'customer', workshopName: invitation.workshopName, expiresAt: invitation.expiresAt,
      alreadyLinked: invitation.alreadyLinked };
  }

  async accept(userId: string, hash: string | null, body: unknown) {
    const emailChange = await this.db.$queryRaw<Id[]>`SELECT id FROM customer_email_changes WHERE token_hash = ${hash}`;
    if (emailChange.length) {
      if (!customerAcceptanceSchema.safeParse(body).success) return invalid('Invalid request');
      try { return await new CustomerEmailChangeService(this.db).complete(hash, userId); }
      catch (error) {
        if (error instanceof CustomerEmailChangeError) throw new WorkshopError(error.status, error.message);
        throw error;
      }
    }
    return this.db.$transaction(async (tx) => {
      const targets = await tx.$queryRaw<{ id: string; workshop_id: string | null }[]>`
        SELECT i.id, i.workshop_id FROM administrator_invitations i JOIN app_users u ON u.id = ${userId}::uuid
        WHERE i.token_hash = ${hash} AND lower(i.recipient_email) = lower(u.email) AND i.expires_at > clock_timestamp()
      `;
      if (targets[0]?.workshop_id) {
        await tx.$queryRaw<Id[]>`SELECT id FROM workshops WHERE id = ${targets[0].workshop_id}::uuid FOR UPDATE`;
      }
      const rows = await tx.$queryRaw<Invitation[]>`
        SELECT i.id, i.kind, i.workshop_id, i.role, i.accepted_by, i.issued_by_platform, i.created_by
        FROM administrator_invitations i JOIN app_users u ON u.id = ${userId}::uuid
        WHERE i.token_hash = ${hash} AND lower(i.recipient_email) = lower(u.email)
          AND i.id = ${targets[0]?.id ?? null}::uuid
          AND i.workshop_id IS NOT DISTINCT FROM ${targets[0]?.workshop_id ?? null}::uuid
          AND i.expires_at > clock_timestamp()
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
          const access = await tx.$queryRaw<{ allowed: boolean }[]>`
            SELECT workshop_invitation_can_accept(${invitation.workshop_id}::uuid,
              ${invitation.issued_by_platform && invitation.role === 'owner'}::boolean) AS allowed
          `;
          if (!access[0]?.allowed) throw new WorkshopError(409, 'Subscription is expired or read-only');
          await this.requireAdministratorCapacity(tx, invitation.workshop_id!, userId);
          if (invitation.role === 'staff') {
            const existing = await tx.$queryRaw<{ role: string }[]>`
              SELECT role FROM workshop_memberships WHERE workshop_id = ${invitation.workshop_id}::uuid
                AND user_id = ${userId}::uuid FOR UPDATE
            `;
            if (existing.length && existing[0].role !== 'staff') {
              throw new WorkshopError(409, 'Existing membership has another role');
            }
          }
          await tx.$queryRaw<Id[]>`
            INSERT INTO workshop_memberships (workshop_id, user_id, role)
            VALUES (${invitation.workshop_id}::uuid, ${userId}::uuid, ${invitation.role}::membership_role)
            ON CONFLICT (workshop_id, user_id) DO UPDATE SET role = EXCLUDED.role RETURNING user_id AS id
          `;
          if (invitation.role === 'staff') {
            await tx.$queryRaw<Id[]>`
              INSERT INTO workshop_employees (workshop_id, user_id)
              VALUES (${invitation.workshop_id}::uuid, ${userId}::uuid)
              ON CONFLICT (workshop_id, user_id) DO NOTHING RETURNING user_id AS id
            `;
            await tx.$queryRaw<Id[]>`
              INSERT INTO workshop_employee_access_events (workshop_id, user_id, actor_id, action)
              VALUES (${invitation.workshop_id}::uuid, ${userId}::uuid, ${invitation.created_by}::uuid, 'granted')
              RETURNING id
            `;
          }
        }
        await tx.$queryRaw<Id[]>`
          UPDATE administrator_invitations SET accepted_at = now(), accepted_by = ${userId}::uuid
          WHERE id = ${invitation.id}::uuid RETURNING id
        `;
      }
      return { kind: invitation.kind, workshopId: invitation.workshop_id };
    }, transactionOptions);
  }

  private async requireAdministratorCapacity(tx: SqlClient, workshopId: string, userId: string | null): Promise<void> {
    const rows = await tx.$queryRaw<{ available: boolean }[]>`
      SELECT workshop_has_administrator_capacity(${workshopId}::uuid, ${userId}::uuid) AS available
    `;
    if (!rows[0].available) throw new WorkshopError(409, 'Workshop administrator limit reached');
  }

  private async acceptCustomer(tx: SqlClient, userId: string, hash: string | null, body: unknown) {
    const targets = await tx.$queryRaw<CustomerInvitation[]>`
      SELECT i.id, i.workshop_id, i.created_by, i.customer_id
      FROM customer_invitations i JOIN app_users u ON u.id = ${userId}::uuid
      JOIN customers c ON c.id = i.customer_id AND c.workshop_id = i.workshop_id
      WHERE i.token_hash = ${hash} AND lower(i.recipient_email) = lower(u.email)
        AND lower(c.email) = lower(i.recipient_email)
        AND i.expires_at > clock_timestamp() AND i.accepted_at IS NULL AND i.revoked_at IS NULL
    `;
    const target = targets[0];
    if (!target) return forbidden('Invitation unavailable for this account');
    if (!customerAcceptanceSchema.safeParse(body).success) return invalid('Invalid customer selection');
    await tx.$queryRaw<Id[]>`SELECT id FROM workshops WHERE id = ${target.workshop_id}::uuid FOR UPDATE`;
    const access = await tx.$queryRaw<{ allowed: boolean }[]>`
      SELECT workshop_invitation_can_accept(${target.workshop_id}::uuid, false) AS allowed
    `;
    if (!access[0]?.allowed) throw new WorkshopError(409, 'Subscription is expired or read-only');
    const issuer = await tx.$queryRaw<Id[]>`
      SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${target.workshop_id}::uuid
      AND user_id = ${target.created_by}::uuid AND role IN ('owner', 'manager') FOR SHARE
    `;
    if (!issuer.length) return forbidden('Invitation is no longer authorized');
    await tx.$queryRaw<Id[]>`
      SELECT id FROM customers WHERE workshop_id = ${target.workshop_id}::uuid AND id = ${target.customer_id}::uuid FOR UPDATE
    `;
    const rows = await tx.$queryRaw<CustomerInvitation[]>`
      SELECT i.id, i.workshop_id, i.created_by, i.customer_id
      FROM customer_invitations i JOIN app_users u ON u.id = ${userId}::uuid
      JOIN customers c ON c.id = i.customer_id AND c.workshop_id = i.workshop_id
      WHERE i.id = ${target.id}::uuid AND i.token_hash = ${hash}
        AND i.workshop_id = ${target.workshop_id}::uuid AND i.customer_id = ${target.customer_id}::uuid
        AND i.created_by = ${target.created_by}::uuid AND lower(i.recipient_email) = lower(u.email)
        AND lower(c.email) = lower(i.recipient_email)
        AND i.expires_at > clock_timestamp() AND i.accepted_at IS NULL AND i.revoked_at IS NULL FOR UPDATE OF i
    `;
    const invitation = rows[0];
    if (!invitation) return forbidden('Invitation unavailable for this account');
    const existing = await tx.$queryRaw<{ customer_id: string }[]>`
      SELECT customer_id FROM customer_account_links WHERE workshop_id = ${invitation.workshop_id}::uuid AND user_id = ${userId}::uuid
    `;
    if (existing.length) throw new WorkshopError(409, 'Account already linked to this workshop');
    const customer = await tx.$queryRaw<Id[]>`
      SELECT c.id FROM customers c JOIN app_users u ON u.id = ${userId}::uuid
      LEFT JOIN customer_account_links l ON l.customer_id = c.id
      WHERE c.workshop_id = ${invitation.workshop_id}::uuid AND c.id = ${invitation.customer_id}::uuid
        AND lower(c.email) = lower(u.email) AND l.customer_id IS NULL FOR UPDATE OF c
    `;
    if (!customer.length) return forbidden('Customer record unavailable for this account');
    const customerId = invitation.customer_id;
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

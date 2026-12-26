import { createHash, randomBytes } from 'node:crypto';
import type { TaggedDatabase, TaggedSql } from '../database/tagged-database.js';

type Database = TaggedDatabase & TaggedSql;
type Id = { id: string };
type Link = {
  user_id: string;
  suspended_at: Date | null;
  suspended_by: string | null;
  suspension_reason: string | null;
};
type Pending = { manual_suspended_at: Date | null; manual_suspended_by: string | null };
type Change = {
  id: string;
  customer_id: string;
  workshop_id: string;
  requested_by: string;
  original_user_id: string | null;
  previous_email: string | null;
  new_email: string;
  manual_suspended_at: Date | null;
  manual_suspended_by: string | null;
};
export type DeliveryStatus = 'accepted' | 'not_confirmed' | 'not_required';

export class CustomerEmailChangeError extends Error {
  constructor(readonly status: 403 | 409, message: string) { super(message); }
}

export class CustomerEmailChangeService {
  constructor(private readonly db: Database) {}

  async status(workshopId: string, customerId: string, actorId: string) {
    const rows = await this.db.$queryRaw<{
      new_email: string | null; expires_at: Date | null; expired: boolean | null;
      verification_delivery: string | null; previous_notification: string | null;
    }[]>`
      SELECT e.new_email, e.expires_at, e.expires_at <= clock_timestamp() AS expired,
        e.verification_delivery, e.previous_notification
      FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
      LEFT JOIN customer_email_changes e ON e.customer_id = c.id
        AND e.cancelled_at IS NULL AND e.verified_at IS NULL
      WHERE c.id = ${customerId}::uuid AND c.workshop_id = ${workshopId}::uuid
        AND m.user_id = ${actorId}::uuid AND m.role IN ('owner', 'manager')
    `;
    const row = rows[0];
    if (!row) throw new CustomerEmailChangeError(403, 'Customer unavailable');
    return row.new_email === null ? { status: 'none' as const } : {
      status: row.expired ? 'expired' as const : 'pending' as const,
      newEmail: row.new_email, expiresAt: row.expires_at,
      verificationDelivery: row.verification_delivery, previousNotification: row.previous_notification,
    };
  }

  async request(workshopId: string, customerId: string, actorId: string, newEmail: string) {
    const raw = randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(raw).digest('hex');
    return this.db.$transaction(async (tx) => {
      const membership = await tx.$queryRaw<Id[]>`
        SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${workshopId}::uuid
          AND user_id = ${actorId}::uuid AND role IN ('owner', 'manager') FOR SHARE
      `;
      if (!membership.length) throw new CustomerEmailChangeError(403, 'Workshop manager required');
      const customers = await tx.$queryRaw<{ email: string | null; workshop_name: string }[]>`
        SELECT c.email, w.name AS workshop_name FROM customers c JOIN workshops w ON w.id = c.workshop_id
        WHERE c.workshop_id = ${workshopId}::uuid AND c.id = ${customerId}::uuid FOR UPDATE OF c
      `;
      const customer = customers[0];
      if (!customer) throw new CustomerEmailChangeError(403, 'Customer unavailable');
      if (customer.email?.toLowerCase() === newEmail.toLowerCase()) {
        throw new CustomerEmailChangeError(409, 'New email must be different');
      }
      const links = await tx.$queryRaw<Link[]>`
        SELECT user_id, suspended_at, suspended_by, suspension_reason FROM customer_account_links
        WHERE customer_id = ${customerId}::uuid AND workshop_id = ${workshopId}::uuid FOR UPDATE
      `;
      const previous = await tx.$queryRaw<Pending[]>`
        SELECT manual_suspended_at, manual_suspended_by FROM customer_email_changes
        WHERE customer_id = ${customerId}::uuid AND verified_at IS NULL AND cancelled_at IS NULL FOR UPDATE
      `;
      const link = links[0];
      if (link?.suspension_reason === 'email_change' && !previous.length) {
        throw new CustomerEmailChangeError(409, 'Email change state requires review');
      }
      const manualAt = link?.suspension_reason === 'manual' ? link.suspended_at : previous[0]?.manual_suspended_at ?? null;
      const manualBy = link?.suspension_reason === 'manual' ? link.suspended_by : previous[0]?.manual_suspended_by ?? null;
      await tx.$queryRaw<Id[]>`
        UPDATE customer_email_changes SET cancelled_at = now()
        WHERE customer_id = ${customerId}::uuid AND verified_at IS NULL AND cancelled_at IS NULL RETURNING id
      `;
      await tx.$queryRaw<Id[]>`
        UPDATE customer_invitations SET revoked_at = now(), revoked_by = ${actorId}::uuid
        WHERE customer_id = ${customerId}::uuid AND workshop_id = ${workshopId}::uuid
          AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id
      `;
      if (link) {
        await tx.$queryRaw<Id[]>`
          UPDATE customer_account_links SET suspended_at = now(), suspended_by = ${actorId}::uuid,
            suspension_reason = 'email_change'
          WHERE customer_id = ${customerId}::uuid AND workshop_id = ${workshopId}::uuid RETURNING customer_id AS id
        `;
        await tx.$queryRaw<Id[]>`
          UPDATE app_users SET portal_sessions_revoked_at_ms =
            GREATEST(portal_sessions_revoked_at_ms, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint)
          WHERE id = ${link.user_id}::uuid RETURNING id
        `;
        await tx.$queryRaw<{ sid: string }[]>`
          DELETE FROM sessions WHERE sess->>'userId' = ${link.user_id}
            AND sess->>'authDestination' = 'client_portal' RETURNING sid
        `;
      }
      const rows = await tx.$queryRaw<{ id: string; expires_at: Date }[]>`
        INSERT INTO customer_email_changes
          (customer_id, workshop_id, requested_by, original_user_id, previous_email, new_email, token_hash,
           manual_suspended_at, manual_suspended_by, previous_notification)
        VALUES (${customerId}::uuid, ${workshopId}::uuid, ${actorId}::uuid, ${link?.user_id ?? null}::uuid,
          ${customer.email}, ${newEmail}, ${hash}, ${manualAt}, ${manualBy}::uuid,
          ${customer.email ? 'pending' : 'not_required'})
        RETURNING id, expires_at
      `;
      return {
        id: rows[0].id, expiresAt: rows[0].expires_at, token: raw,
        previousEmail: customer.email, workshopName: customer.workshop_name,
      };
    }, { timeout: 15_000, maxWait: 10_000 });
  }

  async recordDelivery(id: string, field: 'verification' | 'previous', status: DeliveryStatus): Promise<void> {
    if (field === 'verification' && status === 'not_required') throw new Error('Verification delivery is required');
    const rows = field === 'verification'
      ? await this.db.$queryRaw<Id[]>`
          UPDATE customer_email_changes SET verification_delivery = ${status} WHERE id = ${id}::uuid RETURNING id
        `
      : await this.db.$queryRaw<Id[]>`
          UPDATE customer_email_changes SET previous_notification = ${status} WHERE id = ${id}::uuid RETURNING id
        `;
    if (!rows.length) throw new Error('Email change request unavailable');
  }

  async complete(hash: string | null, userId: string) {
    return this.db.$transaction(async (tx) => {
      const candidates = await tx.$queryRaw<Change[]>`
        SELECT e.id, e.customer_id, e.workshop_id, e.requested_by, e.original_user_id,
          e.previous_email, e.new_email, e.manual_suspended_at, e.manual_suspended_by
        FROM customer_email_changes e JOIN app_users u ON u.id = ${userId}::uuid
        WHERE e.token_hash = ${hash} AND lower(e.new_email) = lower(u.email)
          AND e.expires_at > clock_timestamp() AND e.cancelled_at IS NULL AND e.verified_at IS NULL
      `;
      const candidate = candidates[0];
      if (!candidate) throw new CustomerEmailChangeError(403, 'Email change unavailable');
      const membership = await tx.$queryRaw<Id[]>`
        SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${candidate.workshop_id}::uuid
          AND user_id = ${candidate.requested_by}::uuid AND role IN ('owner', 'manager') FOR SHARE
      `;
      if (!membership.length) throw new CustomerEmailChangeError(403, 'Email change no longer authorized');
      await tx.$queryRaw<Id[]>`SELECT id FROM workshops WHERE id = ${candidate.workshop_id}::uuid FOR UPDATE`;
      const access = await tx.$queryRaw<{ allowed: boolean }[]>`
        SELECT COALESCE(workshop_subscription_can_write(${candidate.workshop_id}::uuid), false) AS allowed
      `;
      if (!access[0]?.allowed) throw new CustomerEmailChangeError(409, 'Subscription is expired or read-only');
      const customers = await tx.$queryRaw<{ email: string | null }[]>`
        SELECT email FROM customers WHERE id = ${candidate.customer_id}::uuid
          AND workshop_id = ${candidate.workshop_id}::uuid FOR UPDATE
      `;
      const links = await tx.$queryRaw<Link[]>`
        SELECT user_id, suspended_at, suspended_by, suspension_reason FROM customer_account_links
        WHERE customer_id = ${candidate.customer_id}::uuid AND workshop_id = ${candidate.workshop_id}::uuid FOR UPDATE
      `;
      const changes = await tx.$queryRaw<Change[]>`
        SELECT id, customer_id, workshop_id, requested_by, original_user_id,
          previous_email, new_email, manual_suspended_at, manual_suspended_by
        FROM customer_email_changes WHERE id = ${candidate.id}::uuid
          AND expires_at > clock_timestamp() AND cancelled_at IS NULL AND verified_at IS NULL FOR UPDATE
      `;
      const change = changes[0];
      if (!change || !customers.length || customers[0].email !== change.previous_email) {
        throw new CustomerEmailChangeError(403, 'Email change unavailable');
      }
      const users = await tx.$queryRaw<Id[]>`
        SELECT id FROM app_users WHERE id = ${userId}::uuid AND lower(email) = lower(${change.new_email}) FOR SHARE
      `;
      if (!users.length) throw new CustomerEmailChangeError(403, 'Email change unavailable');
      const link = links[0];
      if ((link?.user_id ?? null) !== change.original_user_id ||
          (link && link.suspension_reason !== 'email_change')) {
        throw new CustomerEmailChangeError(409, 'Customer link changed');
      }
      if (link) {
        const existing = await tx.$queryRaw<Id[]>`
          SELECT customer_id AS id FROM customer_account_links WHERE workshop_id = ${change.workshop_id}::uuid
            AND user_id = ${userId}::uuid AND customer_id <> ${change.customer_id}::uuid
        `;
        if (existing.length) throw new CustomerEmailChangeError(409, 'Account already linked to this workshop');
        await tx.$queryRaw<Id[]>`
          UPDATE customer_account_links SET user_id = ${userId}::uuid,
            suspended_at = ${change.manual_suspended_at}, suspended_by = ${change.manual_suspended_by}::uuid,
            suspension_reason = CASE WHEN ${change.manual_suspended_at}::timestamptz IS NULL THEN NULL ELSE 'manual' END
          WHERE customer_id = ${change.customer_id}::uuid AND workshop_id = ${change.workshop_id}::uuid
          RETURNING customer_id AS id
        `;
      }
      await tx.$queryRaw<Id[]>`
        UPDATE customers SET email = ${change.new_email} WHERE id = ${change.customer_id}::uuid
          AND workshop_id = ${change.workshop_id}::uuid RETURNING id
      `;
      await tx.$queryRaw<Id[]>`
        UPDATE customer_email_changes SET verified_at = clock_timestamp(), verified_by = ${userId}::uuid
        WHERE id = ${change.id}::uuid RETURNING id
      `;
      return { kind: 'customer_email_change', workshopId: change.workshop_id, linked: Boolean(link),
        suspended: Boolean(change.manual_suspended_at) };
    }, { timeout: 15_000, maxWait: 10_000 });
  }
}

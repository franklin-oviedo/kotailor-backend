import { z } from 'zod';
import type { TaggedDatabase, TaggedSql } from '../database/tagged-database.js';

type Database = TaggedDatabase & TaggedSql;
type Channel = 'portal' | 'workshop';
type Id = { id: string };
type RequestRecord = {
  id: string; customerId: string; status: string; channel: Channel;
  identityVerified: boolean; createdAt: Date;
};

export const privacyRequestSchema = z.strictObject({ requestId: z.uuid() });
export const privacyIdentitySchema = z.strictObject({ confirmed: z.literal(true) });
export const privacyDecisionSchema = z.strictObject({
  operationId: z.uuid(),
  outcome: z.enum(['BLOCKED', 'REJECTED']),
  reason: z.string().trim().min(3).max(1000),
});
export const privacyApprovalSchema = z.strictObject({
  operationId: z.uuid(),
  disposition: z.enum(['APPROVED', 'PARTIALLY_APPROVED', 'CONSERVATION', 'REJECTED']),
  reason: z.string().trim().min(3).max(1000),
});
export const privacyConservationApprovalSchema = z.strictObject({
  operationId: z.uuid(),
  kind: z.enum(['LEGAL_HOLD', 'FINANCIAL_OBLIGATION', 'TAX_RETENTION', 'DISPUTE', 'CONTRACTUAL_OBLIGATION']),
  scope: z.enum(['CUSTOMER_PROFILE', 'MEASUREMENTS', 'PORTAL_ACCESS', 'ORDER', 'INVOICE']),
  recordId: z.uuid().nullable(),
  justification: z.string().trim().min(3).max(1000),
  retainUntil: z.iso.datetime({ offset: true }),
}).refine((value) => ['ORDER', 'INVOICE'].includes(value.scope) === (value.recordId !== null));
export const privacyAnonymizationSchema = z.strictObject({
  operationId: z.uuid(),
  categories: z.array(z.enum([
    'CUSTOMER_PROFILE', 'MEASUREMENTS', 'PORTAL_ACCESS', 'COMMUNICATIONS', 'CUSTOMER_NOTES',
  ])).min(1).max(10),
  justification: z.string().trim().min(3).max(1000),
});
export const privacySuppressionAttemptSchema = z.strictObject({
  operationId: z.uuid(),
  reason: z.string().trim().min(3).max(1000),
});
export const privacyHoldSchema = z.strictObject({
  requestId: z.uuid(),
  kind: z.enum(['LEGAL_HOLD', 'FINANCIAL_OBLIGATION', 'TAX_RETENTION', 'DISPUTE', 'CONTRACTUAL_OBLIGATION']),
  scope: z.enum(['CUSTOMER_PROFILE', 'MEASUREMENTS', 'PORTAL_ACCESS', 'ORDER', 'INVOICE']),
  recordId: z.uuid().nullable(),
  justification: z.string().trim().min(3).max(1000),
  reviewAt: z.iso.datetime({ offset: true }),
}).refine((value) => ['ORDER', 'INVOICE'].includes(value.scope) === (value.recordId !== null));
export const privacyHoldReleaseSchema = z.strictObject({ reason: z.string().trim().min(3).max(1000) });
type HoldInput = z.infer<typeof privacyHoldSchema>;
type DecisionInput = z.infer<typeof privacyDecisionSchema>;
type ApprovalInput = z.infer<typeof privacyApprovalSchema>;
type ConservationInput = z.infer<typeof privacyConservationApprovalSchema>;
type AnonymizationInput = z.infer<typeof privacyAnonymizationSchema>;
type SuppressionAttemptInput = z.infer<typeof privacySuppressionAttemptSchema>;

export class PrivacyRequestError extends Error {
  constructor(readonly status: 403 | 409, message: string) { super(message); }
}

export class PrivacyRequestsService {
  constructor(private readonly db: Database) {}

  private async authorizeManager(tx: TaggedSql, workshop: string, user: string): Promise<void> {
    const members = await tx.$queryRaw<Id[]>`
      SELECT user_id AS id FROM workshop_memberships WHERE workshop_id=${workshop}::uuid
        AND user_id=${user}::uuid AND role IN ('owner', 'manager') FOR SHARE
    `;
    if (!members.length) throw new PrivacyRequestError(403, 'Workshop manager required');
  }

  private async authorize(tx: TaggedSql, workshop: string, user: string, channel: Channel, customer?: string): Promise<string> {
    if (channel === 'portal') {
      const links = await tx.$queryRaw<{ customer_id: string }[]>`
        SELECT customer_id FROM customer_account_links
        WHERE workshop_id=${workshop}::uuid AND user_id=${user}::uuid AND suspended_at IS NULL FOR SHARE
      `;
      if (!links.length) throw new PrivacyRequestError(403, 'Customer account link required');
      return links[0].customer_id;
    }
    await this.authorizeManager(tx, workshop, user);
    const customers = await tx.$queryRaw<Id[]>`
      SELECT id FROM customers WHERE workshop_id=${workshop}::uuid AND id=${customer}::uuid FOR KEY SHARE
    `;
    if (!customers.length) throw new PrivacyRequestError(403, 'Customer unavailable');
    return customers[0].id;
  }

  private async lockRequest(tx: TaggedSql, workshop: string, request: string) {
    const matches = await tx.$queryRaw<{ customer_id: string | null }[]>`
      SELECT customer_id FROM privacy_requests WHERE workshop_id=${workshop}::uuid AND id=${request}::uuid
    `;
    const customer = matches[0]?.customer_id;
    if (!customer) throw new PrivacyRequestError(403, 'Privacy request unavailable');
    const customers = await tx.$queryRaw<Id[]>`
      SELECT id FROM customers WHERE workshop_id=${workshop}::uuid AND id=${customer}::uuid FOR UPDATE
    `;
    if (!customers.length) throw new PrivacyRequestError(403, 'Privacy request unavailable');
    const records = await tx.$queryRaw<{ status: string; identity_verified_at: Date | null }[]>`
      SELECT status, identity_verified_at FROM privacy_requests
      WHERE workshop_id=${workshop}::uuid AND id=${request}::uuid AND customer_id=${customer}::uuid FOR UPDATE
    `;
    if (!records.length) throw new PrivacyRequestError(403, 'Privacy request unavailable');
    return { customer, record: records[0] };
  }

  private async hasActiveHolds(tx: TaggedSql, workshop: string, customer: string): Promise<boolean> {
    const holds = await tx.$queryRaw<Id[]>`
      SELECT id FROM privacy_holds WHERE workshop_id=${workshop}::uuid AND customer_id=${customer}::uuid
        AND released_at IS NULL LIMIT 1
    `;
    return holds.length > 0;
  }

  async create(workshop: string, user: string, channel: Channel, requestId: string, customer?: string): Promise<RequestRecord> {
    return this.db.$transaction(async (tx) => {
      const customerId = await this.authorize(tx, workshop, user, channel, customer);
      const inserted = await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_requests (workshop_id, customer_id, requested_by, request_id, channel)
        VALUES (${workshop}::uuid, ${customerId}::uuid, ${user}::uuid, ${requestId}::uuid, ${channel})
        ON CONFLICT (workshop_id, requested_by, request_id) DO NOTHING RETURNING id
      `;
      if (inserted.length) {
        await tx.$queryRaw<Id[]>`
          INSERT INTO privacy_events (workshop_id, request_id, actor_id, action)
          VALUES (${workshop}::uuid, ${inserted[0].id}::uuid, ${user}::uuid, 'REQUESTED') RETURNING id
        `;
      }
      const records = await tx.$queryRaw<RequestRecord[]>`
        SELECT id, customer_id AS "customerId", status, channel,
          identity_verified_at IS NOT NULL AS "identityVerified", created_at AS "createdAt"
        FROM privacy_requests
        WHERE workshop_id=${workshop}::uuid AND requested_by=${user}::uuid AND request_id=${requestId}::uuid
      `;
      const record = records[0];
      if (!record || record.customerId !== customerId || record.channel !== channel) {
        throw new PrivacyRequestError(409, 'Request identifier already used');
      }
      return record;
    });
  }

  async review(workshop: string, user: string, request: string, identityAttested: boolean) {
    return this.db.$transaction(async (tx) => {
      await this.authorizeManager(tx, workshop, user);
      const { customer, record } = await this.lockRequest(tx, workshop, request);
      if (identityAttested) {
        if (record.status !== 'UNDER_REVIEW') throw new PrivacyRequestError(409, 'Request must be under review');
        if (!record.identity_verified_at) {
          await tx.$queryRaw<Id[]>`
            UPDATE privacy_requests SET identity_verified_at=clock_timestamp(), identity_verified_by=${user}::uuid
            WHERE workshop_id=${workshop}::uuid AND id=${request}::uuid RETURNING id
          `;
          await tx.$queryRaw<Id[]>`
            INSERT INTO privacy_events (workshop_id, request_id, actor_id, action)
            VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid, 'IDENTITY_ATTESTED') RETURNING id
          `;
        }
        return { status: record.status, identityVerified: true };
      }
      if (record.status === 'UNDER_REVIEW') return { status: record.status, identityVerified: record.identity_verified_at !== null };
      if (record.status === 'BLOCKED' && await this.hasActiveHolds(tx, workshop, customer)) {
        throw new PrivacyRequestError(409, 'Active holds prevent resuming review');
      }
      if (record.status !== 'REQUESTED' && record.status !== 'BLOCKED') {
        throw new PrivacyRequestError(409, 'Request cannot be moved to review');
      }
      await tx.$queryRaw<Id[]>`
        UPDATE privacy_requests SET status='UNDER_REVIEW'
        WHERE workshop_id=${workshop}::uuid AND id=${request}::uuid RETURNING id
      `;
      await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_events (workshop_id, request_id, actor_id, action)
        VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid, 'REVIEW_STARTED') RETURNING id
      `;
      return { status: 'UNDER_REVIEW', identityVerified: record.identity_verified_at !== null };
    });
  }

  async decide(workshop: string, user: string, request: string, input: DecisionInput) {
    return this.db.$transaction(async (tx) => {
      await this.authorizeManager(tx, workshop, user);
      const { customer, record } = await this.lockRequest(tx, workshop, request);
      const prior = await tx.$queryRaw<{
        id: string; privacy_request_id: string; outcome: string; reason: string;
      }[]>`
        SELECT id, privacy_request_id, outcome, reason FROM privacy_review_decisions
        WHERE workshop_id=${workshop}::uuid AND actor_id=${user}::uuid AND operation_id=${input.operationId}::uuid
      `;
      if (prior.length) {
        const decision = prior[0];
        if (decision.privacy_request_id !== request || decision.outcome !== input.outcome || decision.reason !== input.reason) {
          throw new PrivacyRequestError(409, 'Operation identifier already used');
        }
        return { id: decision.id, outcome: decision.outcome };
      }
      if (record.status !== 'UNDER_REVIEW') throw new PrivacyRequestError(409, 'Request must be under review');
      if (input.outcome === 'BLOCKED' && !await this.hasActiveHolds(tx, workshop, customer)) {
        throw new PrivacyRequestError(409, 'An active hold is required');
      }
      const inserted = await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_review_decisions (workshop_id, privacy_request_id, actor_id, operation_id, outcome, reason)
        VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid, ${input.operationId}::uuid, ${input.outcome}, ${input.reason})
        ON CONFLICT (workshop_id, actor_id, operation_id) DO NOTHING RETURNING id
      `;
      if (!inserted.length) throw new PrivacyRequestError(409, 'Operation identifier already used');
      await tx.$queryRaw<Id[]>`
        UPDATE privacy_requests SET status=${input.outcome}
        WHERE workshop_id=${workshop}::uuid AND id=${request}::uuid RETURNING id
      `;
      return { id: inserted[0].id, outcome: input.outcome };
    });
  }

  async approve(workshop: string, user: string, request: string, input: ApprovalInput) {
    return this.db.$transaction(async (tx) => {
      await this.authorizeManager(tx, workshop, user);
      const { record } = await this.lockRequest(tx, workshop, request);
      const prior = await tx.$queryRaw<{ id: string; privacy_request_id: string; disposition: string; reason: string }[]>`
        SELECT id, privacy_request_id, disposition, reason FROM privacy_request_approvals
        WHERE workshop_id=${workshop}::uuid AND actor_id=${user}::uuid AND operation_id=${input.operationId}::uuid
      `;
      if (prior.length) {
        const approval = prior[0];
        if (approval.privacy_request_id !== request || approval.disposition !== input.disposition || approval.reason !== input.reason) {
          throw new PrivacyRequestError(409, 'Operation identifier already used');
        }
        return { id: approval.id, disposition: approval.disposition };
      }
      if (record.status !== 'UNDER_REVIEW') throw new PrivacyRequestError(409, 'Request must be under review');
      const inserted = await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_request_approvals
          (workshop_id, privacy_request_id, actor_id, operation_id, disposition, reason)
        VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid, ${input.operationId}::uuid,
          ${input.disposition}, ${input.reason})
        ON CONFLICT (workshop_id, actor_id, operation_id) DO NOTHING RETURNING id
      `;
      if (!inserted.length) throw new PrivacyRequestError(409, 'Operation identifier already used');
      const status = input.disposition === 'PARTIALLY_APPROVED'
        ? 'PARTIALLY_APPROVED'
        : input.disposition === 'CONSERVATION'
          ? 'UNDER_REVIEW'
          : input.disposition === 'APPROVED'
            ? 'PROCESSING'
            : 'REJECTED';
      await tx.$queryRaw<Id[]>`
        UPDATE privacy_requests SET status=${status}
        WHERE workshop_id=${workshop}::uuid AND id=${request}::uuid RETURNING id
      `;
      await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_events (workshop_id, request_id, actor_id, action)
        VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid,
          ${input.disposition === 'APPROVED' ? 'APPROVED'
            : input.disposition === 'PARTIALLY_APPROVED' ? 'PARTIALLY_APPROVED'
            : input.disposition === 'CONSERVATION' ? 'CONSERVATION_RECORDED'
            : 'REJECTED'}::text) RETURNING id
      `;
      return { id: inserted[0].id, disposition: input.disposition };
    });
  }

  async conserve(workshop: string, customer: string, user: string, request: string, input: ConservationInput) {
    return this.db.$transaction(async (tx) => {
      await this.authorizeManager(tx, workshop, user);
      const { customer: lockedCustomer, record } = await this.lockRequest(tx, workshop, request);
      if (lockedCustomer !== customer) throw new PrivacyRequestError(403, 'Customer unavailable');
      if (record.status !== 'UNDER_REVIEW' && record.status !== 'PARTIALLY_APPROVED') {
        throw new PrivacyRequestError(409, 'Request cannot receive conservation');
      }
      if (input.scope === 'ORDER') {
        const row = await tx.$queryRaw<Id[]>`
          SELECT id FROM workshop_orders WHERE workshop_id=${workshop}::uuid AND customer_id=${customer}::uuid
            AND id=${input.recordId}::uuid FOR KEY SHARE
        `;
        if (!row.length) throw new PrivacyRequestError(403, 'Record unavailable');
      }
      if (input.scope === 'INVOICE') {
        const row = await tx.$queryRaw<Id[]>`
          SELECT id FROM administrative_invoices WHERE workshop_id=${workshop}::uuid AND customer_id=${customer}::uuid
            AND id=${input.recordId}::uuid FOR KEY SHARE
        `;
        if (!row.length) throw new PrivacyRequestError(403, 'Record unavailable');
      }
      const prior = await tx.$queryRaw<Id[]>`
        SELECT id FROM privacy_request_conservation
        WHERE workshop_id=${workshop}::uuid AND actor_id=${user}::uuid AND operation_id=${input.operationId}::uuid
      `;
      if (prior.length) return { id: prior[0].id, retainUntil: input.retainUntil };
      const inserted = await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_request_conservation
          (workshop_id, privacy_request_id, actor_id, operation_id, kind, scope, record_id, justification, retain_until)
        VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid, ${input.operationId}::uuid,
          ${input.kind}, ${input.scope}, ${input.recordId}::uuid,
          ${input.justification}, ${input.retainUntil}::timestamptz)
        ON CONFLICT (workshop_id, actor_id, operation_id) DO NOTHING RETURNING id
      `;
      if (!inserted.length) throw new PrivacyRequestError(409, 'Operation identifier already used');
      await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_events (workshop_id, request_id, actor_id, action)
        VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid, 'CONSERVATION_RECORDED') RETURNING id
      `;
      return { id: inserted[0].id, retainUntil: input.retainUntil };
    });
  }

  async prepareAnonymization(workshop: string, customer: string, user: string, request: string, input: AnonymizationInput) {
    return this.db.$transaction(async (tx) => {
      await this.authorizeManager(tx, workshop, user);
      const { customer: lockedCustomer, record } = await this.lockRequest(tx, workshop, request);
      if (lockedCustomer !== customer) throw new PrivacyRequestError(403, 'Customer unavailable');
      if (record.status !== 'UNDER_REVIEW' && record.status !== 'PARTIALLY_APPROVED' && record.status !== 'PROCESSING') {
        throw new PrivacyRequestError(409, 'Request cannot receive an anonymization plan');
      }
      if (await this.hasActiveHolds(tx, workshop, customer)) {
        throw new PrivacyRequestError(409, 'Active conservation holds prevent anonymization');
      }
      const conservation = await tx.$queryRaw<Id[]>`
        SELECT id FROM privacy_request_conservation
        WHERE workshop_id=${workshop}::uuid AND privacy_request_id=${request}::uuid
          AND retain_until > clock_timestamp() LIMIT 1
      `;
      if (conservation.length) {
        throw new PrivacyRequestError(409, 'Approved conservation prevents anonymization');
      }
      const prior = await tx.$queryRaw<Id[]>`
        SELECT id FROM privacy_request_anonymization_plans
        WHERE workshop_id=${workshop}::uuid AND actor_id=${user}::uuid AND operation_id=${input.operationId}::uuid
      `;
      if (prior.length) return { id: prior[0].id, status: 'PREPARED' };
      const categories = input.categories.filter((value, index) => input.categories.indexOf(value) === index);
      const inserted = await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_request_anonymization_plans
          (workshop_id, privacy_request_id, actor_id, operation_id, categories, justification)
        VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid, ${input.operationId}::uuid,
          ${categories}::text[], ${input.justification})
        ON CONFLICT (workshop_id, actor_id, operation_id) DO NOTHING RETURNING id
      `;
      if (!inserted.length) throw new PrivacyRequestError(409, 'Operation identifier already used');
      await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_events (workshop_id, request_id, actor_id, action)
        VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid, 'ANONYMIZATION_PREPARED') RETURNING id
      `;
      return { id: inserted[0].id, status: 'PREPARED' };
    });
  }

  async attemptSuppression(workshop: string, user: string, request: string, input: SuppressionAttemptInput) {
    return this.db.$transaction(async (tx) => {
      await this.authorizeManager(tx, workshop, user);
      await this.lockRequest(tx, workshop, request);
      const gate = await tx.$queryRaw<{ enabled: boolean }[]>`
        SELECT enabled FROM privacy_suppression_gate WHERE id=true FOR SHARE
      `;
      if (!gate.length || gate[0].enabled) {
        throw new PrivacyRequestError(409, 'Real suppression requires separate authorization');
      }
      const prior = await tx.$queryRaw<Id[]>`
        SELECT id FROM privacy_suppression_attempts
        WHERE workshop_id=${workshop}::uuid AND actor_id=${user}::uuid AND operation_id=${input.operationId}::uuid
      `;
      if (prior.length) return { id: prior[0].id, outcome: 'BLOCKED', reason: 'Legal and fiscal validation and specific authorization are required' };
      const inserted = await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_suppression_attempts
          (workshop_id, privacy_request_id, actor_id, operation_id, outcome, reason)
        VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid, ${input.operationId}::uuid,
          'BLOCKED', 'Legal and fiscal validation and specific authorization are required')
        ON CONFLICT (workshop_id, actor_id, operation_id) DO NOTHING RETURNING id
      `;
      if (!inserted.length) throw new PrivacyRequestError(409, 'Operation identifier already used');
      await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_events (workshop_id, request_id, actor_id, action)
        VALUES (${workshop}::uuid, ${request}::uuid, ${user}::uuid, 'SUPPRESSION_BLOCKED') RETURNING id
      `;
      return { id: inserted[0].id, outcome: 'BLOCKED', reason: 'Legal and fiscal validation and specific authorization are required' };
    });
  }

  async inspectReferences(workshop: string, user: string, request: string) {
    return this.db.$transaction(async (tx) => {
      await this.authorizeManager(tx, workshop, user);
      const rows = await tx.$queryRaw<{
        customerId: string; identityVerified: boolean; activeHolds: number; orders: number; invoices: number;
        appointments: number; verifiedMeasurements: number; measurementDrafts: number; measurementSubmissions: number;
        invitations: number; emailChanges: number; portalAccessEvents: number; linkedAccounts: number;
      }[]>`
        SELECT p.customer_id AS "customerId", p.identity_verified_at IS NOT NULL AS "identityVerified",
          (SELECT count(*)::int FROM privacy_holds h WHERE h.workshop_id=p.workshop_id
            AND h.customer_id=p.customer_id AND h.released_at IS NULL) AS "activeHolds",
          (SELECT count(*)::int FROM workshop_orders o WHERE o.workshop_id=p.workshop_id AND o.customer_id=p.customer_id) AS orders,
          (SELECT count(*)::int FROM administrative_invoices i WHERE i.workshop_id=p.workshop_id AND i.customer_id=p.customer_id) AS invoices,
          (SELECT count(*)::int FROM appointments a WHERE a.workshop_id=p.workshop_id AND a.customer_id=p.customer_id) AS appointments,
          (SELECT count(*)::int FROM customer_measurement_versions v WHERE v.workshop_id=p.workshop_id AND v.customer_id=p.customer_id)
            AS "verifiedMeasurements",
          (SELECT count(*)::int FROM client_measurement_drafts d WHERE d.customer_id=p.customer_id) AS "measurementDrafts",
          (SELECT count(*)::int FROM client_measurement_submissions s WHERE s.workshop_id=p.workshop_id AND s.customer_id=p.customer_id)
            AS "measurementSubmissions",
          (SELECT count(*)::int FROM customer_invitations i WHERE i.workshop_id=p.workshop_id AND i.customer_id=p.customer_id) AS invitations,
          (SELECT count(*)::int FROM customer_email_changes e WHERE e.workshop_id=p.workshop_id AND e.customer_id=p.customer_id) AS "emailChanges",
          (SELECT count(*)::int FROM customer_portal_access_events e WHERE e.workshop_id=p.workshop_id AND e.customer_id=p.customer_id)
            AS "portalAccessEvents",
          (SELECT count(*)::int FROM customer_account_links l WHERE l.workshop_id=p.workshop_id AND l.customer_id=p.customer_id)
            AS "linkedAccounts"
        FROM privacy_requests p
        WHERE p.workshop_id=${workshop}::uuid AND p.id=${request}::uuid AND p.customer_id IS NOT NULL
      `;
      if (!rows.length) throw new PrivacyRequestError(403, 'Privacy request unavailable');
      return rows[0];
    });
  }

  async createHold(workshop: string, customer: string, user: string, input: HoldInput) {
    return this.db.$transaction(async (tx) => {
      await this.authorizeManager(tx, workshop, user);
      const customers = await tx.$queryRaw<Id[]>`
        SELECT id FROM customers WHERE workshop_id=${workshop}::uuid AND id=${customer}::uuid FOR UPDATE
      `;
      if (!customers.length) throw new PrivacyRequestError(403, 'Customer unavailable');
      if (input.scope === 'ORDER') {
        const rows = await tx.$queryRaw<Id[]>`
          SELECT id FROM workshop_orders WHERE workshop_id=${workshop}::uuid AND customer_id=${customer}::uuid
            AND id=${input.recordId}::uuid FOR KEY SHARE
        `;
        if (!rows.length) throw new PrivacyRequestError(403, 'Record unavailable');
      }
      if (input.scope === 'INVOICE') {
        const rows = await tx.$queryRaw<Id[]>`
          SELECT id FROM administrative_invoices WHERE workshop_id=${workshop}::uuid AND customer_id=${customer}::uuid
            AND id=${input.recordId}::uuid FOR KEY SHARE
        `;
        if (!rows.length) throw new PrivacyRequestError(403, 'Record unavailable');
      }
      const inserted = await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_holds (workshop_id, customer_id, kind, scope, record_id, justification, review_at, created_by, request_id)
        VALUES (${workshop}::uuid, ${customer}::uuid, ${input.kind}, ${input.scope}, ${input.recordId}::uuid,
          ${input.justification}, ${input.reviewAt}::timestamptz, ${user}::uuid, ${input.requestId}::uuid)
        ON CONFLICT (workshop_id, created_by, request_id) DO NOTHING RETURNING id
      `;
      const rows = await tx.$queryRaw<{
        id: string; customer_id: string; kind: string; scope: string; record_id: string | null;
        justification: string; review_at: Date; released_at: Date | null;
      }[]>`
        SELECT id, customer_id, kind, scope, record_id, justification, review_at, released_at FROM privacy_holds
        WHERE workshop_id=${workshop}::uuid AND created_by=${user}::uuid AND request_id=${input.requestId}::uuid
      `;
      const row = rows[0];
      if (!row || row.customer_id !== customer || row.kind !== input.kind || row.scope !== input.scope
        || row.record_id !== input.recordId || row.justification !== input.justification
        || new Date(row.review_at).getTime() !== new Date(input.reviewAt).getTime()) {
        throw new PrivacyRequestError(409, 'Request identifier already used');
      }
      if (inserted.length) {
        await tx.$queryRaw<Id[]>`
          INSERT INTO privacy_events (workshop_id, hold_id, actor_id, action)
          VALUES (${workshop}::uuid, ${row.id}::uuid, ${user}::uuid, 'HOLD_CREATED') RETURNING id
        `;
      }
      return { id: row.id, releasedAt: row.released_at };
    });
  }

  async listHolds(workshop: string, customer: string, user: string, page: number, size: number) {
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx, workshop, user, 'workshop', customer);
      const [result] = await tx.$queryRaw<{ rows: Record<string, unknown>[]; total: number; page: number }[]>`
        WITH records AS MATERIALIZED (
          SELECT h.id, h.kind, h.scope, h.record_id AS "recordId", h.justification,
            h.review_at AS "reviewAt", h.created_at AS "createdAt", u.display_name AS "createdByName",
            h.released_at AS "releasedAt", h.release_reason AS "releaseReason",
            r.display_name AS "releasedByName"
          FROM privacy_holds h JOIN app_users u ON u.id=h.created_by
          LEFT JOIN app_users r ON r.id=h.released_by
          WHERE h.workshop_id=${workshop}::uuid AND h.customer_id=${customer}::uuid
        ), stats AS (
          SELECT count(*)::int AS total,
            LEAST(${String(page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${size}::int)))::int AS page
          FROM records
        )
        SELECT stats.total, stats.page,
          COALESCE((SELECT json_agg(items ORDER BY "releasedAt" NULLS FIRST, "createdAt" DESC, id DESC) FROM
            (SELECT * FROM records ORDER BY "releasedAt" NULLS FIRST, "createdAt" DESC, id DESC LIMIT ${size}::int
             OFFSET ((stats.page::bigint - 1) * ${size}::int)) items), '[]'::json) AS rows FROM stats
      `;
      return { holds: result.rows, pagination: { page: result.page, pageSize: size, total: result.total },
        hasMore: result.page * size < result.total };
    });
  }

  async releaseHold(workshop: string, customer: string, user: string, hold: string, reason: string) {
    return this.db.$transaction(async (tx) => {
      await this.authorizeManager(tx, workshop, user);
      const customers = await tx.$queryRaw<Id[]>`
        SELECT id FROM customers WHERE workshop_id=${workshop}::uuid AND id=${customer}::uuid FOR UPDATE
      `;
      if (!customers.length) throw new PrivacyRequestError(403, 'Customer unavailable');
      const rows = await tx.$queryRaw<{ released_at: Date | null; released_by: string | null; release_reason: string | null }[]>`
        SELECT released_at, released_by, release_reason FROM privacy_holds
        WHERE workshop_id=${workshop}::uuid AND customer_id=${customer}::uuid AND id=${hold}::uuid FOR UPDATE
      `;
      const row = rows[0];
      if (!row) throw new PrivacyRequestError(403, 'Hold unavailable');
      if (row.released_at) {
        if (row.released_by !== user || row.release_reason !== reason) {
          throw new PrivacyRequestError(409, 'Hold was already released');
        }
        return { id: hold, releasedAt: row.released_at };
      }
      const updated = await tx.$queryRaw<{ released_at: Date }[]>`
        UPDATE privacy_holds SET released_at=clock_timestamp(), released_by=${user}::uuid, release_reason=${reason}
        WHERE workshop_id=${workshop}::uuid AND id=${hold}::uuid RETURNING released_at
      `;
      await tx.$queryRaw<Id[]>`
        INSERT INTO privacy_events (workshop_id, hold_id, actor_id, action)
        VALUES (${workshop}::uuid, ${hold}::uuid, ${user}::uuid, 'HOLD_RELEASED') RETURNING id
      `;
      return { id: hold, releasedAt: updated[0].released_at };
    });
  }

  async list(workshop: string, user: string, channel: Channel, page: number, size: number, customer?: string) {
    return this.db.$transaction(async (tx) => {
      const customerId = await this.authorize(tx, workshop, user, channel, customer);
      const [result] = await tx.$queryRaw<{ rows: RequestRecord[]; total: number; page: number }[]>`
        WITH records AS MATERIALIZED (
          SELECT id, customer_id AS "customerId", status, channel,
            identity_verified_at IS NOT NULL AS "identityVerified", created_at AS "createdAt"
          FROM privacy_requests WHERE workshop_id=${workshop}::uuid AND customer_id=${customerId}::uuid
        ), stats AS (
          SELECT count(*)::int AS total,
            LEAST(${String(page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${size}::int)))::int AS page
          FROM records
        )
        SELECT stats.total, stats.page,
          COALESCE((SELECT json_agg(items ORDER BY "createdAt" DESC, id DESC) FROM
            (SELECT * FROM records ORDER BY "createdAt" DESC, id DESC LIMIT ${size}::int
             OFFSET ((stats.page::bigint - 1) * ${size}::int)) items), '[]'::json) AS rows FROM stats
      `;
      return { requests: result.rows, pagination: { page: result.page, pageSize: size, total: result.total },
        hasMore: result.page * size < result.total };
    });
  }

  async listWorkshop(workshop: string, user: string, page: number, size: number) {
    return this.db.$transaction(async (tx) => {
      await this.authorizeManager(tx, workshop, user);
      const [result] = await tx.$queryRaw<{
        rows: (RequestRecord & { customerName: string | null; requestedByName: string })[]; total: number; page: number;
      }[]>`
        WITH records AS MATERIALIZED (
          SELECT p.id, p.customer_id AS "customerId", c.name AS "customerName",
            u.display_name AS "requestedByName", p.status, p.channel,
            p.identity_verified_at IS NOT NULL AS "identityVerified", p.created_at AS "createdAt",
            CASE WHEN d.id IS NULL THEN NULL ELSE json_build_object('outcome', d.outcome, 'reason', d.reason,
              'actorName', decision_actor.display_name, 'createdAt', d.created_at) END AS "latestDecision"
          FROM privacy_requests p
          LEFT JOIN customers c ON c.id=p.customer_id AND c.workshop_id=p.workshop_id
          JOIN app_users u ON u.id=p.requested_by
          LEFT JOIN LATERAL (
            SELECT id, outcome, reason, actor_id, created_at FROM privacy_review_decisions
            WHERE workshop_id=p.workshop_id AND privacy_request_id=p.id
            ORDER BY created_at DESC, id DESC LIMIT 1
          ) d ON true
          LEFT JOIN app_users decision_actor ON decision_actor.id=d.actor_id
          WHERE p.workshop_id=${workshop}::uuid
        ), stats AS (
          SELECT count(*)::int AS total,
            LEAST(${String(page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${size}::int)))::int AS page
          FROM records
        )
        SELECT stats.total, stats.page,
          COALESCE((SELECT json_agg(items ORDER BY "createdAt", id) FROM
            (SELECT * FROM records ORDER BY "createdAt", id LIMIT ${size}::int
             OFFSET ((stats.page::bigint - 1) * ${size}::int)) items), '[]'::json) AS rows FROM stats
      `;
      return { requests: result.rows, pagination: { page: result.page, pageSize: size, total: result.total },
        hasMore: result.page * size < result.total };
    });
  }
}

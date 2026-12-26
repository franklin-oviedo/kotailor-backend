import { z } from 'zod';
import type { TaggedDatabase, TaggedSql } from '../database/tagged-database.js';

type Database = TaggedDatabase & TaggedSql;

export const subscriptionOperationSchema = z.strictObject({ operationId: z.uuid() });
export const subscriptionPlanChangeSchema = z.strictObject({
  operationId: z.uuid(),
  planCode: z.enum(['starter', 'professional', 'business', 'enterprise']),
  enterpriseAdministratorLimit: z.number().int().min(1).max(1000).nullable().optional(),
});
export const subscriptionManualActivationSchema = z.strictObject({
  operationId: z.uuid(),
  planCode: z.enum(['starter', 'professional', 'business', 'enterprise']),
  enterpriseAdministratorLimit: z.number().int().min(1).max(1000).nullable().optional(),
  periodEndsAt: z.iso.datetime({ offset: true }),
});

export class SubscriptionEngineError extends Error {
  constructor(readonly status: 403 | 409, message: string) { super(message); }
}

type Snapshot = {
  status: string; planCode: string; readOnly: boolean; trialEndsAt: Date | null;
  trialUsed: boolean;
  currentPeriodEndsAt: Date | null; monthlyOrderLimit: number; usedOrders: number;
  internalLimit: number | null; internalUsed: number; pendingReservations: number;
};

export class SubscriptionEngineService {
  constructor(private readonly db: Database) {}

  private async owner(tx: TaggedSql, workshopId: string, userId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT user_id AS id FROM workshop_memberships
      WHERE workshop_id=${workshopId}::uuid AND user_id=${userId}::uuid AND role='owner' FOR SHARE
    `;
    if (!rows.length) throw new SubscriptionEngineError(403, 'Workshop owner required');
  }

  private async snapshot(tx: TaggedSql, workshopId: string): Promise<Snapshot> {
    const rows = await tx.$queryRaw<Snapshot[]>`
      SELECT status, plan_code AS "planCode", read_only AS "readOnly",
        trial_ends_at AS "trialEndsAt", trial_used AS "trialUsed",
        current_period_ends_at AS "currentPeriodEndsAt",
        monthly_order_limit AS "monthlyOrderLimit", used_orders AS "usedOrders",
        internal_limit AS "internalLimit", internal_used AS "internalUsed",
        pending_reservations AS "pendingReservations"
      FROM workshop_subscription_snapshot(${workshopId}::uuid)
    `;
    if (!rows.length) throw new SubscriptionEngineError(409, 'Subscription is not configured');
    return rows[0];
  }

  async get(workshopId: string, userId: string) {
    return this.db.$transaction(async (tx) => {
      await this.owner(tx, workshopId, userId);
      const row = await this.snapshot(tx, workshopId);
      return row;
    });
  }

  async startTrial(workshopId: string, userId: string, operationId: string) {
    return this.db.$transaction(async (tx) => {
      await this.owner(tx, workshopId, userId);
      await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM workshops WHERE id=${workshopId}::uuid FOR UPDATE
      `;
      const previous = await tx.$queryRaw<{ action: string }[]>`
        SELECT action FROM workshop_subscription_events
        WHERE workshop_id=${workshopId}::uuid AND operation_id=${operationId}::uuid
      `;
      if (previous.length) return { status: 'TRIALING', operationId };
      const current = await tx.$queryRaw<{
        trial_used: boolean; status: string; plan_code: string; writable: boolean;
      }[]>`
        SELECT trial_used, status, plan_code,
          COALESCE(workshop_subscription_can_write(workshop_id), false) AS writable
        FROM workshop_subscriptions WHERE workshop_id=${workshopId}::uuid FOR UPDATE
      `;
      if (!current.length) throw new SubscriptionEngineError(409, 'Subscription is not configured');
      if (current[0].trial_used) throw new SubscriptionEngineError(409, 'Professional trial was already used');
      if (current[0].status !== 'ACTIVE' || current[0].plan_code !== 'starter' || !current[0].writable) {
        throw new SubscriptionEngineError(409, 'Subscription requires review');
      }
      await tx.$queryRaw<{ id: string }[]>`
        UPDATE workshops SET subscription_plan='professional' WHERE id=${workshopId}::uuid RETURNING id
      `;
      await tx.$queryRaw<{ id: string }[]>`
        UPDATE workshop_subscriptions SET
          plan_code='professional', status='TRIALING', trial_used=true,
          trial_started_at=clock_timestamp(), trial_ends_at=clock_timestamp()+interval '14 days',
          current_period_started_at=clock_timestamp(), current_period_ends_at=clock_timestamp()+interval '14 days',
          read_only=false, updated_at=clock_timestamp()
        WHERE workshop_id=${workshopId}::uuid RETURNING workshop_id AS id
      `;
      await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO workshop_subscription_events
          (workshop_id, actor_id, action, previous_status, next_status, plan_code, operation_id)
        VALUES (${workshopId}::uuid, ${userId}::uuid, 'TRIAL_STARTED',
          ${current[0].status}, 'TRIALING', 'professional', ${operationId}::uuid)
        RETURNING id
      `;
      return { status: 'TRIALING', operationId };
    });
  }

  async activate(workshopId: string, userId: string, _input: z.infer<typeof subscriptionManualActivationSchema>) {
    return this.db.$transaction(async (tx) => {
      await this.owner(tx, workshopId, userId);
      throw new SubscriptionEngineError(409, 'Paid subscription activation is not available');
    });
  }

  async expire(workshopId: string, userId: string, operationId: string) {
    return this.db.$transaction(async (tx) => {
      await this.owner(tx, workshopId, userId);
      await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM workshops WHERE id=${workshopId}::uuid FOR UPDATE
      `;
      const prior = await tx.$queryRaw<{ action: string }[]>`
        SELECT action FROM workshop_subscription_events
        WHERE workshop_id=${workshopId}::uuid AND operation_id=${operationId}::uuid
      `;
      if (prior.length) return { status: 'EXPIRED', readOnly: true, operationId };
      const current = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM workshop_subscriptions WHERE workshop_id=${workshopId}::uuid FOR UPDATE
      `;
      if (!current.length) throw new SubscriptionEngineError(409, 'Subscription is not configured');
      await tx.$queryRaw<{ id: string }[]>`
        UPDATE workshop_subscriptions SET status='EXPIRED', read_only=true, updated_at=clock_timestamp()
        WHERE workshop_id=${workshopId}::uuid RETURNING workshop_id AS id
      `;
      await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO workshop_subscription_events
          (workshop_id, actor_id, action, previous_status, next_status, operation_id)
        VALUES (${workshopId}::uuid, ${userId}::uuid, 'EXPIRED',
          ${current[0].status}, 'EXPIRED', ${operationId}::uuid)
        RETURNING id
      `;
      return { status: 'EXPIRED', readOnly: true, operationId };
    });
  }

  async reactivate(workshopId: string, userId: string, _operationId: string) {
    return this.db.$transaction(async (tx) => {
      await this.owner(tx, workshopId, userId);
      throw new SubscriptionEngineError(409, 'Paid subscription reactivation is not available');
    });
  }

  async assertWritable(workshopId: string) {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ allowed: boolean }[]>`
        SELECT workshop_subscription_can_write(${workshopId}::uuid) AS allowed
      `;
      if (!rows[0]?.allowed) throw new SubscriptionEngineError(409, 'Subscription is expired or read-only');
      return true;
    });
  }

  async recordOrderUsage(workshopId: string, orderId: string, requestId: string) {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ allowed: boolean }[]>`
        SELECT workshop_record_monthly_order(
          ${workshopId}::uuid, ${orderId}::uuid, ${requestId}::uuid
        ) AS allowed
      `;
      if (!rows[0]?.allowed) throw new SubscriptionEngineError(409, 'Monthly order limit reached or subscription is read-only');
      return true;
    });
  }
}

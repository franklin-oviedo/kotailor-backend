import type { TaggedSql } from '../database/tagged-database.js';

export interface SubscriptionPlan {
  code: 'starter' | 'professional' | 'business' | 'enterprise';
  monthlyUsdCents: number | null;
  annualUsdCents: number | null;
  administratorLimit: number | null;
  monthlyOrderLimit: number | null;
}

export class SubscriptionPlansService {
  constructor(private readonly db: TaggedSql) {}

  async list() {
    const plans = await this.db.$queryRaw<SubscriptionPlan[]>`
      SELECT code, monthly_usd_cents AS "monthlyUsdCents", annual_usd_cents AS "annualUsdCents",
        administrator_limit AS "administratorLimit", monthly_order_limit AS "monthlyOrderLimit"
      FROM subscription_plans
      ORDER BY CASE code WHEN 'starter' THEN 1 WHEN 'professional' THEN 2 WHEN 'business' THEN 3 ELSE 4 END
    `;
    if (plans.length !== 4) throw new Error('Subscription plan catalog is incomplete');
    return { plans };
  }
}

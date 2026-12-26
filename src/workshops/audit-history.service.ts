import type { TaggedSql } from '../database/tagged-database.js';

export class AuditHistoryForbidden extends Error {}

export class AuditHistoryService {
  constructor(private readonly db: TaggedSql) {}

  async list(workshopId: string, actorId: string, page: number, pageSize: number) {
    const rows = await this.db.$queryRaw<{
      events: {
        id: string; action: string; entityId: string; actorId: string; actorName: string;
        changedFields: string[]; previousValue: number | boolean | null; nextValue: number | boolean | null; createdAt: string;
      }[];
      total: number; page: number;
    }[]>`
      WITH actor AS MATERIALIZED (
        SELECT 1 FROM workshop_memberships WHERE workshop_id=${workshopId}::uuid
          AND user_id=${actorId}::uuid AND role IN ('owner', 'manager')
      ), records AS MATERIALIZED (
        SELECT id, action, entity_id, actor_id, changed_fields, created_at,
          previous_integer, next_integer, previous_boolean, next_boolean
        FROM workshop_audit_events WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'employee.' || action, user_id, actor_id, ARRAY[]::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM workshop_employee_access_events WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'customer_portal.' || action, customer_id, actor_id, ARRAY[]::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM customer_portal_access_events WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id,
          'privacy.' || lower(action),
          COALESCE(request_id, hold_id),
          actor_id,
          ARRAY[]::text[],
          created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM privacy_events
        WHERE workshop_id=${workshopId}::uuid
          AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'privacy.request_' || lower(outcome), privacy_request_id, actor_id,
          ARRAY['outcome','reason']::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM privacy_review_decisions
        WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'customer.email_change_requested', customer_id, requested_by, ARRAY[]::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM customer_email_changes WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'customer.email_change_verified', customer_id, verified_by, ARRAY[]::text[], verified_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM customer_email_changes WHERE workshop_id=${workshopId}::uuid AND verified_at IS NOT NULL AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'customer.measurement_verified', customer_id, verified_by, ARRAY[]::text[], verified_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM customer_measurement_versions WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'customer.measurement_submitted', customer_id, submitted_by, ARRAY[]::text[], submitted_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM client_measurement_submissions WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'customer_invitation.created', id, created_by, ARRAY[]::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM customer_invitations WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'customer_invitation.accepted', id, accepted_by, ARRAY[]::text[], accepted_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM customer_invitations WHERE workshop_id=${workshopId}::uuid AND accepted_at IS NOT NULL AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'customer_invitation.revoked', id, revoked_by, ARRAY[]::text[], revoked_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM customer_invitations WHERE workshop_id=${workshopId}::uuid AND revoked_at IS NOT NULL AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'team_invitation.created', id, created_by, ARRAY[]::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM administrator_invitations WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'team_invitation.accepted', id, accepted_by, ARRAY[]::text[], accepted_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM administrator_invitations WHERE workshop_id=${workshopId}::uuid AND accepted_at IS NOT NULL AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'team_invitation.revoked', id, revoked_by, ARRAY[]::text[], revoked_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM administrator_invitations WHERE workshop_id=${workshopId}::uuid AND revoked_at IS NOT NULL AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'order.status_changed', order_id, changed_by, ARRAY[]::text[], changed_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM order_status_history WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'invoice.' || kind::text, invoice_id, changed_by, ARRAY[]::text[], changed_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM administrative_invoice_revisions WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'payment.' || kind::text, order_id, created_by, ARRAY[]::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM order_payments WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'expense.created', id, created_by, ARRAY[]::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM operating_expenses WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'inventory.' || kind::text, material_id, created_by, ARRAY[]::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM inventory_movements WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, 'inventory.supplier_payment', receipt_id, created_by, ARRAY[]::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM inventory_supplier_payments WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT id, CASE WHEN reverses_id IS NULL THEN 'production_cost.created' ELSE 'production_cost.reversed' END,
          order_id, created_by, ARRAY[]::text[], created_at,
          NULL::int, NULL::int, NULL::boolean, NULL::boolean
        FROM order_production_costs WHERE workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
      ), stats AS (
        SELECT count(*)::int AS total,
          LEAST(${String(page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${pageSize}::int)))::int AS page
        FROM records
      )
      SELECT stats.total, stats.page,
        COALESCE((SELECT json_agg(json_build_object(
          'id', items.id, 'action', items.action, 'entityId', items.entity_id,
          'actorId', items.actor_id, 'actorName', users.display_name,
          'changedFields', items.changed_fields, 'createdAt', items.created_at,
          'previousValue', CASE WHEN items.action = 'workshop.order_tax_settings_updated' THEN to_jsonb(items.previous_integer)
                                WHEN items.action = 'workshop.invoice_tax_settings_updated' THEN to_jsonb(items.previous_boolean)
                                ELSE NULL END,
          'nextValue', CASE WHEN items.action = 'workshop.order_tax_settings_updated' THEN to_jsonb(items.next_integer)
                            WHEN items.action = 'workshop.invoice_tax_settings_updated' THEN to_jsonb(items.next_boolean)
                            ELSE NULL END
        ) ORDER BY items.created_at DESC, items.action, items.id DESC)
        FROM (SELECT * FROM records ORDER BY created_at DESC, action, id DESC
          LIMIT ${pageSize}::int OFFSET ((stats.page::bigint - 1) * ${pageSize}::int)) items
        JOIN app_users users ON users.id=items.actor_id), '[]'::json) AS events
      FROM stats WHERE EXISTS (SELECT 1 FROM actor)
    `;
    if (!rows.length) throw new AuditHistoryForbidden('Workshop manager required');
    const row = rows[0];
    return { events: row.events, pagination: { page: row.page, pageSize, total: row.total },
      hasMore: row.page * pageSize < row.total };
  }
}

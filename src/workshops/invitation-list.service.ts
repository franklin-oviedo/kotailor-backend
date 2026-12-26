import { z } from 'zod';
import type { TaggedSql } from '../database/tagged-database.js';

export const invitationListFilterSchema = z.object({
  kind: z.enum(['all', 'customer', 'team']).default('all'),
  status: z.enum(['all', 'pending', 'accepted', 'revoked', 'inactive']).default('all'),
});
export type InvitationListFilter = z.infer<typeof invitationListFilterSchema>;

export class InvitationListForbidden extends Error {}

export class InvitationListService {
  constructor(private readonly db: TaggedSql) {}

  async list(workshopId: string, actorId: string, filter: InvitationListFilter, page: number, pageSize: number) {
    const result = await this.db.$queryRaw<{
      invitations: {
        id: string; kind: 'customer' | 'team'; role: string | null; email: string;
        customerId: string | null; status: 'pending' | 'accepted' | 'revoked' | 'inactive';
        delivery: 'accepted' | 'not_confirmed' | null; createdAt: string; expiresAt: string;
      }[];
      total: number; page: number;
    }[]>`
      WITH actor AS MATERIALIZED (
        SELECT role FROM workshop_memberships WHERE workshop_id=${workshopId}::uuid
          AND user_id=${actorId}::uuid AND role IN ('owner', 'manager')
      ), records AS MATERIALIZED (
        SELECT i.id, 'customer'::text AS kind, NULL::text AS role, i.recipient_email AS email,
          i.customer_id, i.created_at, i.expires_at, i.delivery_status,
          CASE WHEN i.accepted_at IS NOT NULL THEN 'accepted'
               WHEN i.revoked_at IS NOT NULL THEN 'revoked'
               WHEN i.expires_at <= now() THEN 'inactive'
               ELSE 'pending' END AS status
        FROM customer_invitations i WHERE i.workshop_id=${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
        UNION ALL
        SELECT i.id, 'team'::text AS kind, i.role::text, i.recipient_email AS email,
          NULL::uuid AS customer_id, i.created_at, i.expires_at, i.delivery_status,
          CASE WHEN i.accepted_at IS NOT NULL THEN 'accepted'
               WHEN i.revoked_at IS NOT NULL THEN 'revoked'
               WHEN i.expires_at <= now() THEN 'inactive' ELSE 'pending' END AS status
        FROM administrator_invitations i WHERE i.workshop_id=${workshopId}::uuid
          AND EXISTS (SELECT 1 FROM actor WHERE role='owner')
      ), filtered AS MATERIALIZED (
        SELECT * FROM records WHERE (${filter.kind}::text='all' OR kind=${filter.kind}::text)
          AND (${filter.status}::text='all' OR status=${filter.status}::text
            OR (${filter.status}::text='inactive' AND status='revoked'))
      ), stats AS (
        SELECT count(*)::int AS total,
          LEAST(${String(page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${pageSize}::int)))::int AS page
        FROM filtered
      )
      SELECT stats.total, stats.page,
        COALESCE((SELECT json_agg(json_build_object(
          'id', items.id, 'kind', items.kind, 'role', items.role, 'email', items.email,
          'customerId', items.customer_id, 'status', items.status, 'delivery', items.delivery_status,
          'createdAt', items.created_at, 'expiresAt', items.expires_at
        ) ORDER BY items.created_at DESC, items.id DESC)
        FROM (SELECT * FROM filtered ORDER BY created_at DESC, id DESC
          LIMIT ${pageSize}::int OFFSET ((stats.page::bigint - 1) * ${pageSize}::int)) items), '[]'::json) AS invitations
      FROM stats WHERE EXISTS (SELECT 1 FROM actor)
    `;
    if (!result.length) throw new InvitationListForbidden('Workshop manager required');
    const row = result[0];
    return { invitations: row.invitations, pagination: { page: row.page, pageSize, total: row.total },
      hasMore: row.page * pageSize < row.total };
  }

  async listPlatform(actorId: string, status: InvitationListFilter['status'], page: number, pageSize: number) {
    const result = await this.db.$queryRaw<{
      invitations: {
        id: string; kind: 'workshop_creator' | 'workshop_member'; email: string; workshopName: string | null;
        status: 'pending' | 'accepted' | 'revoked' | 'inactive'; delivery: 'accepted' | 'not_confirmed' | null;
        createdAt: string; expiresAt: string;
      }[];
      total: number; page: number;
    }[]>`
      WITH actor AS MATERIALIZED (
        SELECT 1 FROM platform_administrators WHERE user_id=${actorId}::uuid
      ), records AS MATERIALIZED (
        SELECT i.id, i.kind::text AS kind, i.recipient_email AS email, w.name AS workshop_name,
          i.created_at, i.expires_at, i.delivery_status,
          CASE WHEN i.accepted_at IS NOT NULL THEN 'accepted'
               WHEN i.revoked_at IS NOT NULL THEN 'revoked'
               WHEN i.expires_at <= now() THEN 'inactive' ELSE 'pending' END AS status
        FROM administrator_invitations i LEFT JOIN workshops w ON w.id=i.workshop_id
        WHERE i.issued_by_platform AND EXISTS (SELECT 1 FROM actor)
      ), filtered AS MATERIALIZED (
        SELECT * FROM records WHERE (${status}::text='all' OR status=${status}::text
          OR (${status}::text='inactive' AND status='revoked'))
      ), stats AS (
        SELECT count(*)::int AS total,
          LEAST(${String(page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${pageSize}::int)))::int AS page
        FROM filtered
      )
      SELECT stats.total, stats.page,
        COALESCE((SELECT json_agg(json_build_object(
          'id', items.id, 'kind', items.kind, 'email', items.email, 'workshopName', items.workshop_name,
          'status', items.status, 'delivery', items.delivery_status, 'createdAt', items.created_at, 'expiresAt', items.expires_at
        ) ORDER BY items.created_at DESC, items.id DESC)
        FROM (SELECT * FROM filtered ORDER BY created_at DESC, id DESC
          LIMIT ${pageSize}::int OFFSET ((stats.page::bigint - 1) * ${pageSize}::int)) items), '[]'::json) AS invitations
      FROM stats WHERE EXISTS (SELECT 1 FROM actor)
    `;
    if (!result.length) throw new InvitationListForbidden('Platform administrator required');
    const row = result[0];
    return { invitations: row.invitations, pagination: { page: row.page, pageSize, total: row.total },
      hasMore: row.page * pageSize < row.total };
  }
}

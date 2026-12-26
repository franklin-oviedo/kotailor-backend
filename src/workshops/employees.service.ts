import type { TaggedDatabase, TaggedSql } from '../database/tagged-database.js';

type Database = TaggedDatabase & TaggedSql;
type Id = { id: string };

export class EmployeeError extends Error {
  constructor(readonly status: 403 | 409, message: string) { super(message); }
}

export class EmployeesService {
  constructor(private readonly db: Database) {}

  async list(workshopId: string, actorId: string, page: number, pageSize: number) {
    const rows = await this.db.$queryRaw<{
      employees: { id: string; name: string; email: string; active: boolean; role: string | null }[];
      page: number; total: number;
    }[]>`
      WITH actor AS MATERIALIZED (
        SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshopId}::uuid
          AND user_id = ${actorId}::uuid AND role IN ('owner', 'manager')
      ), records AS MATERIALIZED (
        SELECT u.id, u.display_name AS name, u.email, (m.role = 'staff') IS TRUE AS active, m.role
        FROM workshop_employees e JOIN app_users u ON u.id = e.user_id
        LEFT JOIN workshop_memberships m ON m.workshop_id = e.workshop_id AND m.user_id = e.user_id
        WHERE e.workshop_id = ${workshopId}::uuid AND EXISTS (SELECT 1 FROM actor)
      ), stats AS (
        SELECT count(*)::int AS total,
          LEAST(${String(page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${pageSize}::int)))::int AS page
        FROM records
      )
      SELECT stats.total, stats.page, COALESCE((SELECT json_agg(items ORDER BY active DESC, lower(name), id)
        FROM (SELECT * FROM records ORDER BY active DESC, lower(name), id
          LIMIT ${pageSize}::int OFFSET ((stats.page::bigint - 1) * ${pageSize}::int)) items), '[]'::json) AS employees
      FROM stats WHERE EXISTS (SELECT 1 FROM actor)
    `;
    if (!rows.length) throw new EmployeeError(403, 'Workshop manager required');
    return { employees: rows[0].employees, pagination: { page: rows[0].page, pageSize, total: rows[0].total },
      hasMore: rows[0].page * pageSize < rows[0].total };
  }

  async remove(workshopId: string, actorId: string, employeeId: string) {
    return this.db.$transaction(async (tx) => {
      const owner = await tx.$queryRaw<Id[]>`
        SELECT user_id AS id FROM workshop_memberships WHERE workshop_id = ${workshopId}::uuid
          AND user_id = ${actorId}::uuid AND role = 'owner' FOR SHARE
      `;
      if (!owner.length) throw new EmployeeError(403, 'Workshop owner required');
      await tx.$queryRaw<Id[]>`SELECT id FROM workshops WHERE id = ${workshopId}::uuid FOR UPDATE`;
      const employees = await tx.$queryRaw<{ email: string; role: string | null }[]>`
        SELECT u.email, m.role FROM workshop_employees e JOIN app_users u ON u.id = e.user_id
        LEFT JOIN workshop_memberships m ON m.workshop_id = e.workshop_id AND m.user_id = e.user_id
        WHERE e.workshop_id = ${workshopId}::uuid AND e.user_id = ${employeeId}::uuid FOR UPDATE OF e FOR SHARE OF u
      `;
      if (!employees.length) throw new EmployeeError(403, 'Employee unavailable');
      if (employees[0].role !== 'staff') throw new EmployeeError(409, 'Employee access is not active');
      await tx.$queryRaw<Id[]>`
        UPDATE administrator_invitations SET expires_at = LEAST(expires_at, now()),
          revoked_at = clock_timestamp(), revoked_by = ${actorId}::uuid
        WHERE workshop_id = ${workshopId}::uuid AND kind = 'workshop_member'
          AND lower(recipient_email) = lower(${employees[0].email})
          AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING id
      `;
      const removed = await tx.$queryRaw<Id[]>`
        DELETE FROM workshop_memberships WHERE workshop_id = ${workshopId}::uuid
          AND user_id = ${employeeId}::uuid AND role = 'staff' RETURNING user_id AS id
      `;
      if (!removed.length) throw new EmployeeError(409, 'Employee access changed');
      await tx.$queryRaw<Id[]>`
        INSERT INTO workshop_employee_access_events (workshop_id, user_id, actor_id, action)
        VALUES (${workshopId}::uuid, ${employeeId}::uuid, ${actorId}::uuid, 'removed') RETURNING id
      `;
      return { active: false };
    }, { timeout: 15_000, maxWait: 10_000 });
  }
}

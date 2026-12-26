import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AppointmentActor, appointmentRangeSchema, cancelAppointmentSchema, createAppointmentSchema, rescheduleAppointmentSchema,
} from '../../src/appointments/appointments.schema.js';
import { fail, pageOptions, pageResult, type Database, type PageRow } from '../internal/common.js';
import type { SqlClient } from '../workshops/service.js';

const txOptions = { timeout: 15_000, maxWait: 10_000 };
type Actor = AppointmentActor;
type Appointment = { id: string; customerId: string; status: string; version: number };

function validateContext(workshop: string, user: string, actor: Actor, id?: string) {
  if (!z.uuid().safeParse(workshop).success || !z.uuid().safeParse(user).success || !z.enum(AppointmentActor).safeParse(actor).success
    || (id !== undefined && !z.uuid().safeParse(id).success)) fail(400, 'Invalid appointment context');
}
async function authorize(tx: SqlClient, workshop: string, user: string, actor: Actor, customer: string) {
  const rows = actor === AppointmentActor.Workshop
    ? await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid
      AND role IN ('owner', 'manager') FOR SHARE`
    : await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM customer_account_links WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid
      AND customer_id = ${customer}::uuid AND suspended_at IS NULL FOR SHARE`;
  if (!rows.length) fail(404, 'Appointment access denied');
}
async function authorizeAppointment(tx: SqlClient, workshop: string, user: string, actor: Actor, appointment: string) {
  const rows = actor === AppointmentActor.Workshop
    ? await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM appointments a JOIN workshop_memberships m ON m.workshop_id = a.workshop_id
      WHERE a.workshop_id = ${workshop}::uuid AND m.user_id = ${user}::uuid AND a.id = ${appointment}::uuid
        AND m.role IN ('owner', 'manager') FOR SHARE OF m`
    : await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM appointments a JOIN customer_account_links l ON l.workshop_id = a.workshop_id AND l.customer_id = a.customer_id
      WHERE a.workshop_id = ${workshop}::uuid AND l.user_id = ${user}::uuid AND a.id = ${appointment}::uuid AND l.suspended_at IS NULL FOR SHARE OF l`;
  if (!rows.length) fail(404, 'Appointment access denied');
}
async function noCalendarMove(tx: SqlClient, workshop: string) {
  const rows = await tx.$queryRaw<{ pending: string | null }[]>`
    SELECT (SELECT pending_calendar_id FROM workshop_calendar_connections WHERE workshop_id = w.id) AS pending
    FROM workshops w WHERE w.id = ${workshop}::uuid FOR UPDATE
  `;
  if (!rows.length) return fail(404, 'Appointment access denied');
  if (rows[0].pending) return fail(409, 'Appointments cannot be changed during a calendar move');
}
async function responsible(tx: SqlClient, workshop: string, user: string) {
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid FOR SHARE
  `;
  if (!rows.length) fail(400, 'Invalid responsible member');
}
async function lockedAppointment(tx: SqlClient, workshop: string, appointment: string): Promise<Appointment> {
  const rows = await tx.$queryRaw<Appointment[]>`
    SELECT id, customer_id AS "customerId", status, version FROM appointments
    WHERE workshop_id = ${workshop}::uuid AND id = ${appointment}::uuid FOR UPDATE
  `;
  if (!rows.length) return fail(404, 'Appointment not found');
  return rows[0];
}
function scheduled(appointment: Appointment, version: number) {
  if (appointment.status !== 'scheduled' || appointment.version !== version) fail(409, 'Appointment changed');
}
function exclusion(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const obj = error as Record<string, unknown>;
  if (obj.code === '23P01' || obj.originalCode === '23P01') return true;
  return exclusion(obj.meta) || exclusion(obj.cause) || exclusion(obj.driverAdapterError);
}
async function write<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch (error) {
    if (exclusion(error)) return fail(409, 'Responsible is unavailable');
    throw error;
  }
}

export class AppointmentsService {
  constructor(private readonly db: Database) {}

  async options(workshop: string, user: string) {
    validateContext(workshop, user, AppointmentActor.Customer);
    const [customers, responsibles] = await Promise.all([
      this.db.$queryRaw<{ id: string; name: string }[]>`
        SELECT c.id, c.name FROM customer_account_links l
        JOIN customers c ON c.id = l.customer_id AND c.workshop_id = l.workshop_id
        WHERE l.workshop_id = ${workshop}::uuid AND l.user_id = ${user}::uuid AND l.suspended_at IS NULL ORDER BY c.name, c.id`,
      this.db.$queryRaw<{ id: string; name: string }[]>`
        SELECT u.id, u.display_name AS name FROM workshop_memberships m JOIN app_users u ON u.id = m.user_id
        WHERE m.workshop_id = ${workshop}::uuid ORDER BY u.display_name, u.id`,
    ]);
    if (!customers.length) return fail(404, 'Appointment access denied');
    return { customers, responsibles };
  }

  async list(workshop: string, user: string, actor: Actor, from: unknown, to: unknown, page: unknown, pageSize: unknown) {
    validateContext(workshop, user, actor);
    const parsed = appointmentRangeSchema.safeParse({ from, to });
    if (!parsed.success) return fail(400, 'Invalid appointment date range');
    const access = actor === AppointmentActor.Workshop
      ? await this.db.$queryRaw<unknown[]>`SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid AND role IN ('owner', 'manager')`
      : await this.db.$queryRaw<unknown[]>`SELECT 1 FROM customer_account_links WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid AND suspended_at IS NULL`;
    if (!access.length) return fail(404, 'Appointment access denied');
    const options = pageOptions(page, pageSize);
    const [result] = await this.db.$queryRaw<PageRow<{ appointment: Record<string, unknown> }>[]>`
      WITH records AS MATERIALIZED (
        SELECT a.id, a.starts_at, json_build_object(
          'id', a.id, 'customerId', a.customer_id, 'customerName', c.name,
          'orderId', a.order_id, 'orderNumber', o.number, 'responsibleId', a.responsible_id,
          'responsibleName', u.display_name, 'kind', a.kind, 'startsAt', a.starts_at,
          'endsAt', a.ends_at, 'version', a.version, 'synced', a.synced_version = a.version,
          'syncStatus', CASE
            WHEN cc.selected_calendar_id IS NULL THEN 'not_connected'
            WHEN cc.pending_calendar_id IS NOT NULL THEN 'moving'
            WHEN a.synced_version = a.version THEN 'synced'
            WHEN a.calendar_retry_version = a.version AND a.calendar_sync_failure = 'reconciliation' THEN 'needs_attention'
            WHEN a.calendar_retry_version = a.version AND a.calendar_sync_failure = 'unavailable' THEN 'retrying'
            ELSE 'pending' END) AS appointment
        FROM appointments a JOIN customers c ON c.id = a.customer_id AND c.workshop_id = a.workshop_id
        JOIN app_users u ON u.id = a.responsible_id
        LEFT JOIN workshop_orders o ON o.workshop_id = a.workshop_id AND o.id = a.order_id
        LEFT JOIN workshop_calendar_connections cc ON cc.workshop_id = a.workshop_id
        WHERE a.workshop_id = ${workshop}::uuid AND a.status = 'scheduled'
          AND ((${actor}::text = 'workshop' AND EXISTS (SELECT 1 FROM workshop_memberships
            WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid AND role IN ('owner', 'manager')))
          OR (${actor}::text = 'customer' AND EXISTS (SELECT 1 FROM customer_account_links
            WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid AND customer_id = a.customer_id AND suspended_at IS NULL)))
          AND a.starts_at < (${parsed.data.to}::date::timestamp AT TIME ZONE 'America/Santo_Domingo')
          AND a.ends_at > (${parsed.data.from}::date::timestamp AT TIME ZONE 'America/Santo_Domingo')
      ), stats AS (
        SELECT count(*)::int AS total,
          LEAST(${String(options.page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${options.size}::int)))::int AS page FROM records
      )
      SELECT stats.total, stats.page, COALESCE((SELECT json_agg(items ORDER BY starts_at, id) FROM
        (SELECT * FROM records ORDER BY starts_at, id LIMIT ${options.size}::int
          OFFSET ((stats.page::bigint - 1) * ${options.size}::int)) items), '[]'::json) AS rows FROM stats
    `;
    return { appointments: result.rows.map((row) => row.appointment), ...pageResult(result, options.size) };
  }

  async create(workshop: string, user: string, actor: Actor, body: unknown) {
    validateContext(workshop, user, actor);
    const parsed = createAppointmentSchema.safeParse(body);
    if (!parsed.success) return fail(400, 'Invalid appointment');
    const { requestId, ...input } = parsed.data;
    const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return write(() => this.db.$transaction(async (tx) => {
      await authorize(tx, workshop, user, actor, input.customerId);
      await tx.$queryRaw<unknown[]>`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`appointment:${workshop}:${user}:${requestId}`}, 0))) locked`;
      const previous = await tx.$queryRaw<{ id: string; requestHash: string }[]>`
        SELECT id, request_hash AS "requestHash" FROM appointments
        WHERE workshop_id = ${workshop}::uuid AND created_by = ${user}::uuid AND request_id = ${requestId}::uuid
      `;
      if (previous.length) {
        if (previous[0].requestHash !== requestHash) return fail(409, 'Appointment request changed');
        return { id: previous[0].id };
      }
      await noCalendarMove(tx, workshop);
      await responsible(tx, workshop, input.responsibleId);
      const customer = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM customers WHERE workshop_id = ${workshop}::uuid AND id = ${input.customerId}::uuid FOR SHARE
      `;
      if (!customer.length) return fail(400, 'Invalid customer');
      if (input.orderId) {
        const order = await tx.$queryRaw<unknown[]>`
          SELECT 1 FROM workshop_orders WHERE workshop_id = ${workshop}::uuid AND customer_id = ${input.customerId}::uuid
            AND id = ${input.orderId}::uuid FOR SHARE
        `;
        if (!order.length) return fail(400, 'Invalid order');
      }
      const rows = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO appointments (workshop_id, customer_id, order_id, responsible_id, kind, starts_at, ends_at,
          created_by, updated_by, request_id, request_hash)
        VALUES (${workshop}::uuid, ${input.customerId}::uuid, ${input.orderId}::uuid, ${input.responsibleId}::uuid,
          ${input.kind}::appointment_kind, ${input.startsAt}::timestamptz, ${input.endsAt}::timestamptz,
          ${user}::uuid, ${user}::uuid, ${requestId}::uuid, ${requestHash}) RETURNING id
      `;
      return rows[0];
    }, txOptions));
  }

  async reschedule(workshop: string, user: string, actor: Actor, appointmentId: string, body: unknown) {
    validateContext(workshop, user, actor, appointmentId);
    const parsed = rescheduleAppointmentSchema.safeParse(body);
    if (!parsed.success) return fail(400, 'Invalid appointment change');
    return write(() => this.db.$transaction(async (tx) => {
      await authorizeAppointment(tx, workshop, user, actor, appointmentId);
      await noCalendarMove(tx, workshop);
      const appointment = await lockedAppointment(tx, workshop, appointmentId);
      await authorize(tx, workshop, user, actor, appointment.customerId);
      scheduled(appointment, parsed.data.expectedVersion);
      await responsible(tx, workshop, parsed.data.responsibleId);
      const rows = await tx.$queryRaw<{ version: number }[]>`
        UPDATE appointments SET responsible_id = ${parsed.data.responsibleId}::uuid,
          starts_at = ${parsed.data.startsAt}::timestamptz, ends_at = ${parsed.data.endsAt}::timestamptz,
          calendar_absence_seen_at = NULL, version = version + 1, updated_at = now(), updated_by = ${user}::uuid
        WHERE workshop_id = ${workshop}::uuid AND id = ${appointmentId}::uuid RETURNING version
      `;
      return rows[0];
    }, txOptions));
  }

  async cancel(workshop: string, user: string, actor: Actor, appointmentId: string, body: unknown) {
    validateContext(workshop, user, actor, appointmentId);
    const parsed = cancelAppointmentSchema.safeParse(body);
    if (!parsed.success) return fail(400, 'Invalid appointment cancellation');
    return write(() => this.db.$transaction(async (tx) => {
      await authorizeAppointment(tx, workshop, user, actor, appointmentId);
      await noCalendarMove(tx, workshop);
      const appointment = await lockedAppointment(tx, workshop, appointmentId);
      await authorize(tx, workshop, user, actor, appointment.customerId);
      scheduled(appointment, parsed.data.expectedVersion);
      const rows = await tx.$queryRaw<{ version: number }[]>`
        UPDATE appointments SET status = 'cancelled', version = version + 1, calendar_absence_seen_at = NULL,
          updated_at = now(), updated_by = ${user}::uuid
        WHERE workshop_id = ${workshop}::uuid AND id = ${appointmentId}::uuid RETURNING version
      `;
      return rows[0];
    }, txOptions));
  }
}

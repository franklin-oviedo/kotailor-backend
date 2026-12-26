import { Hono } from 'hono';
import { customerEditSchema, customerSchema } from '../../src/customers/customer.schema.js';
import { changedCustomerProfileFields } from '../../src/customers/customer-profile-audit.js';
import { CustomerEmailChangeError, CustomerEmailChangeService } from '../../src/customers/customer-email-change.service.js';
import { deliverCustomerEmailChange } from '../../src/customers/customer-email-delivery.js';
import { readMailConfig, ZohoMail } from '../../src/public-requests/zoho-mail.js';
import { customerEmailChangeSchema } from '../../src/workshops/invitation.schema.js';
import { measurementCatalog, measurementSchema, MeasurementGarment } from '../../src/customers/measurement.schema.js';
import type { SqlClient } from '../workshops/service.js';
import {
  body, fail, id, membership, origin, pageOptions, pageResult, query, searchTerm, withSession,
  type DatabaseFactory, type Env, type PageRow,
} from './common.js';

type Version = { id: string; version: number };
type Measurement = { garment: MeasurementGarment; measurements: Record<string, number> };
const txOptions = { timeout: 15_000, maxWait: 10_000 };

async function lockedCustomer(tx: SqlClient, workshop: string, customer: string, user: string) {
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT c.id FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
    WHERE c.workshop_id = ${workshop}::uuid AND c.id = ${customer}::uuid AND m.user_id = ${user}::uuid
    FOR UPDATE OF c, m
  `;
  if (!rows.length) fail(404, 'Customer not found');
}
async function insertVersion(tx: SqlClient, workshop: string, customer: string, user: string, data: Measurement): Promise<Version> {
  const rows = await tx.$queryRaw<Version[]>`
    INSERT INTO customer_measurement_versions (workshop_id, customer_id, garment, version, measurements, verified_by)
    SELECT ${workshop}::uuid, ${customer}::uuid, ${data.garment}::measurement_garment,
      COALESCE(MAX(version), 0) + 1, ${JSON.stringify(data.measurements)}::jsonb, ${user}::uuid
    FROM customer_measurement_versions WHERE workshop_id = ${workshop}::uuid
      AND customer_id = ${customer}::uuid AND garment = ${data.garment}::measurement_garment
    RETURNING id, version
  `;
  return rows[0];
}
function garmentQuery(value: unknown, optional = false): MeasurementGarment {
  if (value === undefined && optional) return MeasurementGarment.WomensTrousers;
  if (!Object.values(MeasurementGarment).some((item) => item === value)) return fail(400, 'Invalid garment');
  return value as MeasurementGarment;
}

export function customerRoutes(factory: DatabaseFactory) {
  const routes = new Hono<Env>();
  const path = '/workshops/:workshopId/customers';

  routes.get(path, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const term = searchTerm(query(c, 'search'));
    await membership(db, user, workshop);
    const { page, size } = pageOptions(query(c, 'page'), query(c, 'pageSize'));
    const [result] = await db.$queryRaw<PageRow<Record<string, unknown>>[]>`
      WITH records AS MATERIALIZED (
        SELECT id, name, phone, email, kind, document_kind AS "documentKind",
          document_number AS "documentNumber", contact_authorized AS "contactAuthorized", created_at AS "createdAt"
        FROM customers WHERE workshop_id = ${workshop}::uuid
          AND EXISTS (SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid)
          AND (name ILIKE ${term} OR phone ILIKE ${term} OR document_number ILIKE ${term})
      ), stats AS (
        SELECT count(*)::int AS total,
          LEAST(${String(page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${size}::int)))::int AS page FROM records
      )
      SELECT stats.total, stats.page,
        COALESCE((SELECT json_agg(items ORDER BY "createdAt" DESC, id DESC) FROM
          (SELECT * FROM records ORDER BY "createdAt" DESC, id DESC
           LIMIT ${size}::int OFFSET ((stats.page::bigint - 1) * ${size}::int)) items), '[]'::json) AS rows FROM stats
    `;
    return c.json({ customers: result.rows, ...pageResult(result, size) });
  }));

  routes.post(path, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const parsed = customerSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid customer data');
    await membership(db, user, workshop);
    const item = parsed.data;
    const rows = await db.$queryRaw<Record<string, unknown>[]>`
      INSERT INTO customers (workshop_id, name, phone, email, kind, document_kind, document_number, contact_authorized, address)
      SELECT ${workshop}::uuid, ${item.name}, ${item.phone}, ${item.email}, ${item.kind}::customer_kind,
        ${item.documentKind}::fiscal_document_kind, ${item.documentNumber}, ${item.contactAuthorized}, ${item.address ?? null}
      WHERE EXISTS (SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid)
      RETURNING id, name, phone, email, kind, address, document_kind AS "documentKind",
        document_number AS "documentNumber", contact_authorized AS "contactAuthorized", created_at AS "createdAt"
    `;
    if (!rows.length) return fail(403, 'Workshop access denied');
    return c.json(rows[0], 201);
  }));

  routes.get(`${path}/:customerId`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const customer = id(c, 'customerId');
    await membership(db, user, workshop);
    const rows = await db.$queryRaw<Record<string, unknown>[]>`
      SELECT c.id, c.name, c.phone, c.email, c.kind, c.address, c.document_kind AS "documentKind",
        c.document_number AS "documentNumber", c.contact_authorized AS "contactAuthorized", c.created_at AS "createdAt",
        c.profile_revision AS revision
      FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
      WHERE c.workshop_id = ${workshop}::uuid AND c.id = ${customer}::uuid AND m.user_id = ${user}::uuid
    `;
    if (!rows.length) return fail(404, 'Customer not found');
    return c.json({ ...rows[0], measurementCatalog });
  }));

  routes.put(`${path}/:customerId`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const customer = id(c, 'customerId');
    origin(c, frontend);
    const parsed = customerEditSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid customer data');
    const item = parsed.data;
    const updated = await db.$transaction(async (tx) => {
      const roles = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid
          AND role IN ('owner', 'manager') FOR SHARE
      `;
      if (!roles.length) return fail(403, 'Workshop manager required');
      const current = await tx.$queryRaw<{
        revision: number; name: string; phone: string; address: string | null;
        kind: typeof item.kind; documentKind: typeof item.documentKind;
        documentNumber: string | null; contactAuthorized: boolean;
      }[]>`
        SELECT profile_revision AS revision, name, phone, address, kind, document_kind AS "documentKind",
          document_number AS "documentNumber", contact_authorized AS "contactAuthorized"
        FROM customers WHERE workshop_id = ${workshop}::uuid
          AND id = ${customer}::uuid FOR UPDATE
      `;
      if (!current.length) return fail(404, 'Customer not found');
      if (current[0].revision !== item.revision) return fail(409, 'Customer changed');
      const changedFields = changedCustomerProfileFields(current[0], { ...item, address: item.address ?? null });
      const rows = await tx.$queryRaw<Record<string, unknown>[]>`
        UPDATE customers SET name = ${item.name}, phone = ${item.phone}, address = ${item.address ?? null},
          kind = ${item.kind}::customer_kind, document_kind = ${item.documentKind}::fiscal_document_kind,
          document_number = ${item.documentNumber}, contact_authorized = ${item.contactAuthorized},
          profile_revision = profile_revision + 1
        WHERE workshop_id = ${workshop}::uuid AND id = ${customer}::uuid
        RETURNING id, name, phone, email, kind, address, document_kind AS "documentKind",
          document_number AS "documentNumber", contact_authorized AS "contactAuthorized",
          created_at AS "createdAt", profile_revision AS revision
      `;
      await tx.$queryRaw<unknown[]>`
        INSERT INTO workshop_audit_events (workshop_id, actor_id, action, entity_id, changed_fields)
        VALUES (${workshop}::uuid, ${user}::uuid, 'customer.profile_updated', ${customer}::uuid,
          ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(changedFields)}::jsonb)))
        RETURNING id
      `;
      return rows[0];
    }, txOptions);
    return c.json(updated);
  }));

  routes.get(`${path}/:customerId/email-change`, (c) => withSession(c, factory, async (db, user) => {
    try {
      return c.json(await new CustomerEmailChangeService(db).status(id(c, 'workshopId'), id(c, 'customerId'), user));
    } catch (error) {
      if (error instanceof CustomerEmailChangeError) return fail(error.status, error.message);
      throw error;
    }
  }));

  routes.post(`${path}/:customerId/email-change`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const customer = id(c, 'customerId');
    origin(c, frontend);
    const parsed = customerEmailChangeSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid email change');
    const service = new CustomerEmailChangeService(db);
    try {
      const requested = await service.request(workshop, customer, user, parsed.data.newEmail);
      const delivery = await deliverCustomerEmailChange(
        service, () => new ZohoMail(readMailConfig(c.env), db), requested, parsed.data.newEmail,
        frontend, (message) => console.warn(message),
      );
      return c.json({ status: 'pending', expiresAt: requested.expiresAt, ...delivery }, 201);
    } catch (error) {
      if (error instanceof CustomerEmailChangeError) return fail(error.status, error.message);
      throw error;
    }
  }));

  routes.get(`${path}/:customerId/measurements`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const customer = id(c, 'customerId');
    const before = query(c, 'before');
    if (before !== undefined && (typeof before !== 'string' || !/^[1-9]\d{0,8}$/.test(before))) {
      return fail(400, 'Invalid version cursor');
    }
    const garment = garmentQuery(query(c, 'garment'), true);
    await membership(db, user, workshop);
    const existing = await db.$queryRaw<unknown[]>`
      SELECT 1 FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
      WHERE c.workshop_id = ${workshop}::uuid AND c.id = ${customer}::uuid AND m.user_id = ${user}::uuid
    `;
    if (!existing.length) return fail(404, 'Customer not found');
    const page = query(c, 'page');
    const pageSize = query(c, 'pageSize');
    if (page !== undefined || pageSize !== undefined) {
      if (before !== undefined) return fail(400, 'Cannot combine pagination and version cursor');
      const options = pageOptions(page, pageSize);
      const [result] = await db.$queryRaw<PageRow<Record<string, unknown>>[]>`
        WITH records AS MATERIALIZED (
          SELECT v.id, v.garment, v.version, v.measurements, v.verified_at AS "verifiedAt", u.display_name AS "verifiedBy"
          FROM customer_measurement_versions v JOIN app_users u ON u.id = v.verified_by
          JOIN workshop_memberships m ON m.workshop_id = v.workshop_id AND m.user_id = ${user}::uuid
          WHERE v.workshop_id = ${workshop}::uuid AND v.customer_id = ${customer}::uuid AND v.garment = ${garment}::measurement_garment
        ), stats AS (
          SELECT count(*)::int AS total,
            LEAST(${String(options.page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${options.size}::int)))::int AS page FROM records
        )
        SELECT stats.total, stats.page, COALESCE((SELECT json_agg(items ORDER BY version DESC) FROM
          (SELECT * FROM records ORDER BY version DESC LIMIT ${options.size}::int
           OFFSET ((stats.page::bigint - 1) * ${options.size}::int)) items), '[]'::json) AS rows FROM stats
      `;
      return c.json({ versions: result.rows, ...pageResult(result, options.size) });
    }
    const rows = await db.$queryRaw<Record<string, unknown>[]>`
      SELECT v.id, v.garment, v.version, v.measurements, v.verified_at AS "verifiedAt", u.display_name AS "verifiedBy"
      FROM customer_measurement_versions v JOIN app_users u ON u.id = v.verified_by
      JOIN workshop_memberships m ON m.workshop_id = v.workshop_id AND m.user_id = ${user}::uuid
      WHERE v.workshop_id = ${workshop}::uuid AND v.customer_id = ${customer}::uuid
        AND v.garment = ${garment}::measurement_garment AND (${before === undefined ? null : Number(before)}::int IS NULL OR v.version < ${before === undefined ? null : Number(before)}::int)
      ORDER BY v.version DESC LIMIT 21
    `;
    return c.json({ versions: rows.slice(0, 20), hasMore: rows.length > 20 });
  }));

  routes.post(`${path}/:customerId/measurements`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const customer = id(c, 'customerId');
    origin(c, frontend);
    const parsed = measurementSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid measurement data');
    await membership(db, user, workshop);
    const version = await db.$transaction(async (tx) => {
      await lockedCustomer(tx, workshop, customer, user);
      return insertVersion(tx, workshop, customer, user, parsed.data);
    }, txOptions);
    return c.json(version, 201);
  }));

  routes.get(`${path}/:customerId/measurement-submissions`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const customer = id(c, 'customerId');
    const garment = garmentQuery(query(c, 'garment'));
    await membership(db, user, workshop);
    const rows = await db.$queryRaw<{ id: string | null; measurements: Record<string, number> | null; submittedAt: Date | null; submittedBy: string | null }[]>`
      SELECT c.id AS customer_id, s.id, s.measurements, s.submitted_at AS "submittedAt", u.display_name AS "submittedBy"
      FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id AND m.user_id = ${user}::uuid
      LEFT JOIN client_measurement_submissions s ON s.customer_id = c.id AND s.workshop_id = c.workshop_id
        AND s.garment = ${garment}::measurement_garment AND s.verified_version_id IS NULL
      LEFT JOIN app_users u ON u.id = s.submitted_by WHERE c.workshop_id = ${workshop}::uuid AND c.id = ${customer}::uuid
    `;
    if (!rows.length) return fail(404, 'Customer not found');
    const row = rows[0];
    return c.json({ submission: row.id ? { id: row.id, measurements: row.measurements, submittedAt: row.submittedAt, submittedBy: row.submittedBy } : null });
  }));

  routes.post(`${path}/:customerId/measurement-submissions/:submissionId/verify`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const customer = id(c, 'customerId');
    const submission = id(c, 'submissionId');
    origin(c, frontend);
    const parsed = measurementSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid measurement data');
    const version = await db.$transaction(async (tx) => {
      await lockedCustomer(tx, workshop, customer, user);
      const rows = await tx.$queryRaw<{ garment: MeasurementGarment; verified_version_id: string | null }[]>`
        SELECT garment, verified_version_id FROM client_measurement_submissions
        WHERE id = ${submission}::uuid AND workshop_id = ${workshop}::uuid AND customer_id = ${customer}::uuid FOR UPDATE
      `;
      if (!rows.length) return fail(404, 'Submission not found');
      if (rows[0].garment !== parsed.data.garment) return fail(400, 'Invalid garment');
      if (rows[0].verified_version_id) {
        const previous = await tx.$queryRaw<Version[]>`
          SELECT id, version FROM customer_measurement_versions
          WHERE id = ${rows[0].verified_version_id}::uuid AND measurements = ${JSON.stringify(parsed.data.measurements)}::jsonb
        `;
        if (!previous.length) return fail(409, 'Submission already reviewed');
        return previous[0];
      }
      const result = await insertVersion(tx, workshop, customer, user, parsed.data);
      await tx.$queryRaw<unknown[]>`UPDATE client_measurement_submissions SET verified_version_id = ${result.id}::uuid WHERE id = ${submission}::uuid RETURNING id`;
      return result;
    }, txOptions);
    return c.json(version, 201);
  }));
  return routes;
}

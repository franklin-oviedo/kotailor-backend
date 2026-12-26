import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { measurementCatalog } from '../../src/customers/measurement.schema.js';
import { orderSchema, OrderStatus, statusChangeSchema, taxSettingsSchema } from '../../src/orders/orders.schema.js';
import { body, fail, id, origin, withSession, type DatabaseFactory, type Env } from '../internal/common.js';

const txOptions = { timeout: 15_000, maxWait: 10_000 };
const sequence = [OrderStatus.Received, OrderStatus.Cutting, OrderStatus.Sewing, OrderStatus.Fitting, OrderStatus.Ready, OrderStatus.Delivered];

export function orderWriteRoutes(factory: DatabaseFactory) {
  const routes = new Hono<Env>();
  const root = '/workshops/:workshopId';

  routes.put(`${root}/order-settings`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const parsed = taxSettingsSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid tax settings');
    const result = await db.$transaction(async (tx) => {
      const membership = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid
          AND role = 'owner' FOR UPDATE
      `;
      if (!membership.length) return fail(403, 'Owner access required');
      const current = await tx.$queryRaw<{ rate: number | null }[]>`
        SELECT itbis_basis_points AS rate FROM workshops WHERE id = ${workshop}::uuid FOR UPDATE
      `;
      const rows = await tx.$queryRaw<{ itbisBasisPoints: number | null }[]>`
        UPDATE workshops SET itbis_basis_points = ${parsed.data.itbisBasisPoints}::int
        WHERE id = ${workshop}::uuid RETURNING itbis_basis_points AS "itbisBasisPoints"
      `;
      if (current[0].rate !== parsed.data.itbisBasisPoints) {
        await tx.$queryRaw<unknown[]>`
          INSERT INTO workshop_audit_events
            (workshop_id, actor_id, action, entity_id, changed_fields, previous_integer, next_integer)
          VALUES (${workshop}::uuid, ${user}::uuid, 'workshop.order_tax_settings_updated', ${workshop}::uuid,
            ARRAY['itbisBasisPoints'], ${current[0].rate}::int, ${parsed.data.itbisBasisPoints}::int)
          RETURNING id
        `;
      }
      return rows[0];
    }, txOptions);
    return c.json(result);
  }));

  routes.put(`${root}/orders/:orderId/status`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const orderId = id(c, 'orderId');
    origin(c, frontend);
    const parsed = statusChangeSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid status change');
    const { expectedStatus, status } = parsed.data;
    if (Math.abs(sequence.indexOf(expectedStatus) - sequence.indexOf(status)) !== 1) return fail(400, 'Status changes must be between adjacent stages');
    const result = await db.$transaction(async (tx) => {
      const memberships = await tx.$queryRaw<{ display_name: string }[]>`
        SELECT u.display_name FROM workshop_memberships m JOIN app_users u ON u.id = m.user_id
        WHERE m.workshop_id = ${workshop}::uuid AND m.user_id = ${user}::uuid
          AND m.role IN ('owner', 'manager') FOR SHARE OF m
      `;
      if (!memberships.length) return fail(403, 'Owner or manager access required');
      const orders = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM workshop_orders WHERE workshop_id = ${workshop}::uuid AND id = ${orderId}::uuid FOR UPDATE
      `;
      if (!orders.length) return fail(404, 'Order not found');
      if (orders[0].status !== expectedStatus) return fail(409, 'Order status changed');
      await tx.$queryRaw<unknown[]>`
        UPDATE workshop_orders SET status = ${status}::order_status
        WHERE workshop_id = ${workshop}::uuid AND id = ${orderId}::uuid RETURNING id
      `;
      const events = await tx.$queryRaw<Record<string, unknown>[]>`
        INSERT INTO order_status_history (workshop_id, order_id, previous_status, new_status, changed_by, changed_by_name)
        VALUES (${workshop}::uuid, ${orderId}::uuid, ${expectedStatus}::order_status, ${status}::order_status,
          ${user}::uuid, ${memberships[0].display_name})
        RETURNING id, previous_status AS "previousStatus", new_status AS "newStatus",
          changed_by_name AS "changedBy", changed_at AS "changedAt"
      `;
      return { status, event: events[0] };
    }, txOptions);
    return c.json(result);
  }));

  routes.post(`${root}/orders`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const parsed = orderSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid order');
    const input = parsed.data;
    const quantity = input.quantity ?? 1;
    if (input.subtotalCents % quantity !== 0) return fail(400, 'Invalid unit price for quantity');
    const { requestId, ...requestData } = input;
    const requestHash = createHash('sha256').update(JSON.stringify(requestData)).digest('hex');
    const result = await db.$transaction(async (tx) => {
      const memberships = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid FOR SHARE
      `;
      if (!memberships.length) return fail(403, 'Workshop access denied');
      await tx.$queryRaw<unknown[]>`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`${workshop}:${user}:${requestId}`}, 0))) locked`;
      const previous = await tx.$queryRaw<{ id: string; number: number; request_hash: string }[]>`
        SELECT id, number, request_hash FROM workshop_orders
        WHERE workshop_id = ${workshop}::uuid AND created_by = ${user}::uuid AND request_id = ${requestId}::uuid
      `;
      if (previous.length) {
        if (previous[0].request_hash !== requestHash) return fail(409, 'Order request changed');
        return { id: previous[0].id, number: previous[0].number };
      }
      const customers = await tx.$queryRaw<{ id: string; name: string }[]>`
        SELECT id, name FROM customers WHERE workshop_id = ${workshop}::uuid AND id = ${input.customerId}::uuid FOR SHARE
      `;
      if (!customers.length) return fail(400, 'Invalid customer');
      const catalog = await tx.$queryRaw<{ name: string; instructions: string; revision: number; tax_treatment: string; garments: string[] }[]>`
        SELECT name, instructions, revision, tax_treatment, to_json(measurement_garments::text[]) AS garments
        FROM garment_catalog WHERE workshop_id = ${workshop}::uuid AND id = ${input.catalogId}::uuid FOR SHARE
      `;
      if (!catalog.length) return fail(400, 'Invalid catalog item');
      const item = catalog[0];
      if (item.revision !== input.catalogRevision) return fail(409, 'Catalog item changed');
      const versions = await tx.$queryRaw<{ id: string; garment: string; version: number; measurements: Record<string, number>; verifiedAt: Date; verifiedBy: string }[]>`
        SELECT v.id, v.garment, v.version, v.measurements, v.verified_at AS "verifiedAt", u.display_name AS "verifiedBy"
        FROM customer_measurement_versions v JOIN app_users u ON u.id = v.verified_by
        WHERE v.workshop_id = ${workshop}::uuid AND v.customer_id = ${input.customerId}::uuid
          AND v.id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(input.measurementIds)}::jsonb) AS a(value))
      `;
      const garments = versions.map((row) => row.garment);
      if (input.measurementIds.length !== item.garments.length || versions.length !== item.garments.length ||
        new Set(garments).size !== garments.length || !item.garments.every((garment) => garments.includes(garment))) {
        return fail(400, 'Measurements do not match required garments');
      }
      const snapshots = versions.map((row) => {
        const definition = measurementCatalog.find((entry) => entry.id === row.garment);
        if (!definition) return fail(400, 'Unknown measurement template');
        return { ...row, label: definition.label, fields: definition.fields };
      });
      let responsibleName: string | null = null;
      if (input.responsibleId) {
        const responsible = await tx.$queryRaw<{ display_name: string }[]>`
          SELECT u.display_name FROM workshop_memberships m JOIN app_users u ON u.id = m.user_id
          WHERE m.workshop_id = ${workshop}::uuid AND m.user_id = ${input.responsibleId}::uuid FOR SHARE OF m
        `;
        if (!responsible.length) return fail(400, 'Invalid responsible member');
        responsibleName = responsible[0].display_name;
      }
      const workshops = await tx.$queryRaw<{ itbis_basis_points: number | null }[]>`
        SELECT itbis_basis_points FROM workshops WHERE id = ${workshop}::uuid FOR SHARE
      `;
      const rate = item.tax_treatment === 'exempt' ? 0 : workshops[0].itbis_basis_points;
      if (rate !== input.expectedTaxBasisPoints) return fail(409, 'Tax settings changed');
      const taxCents = rate === null ? null : Math.floor((input.subtotalCents * rate + 5000) / 10000);
      const numbers = await tx.$queryRaw<{ last_number: number }[]>`
        INSERT INTO workshop_order_sequences (workshop_id, last_number) VALUES (${workshop}::uuid, 1)
        ON CONFLICT (workshop_id) DO UPDATE SET last_number = workshop_order_sequences.last_number + 1 RETURNING last_number
      `;
      const created = await tx.$queryRaw<{ id: string; number: number }[]>`
        INSERT INTO workshop_orders
          (workshop_id, number, customer_id, customer_name, catalog_name, catalog_instructions, tax_treatment,
           subtotal_cents, tax_basis_points, tax_cents, measurement_snapshots, delivery_local, responsible_name,
           created_by, request_id, request_hash, responsible_id, quantity)
        VALUES (${workshop}::uuid, ${numbers[0].last_number}::int, ${input.customerId}::uuid, ${customers[0].name},
          ${item.name}, ${item.instructions}, ${item.tax_treatment}::tax_treatment, ${input.subtotalCents}::bigint,
          ${rate}::int, ${taxCents}::bigint, ${JSON.stringify(snapshots)}::jsonb, ${input.deliveryLocal}::timestamp,
          ${responsibleName}, ${user}::uuid, ${requestId}::uuid, ${requestHash}, ${input.responsibleId}::uuid, ${quantity}::int)
        RETURNING id, number
      `;
      const usage = await tx.$queryRaw<{ allowed: boolean }[]>`
        SELECT workshop_record_monthly_order(
          ${workshop}::uuid, ${created[0].id}::uuid, ${requestId}::uuid
        ) AS allowed
      `;
      if (!usage[0]?.allowed) return fail(409, 'Monthly order limit reached or subscription is read-only');
      return created[0];
    }, txOptions);
    return c.json(result, 201);
  }));
  return routes;
}

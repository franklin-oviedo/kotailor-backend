import { Hono } from 'hono';
import { orderInvoiceEligible } from '../../src/orders/invoice-eligibility.js';
import { OrderFilter, OrderStatus, ProductionDeliveryFilter, ProductionResponsibleFilter, responsibleFilterSchema } from '../../src/orders/orders.schema.js';
import { fail, id, membership, pageOptions, query, searchTerm, withSession, type DatabaseFactory, type Env } from '../internal/common.js';
import { execute, page } from './sql.js';

export function orderReadRoutes(factory: DatabaseFactory) {
  const routes = new Hono<Env>();
  const root = '/workshops/:workshopId';

  routes.get(`${root}/order-settings`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const rows = await db.$queryRaw<Record<string, unknown>[]>`
      SELECT w.itbis_basis_points AS "itbisBasisPoints", m.role,
        (SELECT COALESCE(json_agg(json_build_object('id', u.id, 'name', u.display_name) ORDER BY u.display_name, u.id), '[]'::json)
         FROM workshop_memberships wm JOIN app_users u ON u.id = wm.user_id WHERE wm.workshop_id = w.id) AS members
      FROM workshops w JOIN workshop_memberships m ON m.workshop_id = w.id
      WHERE w.id = ${workshop}::uuid AND m.user_id = ${user}::uuid
    `;
    if (!rows.length) return fail(403, 'Workshop access denied');
    return c.json(rows[0]);
  }));

  routes.get(`${root}/orders`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const term = searchTerm(query(c, 'search'));
    const filter = query(c, 'filter');
    const eligible = query(c, 'invoiceEligible');
    if (filter !== undefined && !Object.values(OrderFilter).some((item) => item === filter)) return fail(400, 'Invalid filter');
    if (eligible !== undefined && eligible !== 'true') return fail(400, 'Invalid invoice eligibility filter');
    await membership(db, user, workshop);
    const match = `o.workshop_id = $1::uuid AND EXISTS
      (SELECT 1 FROM workshop_memberships WHERE workshop_id = o.workshop_id AND user_id = $3::uuid)
      AND (o.customer_name ILIKE $2 OR o.catalog_name ILIKE $2 OR
        ('OT-' || CASE WHEN length(o.number::text) < 4 THEN lpad(o.number::text, 4, '0') ELSE o.number::text END) ILIKE $2)
      ${eligible === 'true' ? `AND ${orderInvoiceEligible} AND NOT EXISTS
        (SELECT 1 FROM administrative_invoices i WHERE i.workshop_id = o.workshop_id AND i.order_id = o.id AND i.status <> 'void')` : ''}`;
    const values = [workshop, term, user];
    const result = await page<Record<string, unknown>>(db, `
      SELECT o.id, o.number, o.customer_id AS "customerId", o.customer_name AS "customerName", o.catalog_name AS "catalogName",
        o.status, o.quantity, o.subtotal_cents::float8 AS "subtotalCents", o.tax_cents::float8 AS "taxCents",
        o.tax_treatment AS "taxTreatment", o.tax_basis_points AS "taxBasisPoints",
        to_char(o.delivery_local, 'YYYY-MM-DD"T"HH24:MI') AS "deliveryLocal", o.created_at AS "createdAt"
      FROM workshop_orders o WHERE ${match} AND ($4::text = 'all' OR
        ($4::text = 'production' AND o.status IN ('received', 'cutting', 'sewing', 'fitting')) OR
        ($4::text = 'ready' AND o.status = 'ready') OR ($4::text = 'delivered' AND o.status = 'delivered'))`,
    [...values, filter ?? OrderFilter.All], '"createdAt" DESC, id DESC', query(c, 'page'), query(c, 'pageSize'));
    const [counts] = await execute<Record<string, number>>(db, `
      SELECT count(*)::int AS "all", count(*) FILTER (WHERE o.status IN ('received', 'cutting', 'sewing', 'fitting'))::int AS production,
        count(*) FILTER (WHERE o.status = 'ready')::int AS ready, count(*) FILTER (WHERE o.status = 'delivered')::int AS delivered
      FROM workshop_orders o WHERE ${match}`, values);
    const { rows, ...pagination } = result;
    return c.json({ orders: rows, ...pagination, counts });
  }));

  routes.get(`${root}/order-dashboard`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    await membership(db, user, workshop);
    const rows = await db.$queryRaw<Record<string, unknown>[]>`
      WITH active AS (
        SELECT o.number, o.customer_name, o.catalog_name, o.status, o.delivery_local
        FROM workshop_orders o WHERE o.workshop_id = ${workshop}::uuid AND o.status <> 'delivered'
          AND EXISTS (SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = o.workshop_id AND m.user_id = ${user}::uuid)
      ), today AS (SELECT (now() AT TIME ZONE 'America/Santo_Domingo')::date AS day)
      SELECT count(*)::int AS "activeOrders",
        count(*) FILTER (WHERE delivery_local >= today.day AND delivery_local < today.day + INTERVAL '1 day')::int AS "dueToday",
        (SELECT COALESCE(json_agg(json_build_object('number', p.number, 'customerName', p.customer_name,
          'catalogName', p.catalog_name, 'status', p.status,
          'deliveryLocal', to_char(p.delivery_local, 'YYYY-MM-DD"T"HH24:MI')) ORDER BY p.delivery_local, p.number), '[]'::json)
         FROM (SELECT * FROM active ORDER BY delivery_local, number LIMIT 4) p) AS priorities
      FROM active CROSS JOIN today
      HAVING EXISTS (SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid)
    `;
    if (!rows.length) return fail(403, 'Workshop access denied');
    return c.json(rows[0]);
  }));

  routes.get(`${root}/production`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const pageValue = query(c, 'page');
    const sizeValue = query(c, 'pageSize');
    const opts = pageOptions(pageValue, sizeValue);
    const size = sizeValue === undefined ? 20 : opts.size;
    const stage = query(c, 'stage');
    const delivery = query(c, 'delivery');
    const responsible = query(c, 'responsible');
    if (stage !== undefined && (stage === OrderStatus.Delivered || !Object.values(OrderStatus).some((status) => status === stage))) {
      return fail(400, 'Invalid production stage');
    }
    if (delivery !== undefined && !Object.values(ProductionDeliveryFilter).some((value) => value === delivery)) return fail(400, 'Invalid delivery filter');
    const parsedResponsible = responsibleFilterSchema.safeParse(responsible ?? ProductionResponsibleFilter.All);
    if (!parsedResponsible.success) return fail(400, 'Invalid responsible filter');
    const rows = await execute<Record<string, unknown>>(db, `
      WITH active AS (
        SELECT o.id, o.number, o.customer_name, o.catalog_name, o.status, o.delivery_local, o.responsible_name, o.responsible_id
        FROM workshop_orders o WHERE o.workshop_id = $1::uuid AND o.status <> 'delivered'
          AND EXISTS (SELECT 1 FROM workshop_memberships WHERE workshop_id = $1::uuid AND user_id = $2::uuid)
      ), ranked AS (
        SELECT o.id, o.number, o.customer_name, o.catalog_name, o.status, o.delivery_local, o.responsible_name,
          row_number() OVER (PARTITION BY o.status ORDER BY o.delivery_local, o.number) AS position
        FROM active o WHERE ($3::text = 'all' OR (
          o.delivery_local >= date_trunc('week', now() AT TIME ZONE 'America/Santo_Domingo')
          AND o.delivery_local < date_trunc('week', now() AT TIME ZONE 'America/Santo_Domingo') + INTERVAL '1 week'))
          AND ($4::text = 'all' OR ($4::text = 'unassigned' AND o.responsible_id IS NULL AND o.responsible_name IS NULL)
            OR ($4::text = 'historical' AND o.responsible_id IS NULL AND o.responsible_name IS NOT NULL)
            OR o.responsible_id::text = lower($4::text))
      ), counts AS (
        SELECT status, count(*)::int AS total,
          LEAST($5::bigint, GREATEST(1, ceil(count(*)::numeric / $6::int)))::int AS page
        FROM ranked WHERE ($7::text IS NULL OR status::text = $7::text) GROUP BY status
      ), stages AS (
        SELECT ranked.status, total, page,
          json_agg(json_build_object('id', id, 'number', number, 'customerName', customer_name, 'catalogName', catalog_name,
            'deliveryLocal', to_char(delivery_local, 'YYYY-MM-DD"T"HH24:MI'), 'responsibleName', responsible_name)
            ORDER BY delivery_local, number) AS orders
        FROM ranked JOIN counts USING (status)
        WHERE position > (page::bigint - 1) * $6::int AND position <= page::bigint * $6::int
        GROUP BY ranked.status, total, page
      )
      SELECT COALESCE((SELECT json_agg(json_build_object('status', status, 'total', total, 'orders', orders,
          'pagination', json_build_object('total', total, 'page', page, 'pageSize', $6::int))) FROM stages), '[]'::json) AS stages,
        COALESCE((SELECT json_agg(json_build_object('id', members.id, 'name', members.name) ORDER BY members.name, members.id)
          FROM (SELECT DISTINCT u.id, u.display_name AS name FROM active o JOIN app_users u ON u.id = o.responsible_id) members), '[]'::json) AS responsibles,
        EXISTS (SELECT 1 FROM active WHERE responsible_id IS NULL AND responsible_name IS NOT NULL) AS "hasHistorical"
      FROM workshop_memberships WHERE workshop_id = $1::uuid AND user_id = $2::uuid`,
    [workshop, user, delivery ?? ProductionDeliveryFilter.All, parsedResponsible.data, String(opts.page), size, stage ?? null]);
    if (!rows.length) return fail(403, 'Workshop access denied');
    return c.json(rows[0]);
  }));

  routes.get(`${root}/orders/:orderId`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const order = id(c, 'orderId');
    await membership(db, user, workshop);
    const rows = await db.$queryRaw<Record<string, unknown>[]>`
      SELECT o.id, o.number, o.customer_name AS "customerName", o.catalog_name AS "catalogName",
        o.catalog_instructions AS "instructions", o.status, o.quantity, o.tax_treatment AS "taxTreatment",
        o.subtotal_cents::float8 AS "subtotalCents", o.tax_basis_points AS "taxBasisPoints",
        o.tax_cents::float8 AS "taxCents", o.measurement_snapshots AS "measurementSnapshots",
        o.responsible_name AS "responsibleName", o.created_at AS "createdAt",
        u.display_name AS "createdBy", to_char(o.delivery_local, 'YYYY-MM-DD"T"HH24:MI') AS "deliveryLocal"
      FROM workshop_orders o JOIN app_users u ON u.id = o.created_by
      WHERE o.workshop_id = ${workshop}::uuid AND o.id = ${order}::uuid
        AND EXISTS (SELECT 1 FROM workshop_memberships WHERE workshop_id = o.workshop_id AND user_id = ${user}::uuid)
    `;
    if (!rows.length) return fail(404, 'Order not found');
    const history = await page<Record<string, unknown>>(db, `
      SELECT h.id, h.previous_status AS "previousStatus", h.new_status AS "newStatus",
        h.changed_by_name AS "changedBy", h.changed_at AS "changedAt"
      FROM order_status_history h WHERE h.workshop_id = $1::uuid AND h.order_id = $2::uuid
        AND EXISTS (SELECT 1 FROM workshop_memberships WHERE workshop_id = $1::uuid AND user_id = $3::uuid)`,
    [workshop, order, user], '"changedAt" DESC, id DESC', query(c, 'page'), query(c, 'pageSize'));
    const record = rows[0];
    return c.json({ ...record,
      subtotalCents: Number(record.subtotalCents),
      taxCents: record.taxCents === null ? null : Number(record.taxCents),
      history: history.rows, historyHasMore: history.hasMore, historyPagination: history.pagination });
  }));
  return routes;
}

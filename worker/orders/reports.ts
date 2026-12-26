import { Hono } from 'hono';
import { invoiceCollectionCounts, invoiceCollectionJoin } from '../../src/invoices/invoice-collection.js';
import { executiveReportQuerySchema } from '../../src/reports/reports.schema.js';
import { productionReport, productionReportSql } from '../../src/reports/production-report.js';
import { fail, id, withSession, type DatabaseFactory, type Env } from '../internal/common.js';
import { execute } from './sql.js';

const orderFilter = `o.workshop_id = $1::uuid
  AND o.created_at >= ($2::date::timestamp AT TIME ZONE 'America/Santo_Domingo')
  AND o.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'America/Santo_Domingo')
  AND ($4::uuid IS NULL OR o.customer_id = $4::uuid)
  AND ($5::text IS NULL OR o.status::text = $5::text)`;

// Prisma's Worker adapter can return float8 values as strings; Nest's pg
// driver returns numbers for these explicit float8 casts.
function money(row: Record<string, unknown>, fields: readonly string[]) {
  const result = { ...row };
  for (const field of fields) {
    if (result[field] !== null && result[field] !== undefined) result[field] = Number(result[field]);
  }
  return result;
}

export function reportRoutes(factory: DatabaseFactory) {
  const routes = new Hono<Env>();
  routes.get('/workshops/:workshopId/reports/executive', (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const parameters = Object.fromEntries(Object.entries(c.req.queries()).map(([key, values]) =>
      [key, values.length === 1 ? values[0] : values]));
    const parsed = executiveReportQuerySchema.safeParse(parameters);
    if (!parsed.success) return fail(400, 'Invalid executive report filters');
    const filters = parsed.data;
    const access = await db.$queryRaw<unknown[]>`
      SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = ${workshop}::uuid AND m.user_id = ${user}::uuid
        AND m.role IN ('owner', 'manager') AND (${filters.customerId ?? null}::uuid IS NULL OR EXISTS (
          SELECT 1 FROM customers c WHERE c.workshop_id = m.workshop_id AND c.id = ${filters.customerId ?? null}::uuid))
    `;
    if (!access.length) return fail(404, 'Workshop or customer not found');
    const values = [workshop, filters.from, filters.to, filters.customerId ?? null, filters.status ?? null];
    const [summary, monthly, statuses, customers, products, production] = await Promise.all([
      execute<Record<string, unknown>>(db, `
        WITH selected_orders AS MATERIALIZED (
          SELECT o.id, o.customer_id, o.customer_name, o.catalog_name, o.status,
            o.subtotal_cents + COALESCE(o.tax_cents, 0) AS total_cents FROM workshop_orders o WHERE ${orderFilter}
        ), selected_invoices AS MATERIALIZED (
          SELECT i.total_cents, i.has_tax, balance.due_cents, collection.display_status
          FROM administrative_invoices i ${invoiceCollectionJoin}
          WHERE i.workshop_id = $1::uuid AND i.status = 'issued'
            AND i.issue_date >= $2::date AND i.issue_date <= $3::date
            AND ($4::uuid IS NULL OR i.customer_id = $4::uuid)
            AND ($5::text IS NULL OR EXISTS (
              SELECT 1 FROM workshop_orders o WHERE o.workshop_id = i.workshop_id AND o.id = i.order_id AND o.status::text = $5::text))
        ), invoice_counts AS (
          SELECT ${invoiceCollectionCounts('display_status')} FROM selected_invoices
        ), order_balances AS (
          SELECT o.id, o.total_cents,
            COALESCE(sum(CASE WHEN p.kind = 'payment' THEN p.amount_cents ELSE -p.amount_cents END), 0) AS paid_cents
          FROM selected_orders o JOIN workshop_orders source ON source.workshop_id = $1::uuid AND source.id = o.id AND source.tax_cents IS NOT NULL
          LEFT JOIN order_payments p ON p.workshop_id = $1::uuid AND p.order_id = o.id AND p.invoice_id IS NULL
          WHERE NOT EXISTS (SELECT 1 FROM administrative_invoices i WHERE i.workshop_id = $1::uuid AND i.order_id = o.id AND i.status <> 'void')
          GROUP BY o.id, o.total_cents
        ), period_payments AS (
          SELECT p.kind, p.amount_cents FROM order_payments p
          LEFT JOIN workshop_orders o ON o.workshop_id = p.workshop_id AND o.id = p.order_id
          LEFT JOIN administrative_invoices i ON i.workshop_id = p.workshop_id AND i.id = p.invoice_id
          WHERE p.workshop_id = $1::uuid
            AND p.created_at >= ($2::date::timestamp AT TIME ZONE 'America/Santo_Domingo')
            AND p.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'America/Santo_Domingo')
            AND ($4::uuid IS NULL OR COALESCE(o.customer_id, i.customer_id) = $4::uuid)
            AND ($5::text IS NULL OR o.status::text = $5::text)
        ), year_payments AS (
          SELECT p.kind, p.amount_cents FROM order_payments p
          LEFT JOIN workshop_orders o ON o.workshop_id = p.workshop_id AND o.id = p.order_id
          LEFT JOIN administrative_invoices i ON i.workshop_id = p.workshop_id AND i.id = p.invoice_id
          WHERE p.workshop_id = $1::uuid
            AND p.created_at >= (date_trunc('year', $3::date)::timestamp AT TIME ZONE 'America/Santo_Domingo')
            AND p.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'America/Santo_Domingo')
            AND ($4::uuid IS NULL OR COALESCE(o.customer_id, i.customer_id) = $4::uuid)
            AND ($5::text IS NULL OR o.status::text = $5::text)
        ), order_receivables AS (
          SELECT GREATEST(total_cents - paid_cents, 0) AS due_cents FROM order_balances
        )
        SELECT COALESCE((SELECT sum(total_cents) FROM selected_orders), 0)::float8 AS "salesCents",
          COALESCE((SELECT sum(CASE WHEN kind = 'payment' THEN amount_cents ELSE -amount_cents END) FROM period_payments), 0)::float8 AS "collectedCents",
          COALESCE((SELECT sum(due_cents) FROM (SELECT due_cents FROM order_receivables UNION ALL SELECT due_cents FROM selected_invoices) receivables), 0)::float8 AS "outstandingCents",
          COALESCE((SELECT sum(total_cents) FROM selected_invoices), 0)::float8 AS "invoicedCents",
          COALESCE((SELECT sum(due_cents) FROM selected_invoices), 0)::float8 AS "invoiceOutstandingCents",
          (SELECT count(*)::int FROM selected_invoices) AS "invoicesIssued",
          (SELECT COALESCE(sum(total_cents), 0)::float8 FROM selected_invoices WHERE has_tax) AS "invoicedWithTaxCents",
          (SELECT COALESCE(sum(total_cents), 0)::float8 FROM selected_invoices WHERE NOT has_tax) AS "invoicedWithoutTaxCents",
          (SELECT count(*)::int FROM selected_invoices WHERE has_tax) AS "invoicesWithTax",
          (SELECT count(*)::int FROM selected_invoices WHERE NOT has_tax) AS "invoicesWithoutTax",
          invoice_counts.*,
          (SELECT count(*)::int FROM selected_orders WHERE status <> 'delivered') AS "activeOrders",
          (SELECT count(*)::int FROM selected_orders WHERE status IN ('received', 'cutting', 'sewing', 'fitting')) AS "productionOrders",
          (SELECT count(*)::int FROM selected_orders WHERE status = 'delivered') AS "completedOrders",
          (SELECT count(*)::int FROM customers c WHERE c.workshop_id = $1::uuid AND ($4::uuid IS NULL OR c.id = $4::uuid)) AS "totalCustomers",
          (SELECT count(*)::int FROM customers c WHERE c.workshop_id = $1::uuid
            AND c.created_at >= ($2::date::timestamp AT TIME ZONE 'America/Santo_Domingo')
            AND c.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'America/Santo_Domingo')
            AND ($4::uuid IS NULL OR c.id = $4::uuid)) AS "newCustomers",
          (SELECT count(*)::int FROM (SELECT customer_id FROM selected_orders GROUP BY customer_id HAVING count(*) > 1) frequent) AS "frequentCustomers",
          COALESCE((SELECT sum(CASE WHEN kind = 'payment' THEN amount_cents ELSE -amount_cents END) FROM year_payments), 0)::float8 AS "annualIncomeCents"
        FROM invoice_counts`, values),
      execute<Record<string, unknown>>(db, `
        WITH periods AS (
          SELECT generate_series(date_trunc('month', $2::date)::date, date_trunc('month', $3::date)::date, INTERVAL '1 month')::date AS month
        )
        SELECT to_char(m.month, 'YYYY-MM') AS month,
          COALESCE((SELECT sum(o.subtotal_cents + COALESCE(o.tax_cents, 0)) FROM workshop_orders o WHERE o.workshop_id = $1::uuid
            AND o.created_at >= (GREATEST($2::date, m.month)::timestamp AT TIME ZONE 'America/Santo_Domingo')
            AND o.created_at < (LEAST($3::date + 1, (m.month + INTERVAL '1 month')::date)::timestamp AT TIME ZONE 'America/Santo_Domingo')
            AND ($4::uuid IS NULL OR o.customer_id = $4::uuid) AND ($5::text IS NULL OR o.status::text = $5::text)), 0)::float8 AS "salesCents",
          COALESCE((SELECT sum(i.total_cents) FROM administrative_invoices i
            WHERE i.workshop_id = $1::uuid AND i.status = 'issued' AND i.total_cents IS NOT NULL
              AND i.issue_date >= GREATEST($2::date, m.month) AND i.issue_date < LEAST($3::date + INTERVAL '1 day', m.month + INTERVAL '1 month')
              AND ($4::uuid IS NULL OR i.customer_id = $4::uuid) AND ($5::text IS NULL OR EXISTS (
                SELECT 1 FROM workshop_orders o WHERE o.workshop_id = $1::uuid AND o.id = i.order_id AND o.status::text = $5::text))), 0)::float8 AS "invoicedCents",
          COALESCE((SELECT sum(CASE WHEN p.kind = 'payment' THEN p.amount_cents ELSE -p.amount_cents END) FROM order_payments p
            LEFT JOIN workshop_orders o ON o.workshop_id = p.workshop_id AND o.id = p.order_id
            LEFT JOIN administrative_invoices i ON i.workshop_id = p.workshop_id AND i.id = p.invoice_id
            WHERE p.workshop_id = $1::uuid
              AND p.created_at >= (GREATEST($2::date, m.month)::timestamp AT TIME ZONE 'America/Santo_Domingo')
              AND p.created_at < (LEAST($3::date + 1, (m.month + INTERVAL '1 month')::date)::timestamp AT TIME ZONE 'America/Santo_Domingo')
              AND ($4::uuid IS NULL OR COALESCE(o.customer_id, i.customer_id) = $4::uuid)
              AND ($5::text IS NULL OR o.status::text = $5::text)), 0)::float8 AS "collectedCents",
          (SELECT count(*)::int FROM customers c WHERE c.workshop_id = $1::uuid
            AND c.created_at >= (GREATEST($2::date, m.month)::timestamp AT TIME ZONE 'America/Santo_Domingo')
            AND c.created_at < (LEAST($3::date + 1, (m.month + INTERVAL '1 month')::date)::timestamp AT TIME ZONE 'America/Santo_Domingo')
            AND ($4::uuid IS NULL OR c.id = $4::uuid)) AS "newCustomers"
        FROM periods m ORDER BY m.month`, values),
      execute<Record<string, unknown>>(db, `
        SELECT o.status, count(*)::int AS count FROM workshop_orders o WHERE ${orderFilter} GROUP BY o.status ORDER BY o.status`, values),
      execute<Record<string, unknown>>(db, `
        SELECT o.customer_id AS "customerId", o.customer_name AS name, count(*)::int AS orders,
          sum(o.subtotal_cents + COALESCE(o.tax_cents, 0))::float8 AS "salesCents"
        FROM workshop_orders o WHERE ${orderFilter} GROUP BY o.customer_id, o.customer_name
        ORDER BY "salesCents" DESC, orders DESC, name LIMIT 5`, values),
      execute<Record<string, unknown>>(db, `
        SELECT o.catalog_name AS name, count(*)::int AS orders, sum(o.subtotal_cents + COALESCE(o.tax_cents, 0))::float8 AS "salesCents"
        FROM workshop_orders o WHERE ${orderFilter} GROUP BY o.catalog_name ORDER BY orders DESC, "salesCents" DESC, name LIMIT 5`, values),
      execute<Parameters<typeof productionReport>[0]>(db, productionReportSql, values),
    ]);
    return c.json({
      summary: money(summary[0], ['salesCents', 'collectedCents', 'outstandingCents', 'invoicedCents',
        'invoiceOutstandingCents', 'invoicedWithTaxCents', 'invoicedWithoutTaxCents', 'annualIncomeCents']),
      monthly: monthly.map((row) => money(row, ['salesCents', 'invoicedCents', 'collectedCents'])),
      ordersByStatus: statuses,
      topCustomers: customers.map((row) => money(row, ['salesCents'])),
      topProducts: products.map((row) => money(row, ['salesCents'])),
      inventoryCritical: null,
      production: productionReport(production[0]),
    });
  }));
  return routes;
}

import { Hono } from 'hono';
import { catalogSchema, catalogUpdateSchema } from '../../src/catalog/catalog.schema.js';
import { measurementCatalog } from '../../src/customers/measurement.schema.js';
import {
  body, fail, id, membership, origin, pageOptions, pageResult, query, searchTerm, withSession,
  type DatabaseFactory, type Env, type PageRow,
} from './common.js';

export function catalogRoutes(factory: DatabaseFactory) {
  const routes = new Hono<Env>();
  const path = '/workshops/:workshopId/catalog';

  routes.get(path, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const term = searchTerm(query(c, 'search'));
    await membership(db, user, workshop);
    const { page, size } = pageOptions(query(c, 'page'), query(c, 'pageSize'));
    const [result] = await db.$queryRaw<PageRow<Record<string, unknown>>[]>`
      WITH records AS MATERIALIZED (
        SELECT id, name, category, base_price_cents::float8 AS "basePriceCents",
          tax_treatment AS "taxTreatment", measurement_garments::text[] AS "measurementGarments",
          instructions, revision, created_at AS "createdAt"
        FROM garment_catalog WHERE workshop_id = ${workshop}::uuid AND name ILIKE ${term}
          AND EXISTS (SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid)
      ), stats AS (
        SELECT count(*)::int AS total,
          LEAST(${String(page)}::bigint, GREATEST(1, ceil(count(*)::numeric / ${size}::int)))::int AS page FROM records
      )
      SELECT stats.total, stats.page,
        COALESCE((SELECT json_agg(items ORDER BY "createdAt" DESC, id DESC) FROM
          (SELECT * FROM records ORDER BY "createdAt" DESC, id DESC
           LIMIT ${size}::int OFFSET ((stats.page::bigint - 1) * ${size}::int)) items), '[]'::json) AS rows FROM stats
    `;
    return c.json({ items: result.rows, ...pageResult(result, size), measurementCatalog });
  }));

  routes.post(path, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const parsed = catalogSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid catalog data');
    await membership(db, user, workshop);
    const item = parsed.data;
    const rows = await db.$queryRaw<{ id: string }[]>`
      INSERT INTO garment_catalog
        (workshop_id, name, category, base_price_cents, tax_treatment, measurement_garments, instructions)
      SELECT ${workshop}::uuid, ${item.name}, ${item.category}::catalog_category, ${item.basePriceCents}::bigint,
        ${item.taxTreatment}::tax_treatment,
        ARRAY(SELECT value::measurement_garment FROM jsonb_array_elements_text(${JSON.stringify(item.measurementGarments)}::jsonb) AS a(value)),
        ${item.instructions}
      WHERE EXISTS (SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid)
      RETURNING id
    `;
    if (!rows.length) return fail(403, 'Workshop access denied');
    return c.json(rows[0], 201);
  }));

  routes.patch(`${path}/:itemId`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const itemId = id(c, 'itemId');
    origin(c, frontend);
    const parsed = catalogUpdateSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid catalog data');
    await membership(db, user, workshop);
    const item = parsed.data;
    const rows = await db.$queryRaw<{ id: string }[]>`
      UPDATE garment_catalog SET name = ${item.name}, category = ${item.category}::catalog_category,
        base_price_cents = ${item.basePriceCents}::bigint, tax_treatment = ${item.taxTreatment}::tax_treatment,
        measurement_garments = ARRAY(SELECT value::measurement_garment FROM jsonb_array_elements_text(${JSON.stringify(item.measurementGarments)}::jsonb) AS a(value)),
        instructions = ${item.instructions}, revision = revision + 1
      WHERE workshop_id = ${workshop}::uuid AND id = ${itemId}::uuid AND revision = ${item.revision}::int
        AND EXISTS (SELECT 1 FROM workshop_memberships WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid)
      RETURNING id
    `;
    if (!rows.length) {
      const current = await db.$queryRaw<unknown[]>`
        SELECT 1 FROM garment_catalog c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
        WHERE c.workshop_id = ${workshop}::uuid AND c.id = ${itemId}::uuid AND m.user_id = ${user}::uuid
      `;
      if (!current.length) return fail(404, 'Catalog item not found');
      return fail(409, 'Catalog item was modified');
    }
    return c.json(rows[0]);
  }));
  return routes;
}

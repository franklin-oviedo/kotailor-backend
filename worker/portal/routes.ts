import { Hono } from 'hono';
import { z } from 'zod';
import { measurementCatalog, measurementDraftSchema, measurementSchema, validDraftFields } from '../../src/customers/measurement.schema.js';
import { body, fail, id, origin, withSession, type DatabaseFactory, type Env } from '../internal/common.js';
import type { SqlClient } from '../workshops/service.js';

const txOptions = { timeout: 15_000, maxWait: 10_000 };
const submitSchema = z.strictObject({ revision: z.number().int().positive(), confirmed: z.literal(true) });

async function lockLink(tx: SqlClient, workshop: string, user: string): Promise<string> {
  const rows = await tx.$queryRaw<{ customer_id: string }[]>`
    SELECT customer_id FROM customer_account_links WHERE workshop_id = ${workshop}::uuid AND user_id = ${user}::uuid FOR UPDATE
  `;
  if (!rows.length) return fail(404, 'Workshop not found');
  return rows[0].customer_id;
}

export function portalRoutes(factory: DatabaseFactory) {
  const routes = new Hono<Env>();
  const base = '/client/workshops/:workshopId';

  routes.get('/client/workshops', (c) => withSession(c, factory, async (db, user) => {
    const rows = await db.$queryRaw<{ id: string; name: string }[]>`
      SELECT w.id, w.name FROM customer_account_links l JOIN workshops w ON w.id = l.workshop_id
      WHERE l.user_id = ${user}::uuid ORDER BY w.name, w.id LIMIT 101
    `;
    if (!rows.length) return fail(403, 'Customer account link required');
    return c.json({ workshops: rows.slice(0, 100), hasMore: rows.length > 100 });
  }));

  routes.get(`${base}/measurements`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const rows = await db.$queryRaw<{
      garment: string | null; version: number | null; measurements: Record<string, number> | null; verifiedAt: Date | null;
      drafts: unknown[]; submissions: unknown[];
    }[]>`
      SELECT v.garment, v.version, v.measurements, v.verified_at AS "verifiedAt",
        COALESCE((SELECT json_agg(json_build_object('garment', d.garment, 'updatedAt', d.updated_at))
          FROM client_measurement_drafts d WHERE d.customer_id = l.customer_id), '[]'::json) AS drafts,
        COALESCE((SELECT json_agg(json_build_object('id', s.id, 'garment', s.garment,
          'submittedAt', s.submitted_at, 'verified', s.verified_version_id IS NOT NULL))
          FROM (SELECT DISTINCT ON (garment) id, garment, submitted_at, verified_version_id
            FROM client_measurement_submissions WHERE customer_id = l.customer_id AND workshop_id = l.workshop_id
              AND submitted_by = l.user_id ORDER BY garment, submitted_at DESC, id DESC) s), '[]'::json) AS submissions
      FROM customer_account_links l LEFT JOIN LATERAL (
        SELECT DISTINCT ON (garment) garment, version, measurements, verified_at FROM customer_measurement_versions
        WHERE workshop_id = l.workshop_id AND customer_id = l.customer_id ORDER BY garment, version DESC
      ) v ON true WHERE l.workshop_id = ${workshop}::uuid AND l.user_id = ${user}::uuid
    `;
    if (!rows.length) return fail(404, 'Workshop not found');
    return c.json({
      catalog: measurementCatalog,
      versions: rows.filter((row) => row.garment !== null).map(({ drafts: _drafts, submissions: _submissions, ...version }) => version),
      drafts: rows[0].drafts, submissions: rows[0].submissions,
    });
  }));

  routes.get(`${base}/measurement-drafts/:garment`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const definition = measurementCatalog.find((item) => item.id === c.req.param('garment'));
    if (!definition) return fail(400, 'Invalid garment');
    const rows = await db.$queryRaw<{ workshopName: string; measurements: Record<string, number> | null; revision: number | null }[]>`
      SELECT w.name AS "workshopName", d.measurements, d.revision FROM customer_account_links l
      JOIN workshops w ON w.id = l.workshop_id
      LEFT JOIN client_measurement_drafts d ON d.customer_id = l.customer_id AND d.garment = ${definition.id}::measurement_garment
      WHERE l.workshop_id = ${workshop}::uuid AND l.user_id = ${user}::uuid
    `;
    if (!rows.length) return fail(404, 'Workshop not found');
    return c.json({ garment: definition, workshopName: rows[0].workshopName,
      measurements: rows[0].measurements ?? {}, revision: rows[0].revision ?? 0 });
  }));

  routes.put(`${base}/measurement-drafts/:garment`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const definition = measurementCatalog.find((item) => item.id === c.req.param('garment'));
    const parsed = measurementDraftSchema.safeParse(await body(c));
    if (!definition || !parsed.success || !validDraftFields(definition.id, parsed.data.measurements)) return fail(400, 'Invalid draft');
    const result = await db.$transaction(async (tx) => {
      const customer = await lockLink(tx, workshop, user);
      const existing = await tx.$queryRaw<{ revision: number }[]>`
        SELECT revision FROM client_measurement_drafts WHERE customer_id = ${customer}::uuid AND garment = ${definition.id}::measurement_garment
      `;
      if ((existing[0]?.revision ?? 0) !== parsed.data.revision) return fail(409, 'Draft changed');
      const rows = await tx.$queryRaw<{ revision: number }[]>`
        INSERT INTO client_measurement_drafts (customer_id, garment, measurements)
        VALUES (${customer}::uuid, ${definition.id}::measurement_garment, ${JSON.stringify(parsed.data.measurements)}::jsonb)
        ON CONFLICT (customer_id, garment) DO UPDATE SET measurements = EXCLUDED.measurements,
          revision = client_measurement_drafts.revision + 1, updated_at = now() RETURNING revision
      `;
      return rows[0];
    }, txOptions);
    return c.json(result);
  }));

  routes.post(`${base}/measurement-drafts/:garment/submit`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const definition = measurementCatalog.find((item) => item.id === c.req.param('garment'));
    const parsed = submitSchema.safeParse(await body(c));
    if (!definition || !parsed.success) return fail(400, 'Invalid submission');
    const result = await db.$transaction(async (tx) => {
      const customer = await lockLink(tx, workshop, user);
      const drafts = await tx.$queryRaw<{ id: string; revision: number; measurements: Record<string, number> }[]>`
        SELECT id, revision, measurements FROM client_measurement_drafts
        WHERE customer_id = ${customer}::uuid AND garment = ${definition.id}::measurement_garment
      `;
      if (!drafts.length) return fail(409, 'Save the draft first');
      const draft = drafts[0];
      const existing = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM client_measurement_submissions WHERE draft_id = ${draft.id}::uuid
          AND draft_revision = ${parsed.data.revision}::int AND submitted_by = ${user}::uuid
      `;
      if (existing.length) return existing[0];
      if (draft.revision !== parsed.data.revision) return fail(409, 'Draft changed');
      if (!measurementSchema.safeParse({ garment: definition.id, measurements: draft.measurements, confirmed: true }).success) {
        return fail(400, 'Draft is incomplete');
      }
      const pending = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM client_measurement_submissions WHERE customer_id = ${customer}::uuid
          AND garment = ${definition.id}::measurement_garment AND verified_version_id IS NULL
      `;
      if (pending.length) return fail(409, 'A submission is awaiting review');
      const rows = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO client_measurement_submissions (workshop_id, customer_id, submitted_by, garment, draft_id, draft_revision, measurements)
        VALUES (${workshop}::uuid, ${customer}::uuid, ${user}::uuid, ${definition.id}::measurement_garment,
          ${draft.id}::uuid, ${draft.revision}::int, ${JSON.stringify(draft.measurements)}::jsonb) RETURNING id
      `;
      return rows[0];
    }, txOptions);
    return c.json(result, 201);
  }));

  routes.get(`${base}/measurement-submissions/:submissionId`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const submission = id(c, 'submissionId');
    const rows = await db.$queryRaw<Record<string, unknown>[]>`
      SELECT s.id, s.garment, s.measurements, s.submitted_at AS "submittedAt",
        s.verified_version_id IS NOT NULL AS verified, w.name AS "workshopName"
      FROM client_measurement_submissions s
      JOIN customer_account_links l ON l.customer_id = s.customer_id AND l.workshop_id = s.workshop_id
      JOIN workshops w ON w.id = s.workshop_id
      WHERE s.id = ${submission}::uuid AND s.workshop_id = ${workshop}::uuid
        AND l.user_id = ${user}::uuid AND s.submitted_by = ${user}::uuid
    `;
    if (!rows.length) return fail(404, 'Submission not found');
    return c.json({ ...rows[0], catalog: measurementCatalog });
  }));
  return routes;
}

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { publicRequestSchema } from '../../src/public-requests/schema.js';
import { describeMailFailure, readMailConfig, ZohoMail } from '../../src/public-requests/zoho-mail.js';
import { readAuthConfig } from '../auth/config.js';
import { createDatabase } from '../database.js';
import type { WorkerBindings } from '../index.js';
import type { WorkshopsDatabase } from '../workshops/service.js';

type Env = { Bindings: WorkerBindings };
type DatabaseFactory = (url: string) => WorkshopsDatabase;

export function createPublicRequestRoutes(
  factory: DatabaseFactory = (url) => createDatabase(url) as unknown as WorkshopsDatabase,
) {
  const routes = new Hono<Env>();
  routes.post('/public/requests', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    c.header('Cache-Control', 'no-store');
    let db: WorkshopsDatabase | undefined;
    try {
      const auth = readAuthConfig(c.env);
      if (c.req.header('Origin') !== auth.frontendOrigin) {
        return c.json({ statusCode: 403, message: 'Invalid request origin' }, 403);
      }
      if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('Content-Type') ?? '')) {
        return c.json({ statusCode: 400, message: 'Invalid request' }, 400);
      }
      let body: unknown;
      try {
        body = await c.req.json();
      } catch (error) {
        if (error instanceof SyntaxError) return c.json({ statusCode: 400, message: 'Invalid request' }, 400);
        throw error;
      }
      const parsed = publicRequestSchema.safeParse(body);
      if (!parsed.success) return c.json({ statusCode: 400, message: 'Invalid request' }, 400);
      const config = readMailConfig(c.env);
      db = factory(auth.databaseUrl);
      const { confirmationSent } = await new ZohoMail(config, db).send(parsed.data);
      if (!confirmationSent) console.warn('Public request confirmation delivery could not be verified');
      return c.json({ sent: true, confirmationSent }, confirmationSent ? 201 : 202);
    } catch (error) {
      console.error('Public request delivery failed:', describeMailFailure(error));
      return c.json({ statusCode: 503, message: 'Unable to confirm request delivery' }, 503);
    } finally {
      if (db) {
        try { await db.$disconnect(); }
        catch (error) { console.error('Public request database cleanup failed', error instanceof Error ? error.name : 'UnknownError'); }
      }
    }
  });
  return routes;
}

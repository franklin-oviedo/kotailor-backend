import { app } from '../index.js';
import { createDatabase } from '../database.js';
import { withSession, body, id, type Env, type Database } from '../internal/common.js';
import { readCalendarConfig } from './config.js';
import { calendarServices } from './services.js';
import { Hono } from 'hono';

// Test-only entrypoint: it is never imported by the production Worker.
const testing = new Hono<Env>();
testing.post('/_test/:workshopId/:operation', (c) =>
  withSession(c, (url) => createDatabase(url) as unknown as Database, async (db, user) => {
    if (c.env.ENVIRONMENT !== 'test') return c.notFound();
    const config = readCalendarConfig(c.env);
    if (!config) throw new Error('Missing synthetic Calendar configuration');
    const services = calendarServices(db, config);
    const workshop = id(c, 'workshopId');
    const operation = c.req.param('operation');
    if (operation === 'queue') return c.json({ result: await services.queue.processNext(workshop) });
    if (operation === 'move') return c.json(await services.selection.select(workshop, user, await body(c)));
    return c.notFound();
  }));
testing.route('/', app);
export default testing;

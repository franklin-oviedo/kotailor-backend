import { Hono } from 'hono';
import {
  body, defaultFactory, fail, HttpError, id, origin, query, withSession,
  type DatabaseFactory, type Env,
} from '../internal/common.js';
import { readCalendarConfig } from './config.js';
import { calendarServices } from './services.js';

export function createCalendarRoutes(factory: DatabaseFactory = defaultFactory) {
  const routes = new Hono<Env>();
  const root = '/workshops/:workshopId/calendar';
  const handle = (c: Parameters<typeof withSession>[0], operation: Parameters<typeof withSession>[2]) =>
    withSession(c, factory, async (...args) => {
      try {
        return await operation(...args);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        const getStatus = (error as { getStatus?: unknown })?.getStatus;
        const status: unknown = typeof getStatus === 'function' ? getStatus.call(error) : undefined;
        if (status === 400 || status === 401 || status === 403 || status === 404 || status === 409 || status === 503) {
          fail(status, error instanceof Error ? error.message : 'Calendar request failed');
        }
        throw error;
      }
    });
  const services = (c: Parameters<typeof withSession>[0], db: Parameters<typeof calendarServices>[0]) => {
    let config;
    try {
      config = readCalendarConfig(c.env);
    } catch {
      console.error('Worker Calendar configuration is unavailable');
      fail(503, 'Google Calendar is not configured');
    }
    if (!config) fail(503, 'Google Calendar is not configured');
    return calendarServices(db, config);
  };

  routes.post(`${root}/authorization`, (c) => handle(c, async (db, user, frontend, sid) => {
    const { connections } = services(c, db);
    origin(c, frontend);
    return c.json(await connections.begin(id(c, 'workshopId'), user, sid), 201);
  }));
  routes.get(root, (c) => handle(c, async (db, user) =>
    c.json(await services(c, db).connections.status(id(c, 'workshopId'), user))));
  routes.get(`${root}/calendars`, (c) => handle(c, async (db, user) =>
    c.json(await services(c, db).calendars.list(id(c, 'workshopId'), user, query(c, 'pageToken')))));
  routes.get(`${root}/selection`, (c) => handle(c, async (db, user) =>
    c.json(await services(c, db).selection.status(id(c, 'workshopId'), user))));
  routes.post(`${root}/selection`, (c) => handle(c, async (db, user, frontend) => {
    const { selection } = services(c, db);
    origin(c, frontend);
    return c.json(await selection.selectInitial(id(c, 'workshopId'), user, await body(c)));
  }));
  routes.get(`${root}/move`, (c) => handle(c, async (db, user) =>
    c.json(await services(c, db).selection.moveStatus(id(c, 'workshopId'), user))));
  routes.post(`${root}/disconnect`, (c) => handle(c, async (db, user, frontend) => {
    const { connections } = services(c, db);
    origin(c, frontend);
    await connections.disconnect(id(c, 'workshopId'), user);
    return c.body(null, 204);
  }));
  routes.get('/calendar/google/callback', (c) => {
    c.header('Referrer-Policy', 'no-referrer');
    return handle(c, async (db, user, frontend, sid) => {
      const { connections } = services(c, db);
      const state = query(c, 'state');
      const code = query(c, 'code');
      const error = query(c, 'error');
      if (error !== undefined) {
        if (typeof error !== 'string' || !error || code !== undefined) fail(401, 'Invalid calendar authorization');
        await connections.cancel(user, sid, state);
        const result = error === 'access_denied' ? 'cancelled' : 'error';
        return c.redirect(`${frontend}/agenda/calendar?calendar=${result}`, 302);
      }
      await connections.complete(user, sid, state, code);
      return c.redirect(`${frontend}/agenda/calendar?calendar=connected`, 302);
    });
  });
  return routes;
}

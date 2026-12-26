import { Hono } from 'hono';
import { AppointmentActor } from '../../src/appointments/appointments.schema.js';
import { body, id, origin, query, withPortalSession, withSession, type DatabaseFactory, type Env } from '../internal/common.js';
import { AppointmentsService } from './service.js';

export function appointmentRoutes(factory: DatabaseFactory) {
  const routes = new Hono<Env>();
  const workshopPath = '/workshops/:workshopId/appointments';
  const clientPath = '/client/workshops/:workshopId/appointments';
  for (const [path, actor] of [[workshopPath, AppointmentActor.Workshop], [clientPath, AppointmentActor.Customer]] as const) {
    const authorizeSession = actor === AppointmentActor.Customer ? withPortalSession : withSession;
    routes.get(path, (c) => authorizeSession(c, factory, async (db, user) => {
      const workshop = id(c, 'workshopId');
      return c.json(await new AppointmentsService(db).list(workshop, user, actor, query(c, 'from'), query(c, 'to'),
        actor === AppointmentActor.Customer ? query(c, 'page') : undefined,
        actor === AppointmentActor.Customer ? query(c, 'pageSize') : undefined));
    }));
    routes.post(path, (c) => authorizeSession(c, factory, async (db, user, frontend) => {
      const workshop = id(c, 'workshopId');
      origin(c, frontend);
      return c.json(await new AppointmentsService(db).create(workshop, user, actor, await body(c)), 201);
    }));
    routes.put(`${path}/:id`, (c) => authorizeSession(c, factory, async (db, user, frontend) => {
      const workshop = id(c, 'workshopId');
      const appointment = id(c, 'id');
      origin(c, frontend);
      return c.json(await new AppointmentsService(db).reschedule(workshop, user, actor, appointment, await body(c)));
    }));
    routes.post(`${path}/:id/cancel`, (c) => authorizeSession(c, factory, async (db, user, frontend) => {
      const workshop = id(c, 'workshopId');
      const appointment = id(c, 'id');
      origin(c, frontend);
      return c.json(await new AppointmentsService(db).cancel(workshop, user, actor, appointment, await body(c)), 201);
    }));
  }
  routes.get(`${clientPath}/options`, (c) => withPortalSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    return c.json(await new AppointmentsService(db).options(workshop, user));
  }));
  return routes;
}

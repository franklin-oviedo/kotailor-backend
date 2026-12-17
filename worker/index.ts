import { Hono, type MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { checkDatabase } from './database.js';
import { createAuthRoutes, type AuthDependenciesFactory } from './auth/routes.js';
import { createWorkshopsRoutes, type WorkshopsDatabaseFactory } from './workshops/routes.js';
import { createInternalRoutes } from './internal/routes.js';
import type { DatabaseFactory as InternalDatabaseFactory } from './internal/common.js';
import { createPortalAndAppointmentRoutes } from './portal-and-appointments.js';
import { createOrderAndReportRoutes } from './orders/routes.js';
import { createFinanceRoutes } from './finance/routes.js';
import { createCalendarRoutes } from './calendar/routes.js';
import { rateLimit } from './protections/rate-limit.js';
import { scheduledMaintenance } from './protections/maintenance.js';

export type WorkerBindings = {
  DATABASE_URL?: string;
  ENVIRONMENT?: string;
  FRONTEND_ORIGIN?: string;
  GOOGLE_REDIRECT_URI?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
  GOOGLE_CALENDAR_REDIRECT_URI?: string;
  CALENDAR_TOKEN_KEY?: string;
};

const productionOrigin = 'https://tailor.kolectiv.com.do';
const developmentOrigin = 'http://localhost:4200';
const corsOptions = {
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
  exposeHeaders: ['Retry-After', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
};
const allowedCors = cors({ ...corsOptions, origin: (origin) => origin, credentials: true });
const deniedCors = cors({ ...corsOptions, origin: () => null });

export function createApp(
  probe: (url: string) => Promise<void> = checkDatabase,
  authDependencies?: AuthDependenciesFactory,
  workshopsDatabase?: WorkshopsDatabaseFactory,
  internalDatabase?: InternalDatabaseFactory,
  portalDatabase?: InternalDatabaseFactory,
  orderDatabase?: InternalDatabaseFactory,
  financeDatabase?: InternalDatabaseFactory,
  calendarDatabase?: InternalDatabaseFactory,
  requestProtection: MiddlewareHandler<{ Bindings: WorkerBindings }> = rateLimit(),
) {
  const app = new Hono<{ Bindings: WorkerBindings }>();

  app.use('*', (context, next) => {
    const origin = context.req.header('Origin');
    const allowed =
      origin === productionOrigin ||
      (context.env.ENVIRONMENT === 'development' && origin === developmentOrigin);
    return (allowed ? allowedCors : deniedCors)(context, next);
  });
  app.use('*', requestProtection);

  app.get('/', (context) => context.text('Hello World!'));

  app.get('/health', async (context) => {
    context.header('Cache-Control', 'no-store');
    const url = context.env.DATABASE_URL?.trim();
    if (!url) {
      return context.json({ status: 'unavailable', databaseUrlConfigured: false, database: 'unavailable' }, 503);
    }

    try {
      await probe(url);
      return context.json({ status: 'ok', databaseUrlConfigured: true, database: 'ok' }, 200);
    } catch {
      return context.json({ status: 'unavailable', databaseUrlConfigured: true, database: 'unavailable' }, 503);
    }
  });

  app.route('/api/auth', createAuthRoutes(authDependencies));
  app.route('/api', createWorkshopsRoutes(workshopsDatabase));
  app.route('/api', createInternalRoutes(internalDatabase));
  app.route('/api', createPortalAndAppointmentRoutes(portalDatabase));
  app.route('/api', createOrderAndReportRoutes(orderDatabase));
  app.route('/api', createFinanceRoutes(financeDatabase));
  app.route('/api', createCalendarRoutes(calendarDatabase));
  return app;
}

export const app = createApp();
export default { fetch: app.fetch, scheduled: scheduledMaintenance };

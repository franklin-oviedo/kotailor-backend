import { Hono, type MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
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
import { createPublicRequestRoutes } from './public-requests/routes.js';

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
  ZOHO_REGION?: string;
  ZOHO_ACCOUNTS_DOMAIN?: string;
  ZOHO_API_DOMAIN?: string;
  ZOHO_MAIL_ACCOUNT_ID?: string;
  ZOHO_MAIL_FROM?: string;
  ZOHO_MAIL_CONFIRMATION_FROM?: string;
  ZOHO_MAIL_TO?: string;
  ZOHO_MAIL_CACHE_KEY?: string;
  ZOHO_CLIENT_ID?: string;
  ZOHO_CLIENT_SECRET?: string;
  ZOHO_REFRESH_TOKEN?: string;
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
  const jsonBodyLimit = bodyLimit({
    maxSize: 180 * 1024,
    onError: (context) => context.json({ statusCode: 413, message: 'request entity too large' }, 413),
  });
  app.use('*', async (context, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(context.req.method)
      || !/^application\/json(?:\s*;|$)/i.test(context.req.header('Content-Type') ?? '')) {
      return next();
    }
    return jsonBodyLimit(context, next);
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
  app.route('/api', createPublicRequestRoutes());
  return app;
}

export const app = createApp();
export default { fetch: app.fetch, scheduled: scheduledMaintenance };

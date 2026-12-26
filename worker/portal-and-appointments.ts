import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { appointmentRoutes } from './appointments/routes.js';
import { defaultFactory, errorResponse, HttpError, type DatabaseFactory, type Env } from './internal/common.js';
import { portalRoutes } from './portal/routes.js';
import { privacyRequestRoutes } from './portal/privacy-requests.js';

export function createPortalAndAppointmentRoutes(factory: DatabaseFactory = defaultFactory) {
  const routes = new Hono<Env>();
  const limit = bodyLimit({
    maxSize: 100 * 1024,
    onError: (c) => c.json({ statusCode: 413, message: 'request entity too large' }, 413),
  });
  routes.use('*', async (c, next) => {
    // The existing workshop router applies the same parsing and size limit to POST.
    if (c.req.method !== 'PUT' || !/^application\/json(?:\s*;|$)/i.test(c.req.header('Content-Type') ?? '')) return next();
    return limit(c, async () => {
      const text = await c.req.text();
      if (text.length) {
        const index = text.split('').findIndex((char) => char !== ' ' && char !== '\t' && char !== '\n' && char !== '\r');
        const partial = index < 0 ? '' : text.substring(0, index) + '#'.repeat(text.length - index);
        try {
          if (index < 0 || (text[index] !== '{' && text[index] !== '[')) {
            try { JSON.parse(partial); } catch (error) {
              if (error instanceof SyntaxError) {
                throw new SyntaxError(error.message.replace(/#+/g, (placeholder) => text.substring(index, index + placeholder.length)));
              }
              throw error;
            }
          }
          JSON.parse(text);
        } catch (error) {
          if (error instanceof SyntaxError) { c.res = errorResponse(c, new HttpError(400, error.message)); return; }
          throw error;
        }
      }
      await next();
    });
  });
  routes.route('/', portalRoutes(factory));
  routes.route('/', privacyRequestRoutes(factory));
  routes.route('/', appointmentRoutes(factory));
  return routes;
}

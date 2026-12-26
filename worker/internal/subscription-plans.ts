import { Hono } from 'hono';
import { SubscriptionEngineError, SubscriptionEngineService, subscriptionManualActivationSchema, subscriptionOperationSchema } from '../../src/subscriptions/subscription-engine.service.js';
import { body, fail, id, origin, withSession, type DatabaseFactory, type Env } from './common.js';
import { SubscriptionPlansService } from '../../src/subscriptions/subscription-plans.service.js';
import { defaultFactory, type Database } from './common.js';

export function subscriptionPlanRoutes(factory: DatabaseFactory = defaultFactory) {
  const routes = new Hono<Env>();
  routes.get('/subscription-plans', async (c) => {
    c.header('Cache-Control', 'no-store');
    const url = c.env.DATABASE_URL?.trim();
    if (!url) return c.json({ statusCode: 503, message: 'Subscription plans unavailable' }, 503);
    let db: Database | undefined;
    try {
      db = factory(url);
      return c.json(await new SubscriptionPlansService(db).list());
    } catch (error) {
      console.error('Subscription plan catalog failed', error instanceof Error ? error.name : 'UnknownError');
      return c.json({ statusCode: 503, message: 'Subscription plans unavailable' }, 503);
    } finally {
      if (db) {
        try { await db.$disconnect(); }
        catch (error) { console.error('Subscription catalog database cleanup failed', error instanceof Error ? error.name : 'UnknownError'); }
      }
    }
  });
  const root = '/workshops/:workshopId/subscription';
  routes.get(root, (c) => withSession(c, factory, async (db, user) => {
    try { return c.json(await new SubscriptionEngineService(db).get(id(c, 'workshopId'), user)); }
    catch (error) {
      if (error instanceof SubscriptionEngineError) return fail(error.status, error.message);
      throw error;
    }
  }));
  routes.post(`${root}/trial`, (c) => withSession(c, factory, async (db, user, frontend) => {
    origin(c, frontend);
    const parsed = subscriptionOperationSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid subscription operation');
    try { return c.json(await new SubscriptionEngineService(db).startTrial(id(c, 'workshopId'), user, parsed.data.operationId), 201); }
    catch (error) { if (error instanceof SubscriptionEngineError) return fail(error.status, error.message); throw error; }
  }));
  routes.post(`${root}/activate`, (c) => withSession(c, factory, async (db, user, frontend) => {
    origin(c, frontend);
    const parsed = subscriptionManualActivationSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid activation');
    try { return c.json(await new SubscriptionEngineService(db).activate(id(c, 'workshopId'), user, parsed.data), 201); }
    catch (error) { if (error instanceof SubscriptionEngineError) return fail(error.status, error.message); throw error; }
  }));
  routes.post(`${root}/expire`, (c) => withSession(c, factory, async (db, user, frontend) => {
    origin(c, frontend);
    const parsed = subscriptionOperationSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid subscription operation');
    try { return c.json(await new SubscriptionEngineService(db).expire(id(c, 'workshopId'), user, parsed.data.operationId), 201); }
    catch (error) { if (error instanceof SubscriptionEngineError) return fail(error.status, error.message); throw error; }
  }));
  routes.post(`${root}/reactivate`, (c) => withSession(c, factory, async (db, user, frontend) => {
    origin(c, frontend);
    const parsed = subscriptionOperationSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid subscription operation');
    try { return c.json(await new SubscriptionEngineService(db).reactivate(id(c, 'workshopId'), user, parsed.data.operationId), 201); }
    catch (error) { if (error instanceof SubscriptionEngineError) return fail(error.status, error.message); throw error; }
  }));
  return routes;
}

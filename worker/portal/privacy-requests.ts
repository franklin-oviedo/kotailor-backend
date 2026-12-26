import { Hono } from 'hono';
import {
  PrivacyRequestError, PrivacyRequestsService, privacyDecisionSchema, privacyHoldReleaseSchema, privacyHoldSchema,
  privacyIdentitySchema, privacyRequestSchema, privacyApprovalSchema, privacyConservationApprovalSchema,
  privacyAnonymizationSchema, privacySuppressionAttemptSchema,
} from '../../src/privacy/privacy-requests.service.js';
import { body, fail, id, origin, pageOptions, query, withPortalSession, type DatabaseFactory, type Env } from '../internal/common.js';

export function privacyRequestRoutes(factory: DatabaseFactory) {
  const routes = new Hono<Env>();
  const portal = '/client/workshops/:workshopId/deletion-requests';
  const workshop = '/workshops/:workshopId/customers/:customerId/deletion-requests';

  routes.get('/workshops/:workshopId/deletion-requests', (c) => withPortalSession(c, factory, async (db, user) => {
    const workshopId = id(c, 'workshopId');
    const { page, size } = pageOptions(query(c, 'page'), query(c, 'pageSize') ?? '10');
    try { return c.json(await new PrivacyRequestsService(db).listWorkshop(workshopId, user, page, size)); }
    catch (error) {
      if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
      throw error;
    }
  }));

  routes.get('/workshops/:workshopId/deletion-requests/:requestId/references', (c) =>
    withPortalSession(c, factory, async (db, user) => {
      const workshopId = id(c, 'workshopId');
      const requestId = id(c, 'requestId');
      try { return c.json(await new PrivacyRequestsService(db).inspectReferences(workshopId, user, requestId)); }
      catch (error) {
        if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
        throw error;
      }
    }));

  for (const [suffix, identity] of [['review', false], ['identity-attestation', true]] as const) {
    routes.post(`/workshops/:workshopId/deletion-requests/:requestId/${suffix}`, (c) =>
      withPortalSession(c, factory, async (db, user, frontend) => {
        const workshopId = id(c, 'workshopId');
        const requestId = id(c, 'requestId');
        origin(c, frontend);
        if (identity && !privacyIdentitySchema.safeParse(await body(c)).success) return fail(400, 'Identity confirmation required');
        try { return c.json(await new PrivacyRequestsService(db).review(workshopId, user, requestId, identity), 201); }
        catch (error) {
          if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
          throw error;
        }
      }));
  }

  routes.post('/workshops/:workshopId/deletion-requests/:requestId/decisions', (c) =>
    withPortalSession(c, factory, async (db, user, frontend) => {
      const workshopId = id(c, 'workshopId');
      const requestId = id(c, 'requestId');
      origin(c, frontend);
      const parsed = privacyDecisionSchema.safeParse(await body(c));
      if (!parsed.success) return fail(400, 'Invalid privacy decision');
      try { return c.json(await new PrivacyRequestsService(db).decide(workshopId, user, requestId, parsed.data), 201); }
      catch (error) {
        if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
        throw error;
      }
    }));

  routes.post('/workshops/:workshopId/deletion-requests/:requestId/approvals', (c) =>
    withPortalSession(c, factory, async (db, user, frontend) => {
      const workshopId = id(c, 'workshopId');
      const requestId = id(c, 'requestId');
      origin(c, frontend);
      const parsed = privacyApprovalSchema.safeParse(await body(c));
      if (!parsed.success) return fail(400, 'Invalid privacy approval');
      try { return c.json(await new PrivacyRequestsService(db).approve(workshopId, user, requestId, parsed.data), 201); }
      catch (error) {
        if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
        throw error;
      }
    }));

  routes.post('/workshops/:workshopId/deletion-requests/:requestId/conservation', (c) =>
    withPortalSession(c, factory, async (db, user, frontend) => {
      const workshopId = id(c, 'workshopId');
      const requestId = id(c, 'requestId');
      origin(c, frontend);
      const parsed = privacyConservationApprovalSchema.safeParse(await body(c));
      if (!parsed.success) return fail(400, 'Invalid conservation approval');
      try {
        const service = new PrivacyRequestsService(db);
        const references = await service.inspectReferences(workshopId, user, requestId);
        return c.json(await service.conserve(workshopId, references.customerId, user, requestId, parsed.data), 201);
      } catch (error) {
        if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
        throw error;
      }
    }));

  routes.post('/workshops/:workshopId/deletion-requests/:requestId/anonymization', (c) =>
    withPortalSession(c, factory, async (db, user, frontend) => {
      const workshopId = id(c, 'workshopId');
      const requestId = id(c, 'requestId');
      origin(c, frontend);
      const parsed = privacyAnonymizationSchema.safeParse(await body(c));
      if (!parsed.success) return fail(400, 'Invalid anonymization plan');
      try {
        const service = new PrivacyRequestsService(db);
        const references = await service.inspectReferences(workshopId, user, requestId);
        return c.json(await service.prepareAnonymization(workshopId, references.customerId, user, requestId, parsed.data), 201);
      } catch (error) {
        if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
        throw error;
      }
    }));

  routes.post('/workshops/:workshopId/deletion-requests/:requestId/suppression-attempt', (c) =>
    withPortalSession(c, factory, async (db, user, frontend) => {
      const workshopId = id(c, 'workshopId');
      const requestId = id(c, 'requestId');
      origin(c, frontend);
      const parsed = privacySuppressionAttemptSchema.safeParse(await body(c));
      if (!parsed.success) return fail(400, 'Invalid suppression request');
      try {
        return c.json(await new PrivacyRequestsService(db).attemptSuppression(workshopId, user, requestId, parsed.data), 201);
      } catch (error) {
        if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
        throw error;
      }
    }));

  const holds = '/workshops/:workshopId/customers/:customerId/privacy-holds';
  routes.get(holds, (c) => withPortalSession(c, factory, async (db, user) => {
    const workshopId = id(c, 'workshopId');
    const customer = id(c, 'customerId');
    const { page, size } = pageOptions(query(c, 'page'), query(c, 'pageSize') ?? '10');
    try { return c.json(await new PrivacyRequestsService(db).listHolds(workshopId, customer, user, page, size)); }
    catch (error) {
      if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
      throw error;
    }
  }));
  routes.post(holds, (c) => withPortalSession(c, factory, async (db, user, frontend) => {
    const workshopId = id(c, 'workshopId');
    const customer = id(c, 'customerId');
    origin(c, frontend);
    const parsed = privacyHoldSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid privacy hold');
    try { return c.json(await new PrivacyRequestsService(db).createHold(workshopId, customer, user, parsed.data), 201); }
    catch (error) {
      if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
      throw error;
    }
  }));
  routes.post(`${holds}/:holdId/release`, (c) => withPortalSession(c, factory, async (db, user, frontend) => {
    const workshopId = id(c, 'workshopId');
    const customer = id(c, 'customerId');
    const hold = id(c, 'holdId');
    origin(c, frontend);
    const parsed = privacyHoldReleaseSchema.safeParse(await body(c));
    if (!parsed.success) return fail(400, 'Invalid release reason');
    try { return c.json(await new PrivacyRequestsService(db).releaseHold(workshopId, customer, user, hold, parsed.data.reason), 201); }
    catch (error) {
      if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
      throw error;
    }
  }));

  for (const [path, channel] of [[portal, 'portal'], [workshop, 'workshop']] as const) {
    routes.get(path, (c) => withPortalSession(c, factory, async (db, user) => {
      const workshopId = id(c, 'workshopId');
      const customer = channel === 'workshop' ? id(c, 'customerId') : undefined;
      const { page, size } = pageOptions(query(c, 'page'), query(c, 'pageSize') ?? '10');
      try { return c.json(await new PrivacyRequestsService(db).list(workshopId, user, channel, page, size, customer)); }
      catch (error) {
        if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
        throw error;
      }
    }));
    routes.post(path, (c) => withPortalSession(c, factory, async (db, user, frontend) => {
      const workshopId = id(c, 'workshopId');
      const customer = channel === 'workshop' ? id(c, 'customerId') : undefined;
      origin(c, frontend);
      const parsed = privacyRequestSchema.safeParse(await body(c));
      if (!parsed.success) return fail(400, 'Invalid privacy request');
      try { return c.json(await new PrivacyRequestsService(db).create(workshopId, user, channel, parsed.data.requestId, customer), 201); }
      catch (error) {
        if (error instanceof PrivacyRequestError) return fail(error.status, error.message);
        throw error;
      }
    }));
  }
  return routes;
}

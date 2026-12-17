import { createApp } from '../index.js';

// Route-unit tests replace only the rate limiter; protection tests use the real app.
export function createTestApp(
  ...[probe, auth, workshops, internal, portal, orders, finance, calendar]: Parameters<typeof createApp>
) {
  return createApp(probe, auth, workshops, internal, portal, orders, finance, calendar,
    async (_c, next) => { await next(); });
}

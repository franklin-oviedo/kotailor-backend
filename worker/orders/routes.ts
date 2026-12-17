import { Hono } from 'hono';
import { defaultFactory, type DatabaseFactory, type Env } from '../internal/common.js';
import { orderReadRoutes } from './read.js';
import { orderWriteRoutes } from './write.js';
import { reportRoutes } from './reports.js';

// Earlier routers parse and limit POST and PUT bodies before these handlers.
export function createOrderAndReportRoutes(factory: DatabaseFactory = defaultFactory) {
  const routes = new Hono<Env>();
  routes.route('/', orderReadRoutes(factory));
  routes.route('/', orderWriteRoutes(factory));
  routes.route('/', reportRoutes(factory));
  return routes;
}

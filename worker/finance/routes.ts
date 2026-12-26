import { Hono, type Context } from 'hono';
import type { Database as LegacyDatabase } from '../../src/database/database.js';
import { thermalTicketCsp } from '../../src/documents/thermal-ticket.js';
import { InvoicesService } from '../../src/invoices/invoices.service.js';
import { PaymentsService } from '../../src/payments/payments.service.js';
import { InventoryService } from '../../src/inventory/inventory.service.js';
import { ProductionCostsService } from '../../src/inventory/production-costs.service.js';
import { body, defaultFactory, fail, HttpError, id, origin, query, withSession, type Database as WorkerDatabase, type DatabaseFactory, type Env } from '../internal/common.js';
import { PrismaPgPool } from './pg-adapter.js';

function services(db: WorkerDatabase) {
  const legacy = Object.assign(Object.create(null), {
    pool: new PrismaPgPool(db),
  }) as LegacyDatabase;
  return {
    invoices: new InvoicesService(legacy),
    payments: new PaymentsService(legacy),
    inventory: new InventoryService(legacy),
    costs: new ProductionCostsService(legacy),
  };
}

async function perform<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const getStatus = (error as { getStatus?: () => number })?.getStatus;
    const statusCode = typeof getStatus === 'function' ? getStatus.call(error) : 0;
    if ([400, 403, 404, 409].includes(statusCode)) {
      return fail(statusCode as 400 | 403 | 404 | 409, error instanceof Error ? error.message : 'Request failed');
    }
    throw error;
  }
}

function respond(c: Context<Env>, operation: () => Promise<unknown>, status: 200 | 201 = 200) {
  return perform(operation).then((result) => c.json(normalizeMoney(result), status));
}

function normalizeMoney(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeMoney);
  if (value instanceof Date || value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (key.endsWith('Cents') && typeof item === 'string' && /^-?\d+$/.test(item)) {
      const amount = Number(item);
      if (Number.isSafeInteger(amount)) return [key, amount];
    }
    return [key, normalizeMoney(item)];
  }));
}

export function createFinanceRoutes(factory: DatabaseFactory = defaultFactory) {
  const routes = new Hono<Env>();
  const root = '/workshops/:workshopId';

  routes.get(`${root}/billing-profile`, (c) => withSession(c, factory, async (db, user) => {
    const { invoices } = services(db);
    return respond(c, () => invoices.billingProfile(id(c, 'workshopId'), user));
  }));
  routes.put(`${root}/billing-profile`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const { invoices } = services(db);
    const payload = await body(c);
    return respond(c, () => invoices.updateBillingProfile(workshop, user, payload));
  }));
  routes.get(`${root}/invoices`, (c) => withSession(c, factory, async (db, user) => {
    const { invoices } = services(db);
    return respond(c, () => invoices.list(id(c, 'workshopId'), user,
      query(c, 'search'), query(c, 'page'), query(c, 'pageSize'), query(c, 'status')));
  }));
  routes.put(`${root}/invoice-tax-settings`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const payload = await body(c);
    const { invoices } = services(db);
    return respond(c, () => invoices.updateTaxSettings(workshop, user, payload));
  }));
  routes.post(`${root}/orders/apply-pending-itbis`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const payload = await body(c);
    const { invoices } = services(db);
    return respond(c, () => invoices.applyPendingOrderTax(workshop, user, payload), 201);
  }));
  routes.post(`${root}/invoices`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const payload = await body(c);
    const { invoices } = services(db);
    return respond(c, () => invoices.create(workshop, user, payload), 201);
  }));
  routes.get(`${root}/invoices/:invoiceId`, (c) => withSession(c, factory, async (db, user) => {
    const { invoices } = services(db);
    return respond(c, () => invoices.detail(id(c, 'workshopId'), user, id(c, 'invoiceId'),
      query(c, 'page'), query(c, 'pageSize')));
  }));
  routes.get(`${root}/invoices/:invoiceId/pdf`, (c) => withSession(c, factory, async (db, user) => {
    const workshop = id(c, 'workshopId');
    const invoice = id(c, 'invoiceId');
    const { invoices } = services(db);
    const pdf = await perform(() => invoices.pdf(workshop, user, invoice));
    const headers = new Headers({
      'Cache-Control': 'no-store',
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${query(c, 'preview') === 'true' ? 'inline' : 'attachment'}; filename="factura-${invoice}.pdf"`,
    });
    return new Response(new Uint8Array(pdf), { status: 200, headers });
  }));
  routes.get(`${root}/invoices/:invoiceId/ticket`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const invoice = id(c, 'invoiceId');
    const qrUrl = new URL(`/api/workshops/${workshop}/invoices/${invoice}/ticket`, frontend).href;
    const { invoices } = services(db);
    const ticket = await perform(() => invoices.thermalTicket(workshop, user, invoice, qrUrl));
    return new Response(ticket, {
      status: 200,
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': thermalTicketCsp },
    });
  }));
  routes.put(`${root}/invoices/:invoiceId`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const invoice = id(c, 'invoiceId');
    origin(c, frontend);
    const payload = await body(c);
    const { invoices } = services(db);
    return respond(c, () => invoices.update(workshop, user, invoice, payload));
  }));
  routes.post(`${root}/invoices/:invoiceId/issue`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const invoice = id(c, 'invoiceId');
    origin(c, frontend);
    const payload = await body(c);
    const { invoices } = services(db);
    return respond(c, () => invoices.issue(workshop, user, invoice, payload), 201);
  }));
  routes.post(`${root}/invoices/:invoiceId/void`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const invoice = id(c, 'invoiceId');
    origin(c, frontend);
    const payload = await body(c);
    const { invoices } = services(db);
    return respond(c, () => invoices.void(workshop, user, invoice, payload), 201);
  }));
  routes.get(`${root}/invoices/:invoiceId/payments`, (c) => withSession(c, factory, async (db, user) => {
    const { payments } = services(db);
    return respond(c, () => payments.listInvoice(id(c, 'workshopId'), user, id(c, 'invoiceId'),
      query(c, 'includeCustomerBalance') === 'true'));
  }));
  routes.post(`${root}/invoices/:invoiceId/payments`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const invoice = id(c, 'invoiceId');
    origin(c, frontend);
    const payload = await body(c);
    const { payments } = services(db);
    return respond(c, () => payments.createInvoice(workshop, user, invoice, payload), 201);
  }));

  routes.get(`${root}/expense-categories`, (c) => withSession(c, factory, async (db, user) => {
    const { inventory } = services(db);
    return respond(c, () => inventory.listCategories(id(c, 'workshopId'), user));
  }));
  routes.post(`${root}/expense-categories`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const payload = await body(c);
    const { inventory } = services(db);
    return respond(c, () => inventory.createCategory(workshop, user, payload), 201);
  }));
  routes.get(`${root}/expenses`, (c) => withSession(c, factory, async (db, user) => {
    const { inventory } = services(db);
    return respond(c, () => inventory.listExpenses(id(c, 'workshopId'), user));
  }));
  routes.post(`${root}/expenses`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const payload = await body(c);
    const { inventory } = services(db);
    return respond(c, () => inventory.createExpense(workshop, user, payload), 201);
  }));
  routes.get(`${root}/inventory/materials`, (c) => withSession(c, factory, async (db, user) => {
    const { inventory } = services(db);
    return respond(c, () => inventory.listMaterials(id(c, 'workshopId'), user));
  }));
  routes.post(`${root}/inventory/materials`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const payload = await body(c);
    const { inventory } = services(db);
    return respond(c, () => inventory.createMaterial(workshop, user, payload), 201);
  }));
  routes.get(`${root}/inventory/receipts`, (c) => withSession(c, factory, async (db, user) => {
    const { inventory } = services(db);
    return respond(c, () => inventory.listReceipts(id(c, 'workshopId'), user));
  }));
  routes.post(`${root}/inventory/receipts`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    origin(c, frontend);
    const payload = await body(c);
    const { inventory } = services(db);
    return respond(c, () => inventory.confirmReceipt(workshop, user, payload), 201);
  }));
  routes.get(`${root}/inventory/receipts/:receiptId`, (c) => withSession(c, factory, async (db, user) => {
    const { inventory } = services(db);
    return respond(c, () => inventory.receiptDetail(
      id(c, 'workshopId'), user, id(c, 'receiptId'),
    ));
  }));
  routes.post(`${root}/inventory/receipts/:receiptId/payments`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const receipt = id(c, 'receiptId');
    origin(c, frontend);
    const payload = await body(c);
    const { inventory } = services(db);
    return respond(c, () => inventory.createSupplierPayment(workshop, user, receipt, payload), 201);
  }));
  routes.get(`${root}/inventory/materials/:materialId/movements`, (c) => withSession(c, factory, async (db, user) => {
    const { inventory } = services(db);
    return respond(c, () => inventory.listMovements(
      id(c, 'workshopId'), user, id(c, 'materialId'),
    ));
  }));
  routes.post(`${root}/inventory/materials/:materialId/adjustments`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const material = id(c, 'materialId');
    origin(c, frontend);
    const payload = await body(c);
    const { inventory } = services(db);
    return respond(c, () => inventory.adjustMaterial(workshop, user, material, payload), 201);
  }));

  routes.get(`${root}/orders/:orderId/production-costs`, (c) => withSession(c, factory, async (db, user) => {
    const { costs } = services(db);
    return respond(c, () => costs.list(id(c, 'workshopId'), user, id(c, 'orderId'), query(c, 'page'), query(c, 'pageSize')));
  }));
  routes.post(`${root}/orders/:orderId/production-costs`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const order = id(c, 'orderId');
    origin(c, frontend);
    const payload = await body(c);
    const { costs } = services(db);
    return respond(c, () => costs.create(workshop, user, order, payload), 201);
  }));
  routes.post(`${root}/orders/:orderId/production-costs/:costId/reverse`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const order = id(c, 'orderId');
    const cost = id(c, 'costId');
    origin(c, frontend);
    const payload = await body(c);
    const { costs } = services(db);
    return respond(c, () => costs.reverse(workshop, user, order, cost, payload), 201);
  }));

  routes.get(`${root}/orders/:orderId/payments`, (c) => withSession(c, factory, async (db, user) => {
    const { payments } = services(db);
    return respond(c, () => payments.list(id(c, 'workshopId'), user, id(c, 'orderId'),
      query(c, 'includeCustomerBalance') === 'true'));
  }));
  routes.post(`${root}/orders/:orderId/payments`, (c) => withSession(c, factory, async (db, user, frontend) => {
    const workshop = id(c, 'workshopId');
    const order = id(c, 'orderId');
    origin(c, frontend);
    const payload = await body(c);
    const { payments } = services(db);
    return respond(c, () => payments.create(workshop, user, order, payload), 201);
  }));
  routes.get(`${root}/payments/:paymentId/ticket`, (c) => withSession(c, factory, async (db, user) => {
    const { payments } = services(db);
    const ticket = await perform(() => payments.ticket(id(c, 'workshopId'), user, id(c, 'paymentId')));
    return new Response(ticket, {
      status: 200,
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': thermalTicketCsp },
    });
  }));
  routes.get(`${root}/payments/order-receivables`, (c) => withSession(c, factory, async (db, user) => {
    const { payments } = services(db);
    return respond(c, () => payments.listOrderReceivables(id(c, 'workshopId'), user));
  }));
  routes.get(`${root}/payments/manual-receivables`, (c) => withSession(c, factory, async (db, user) => {
    const { payments } = services(db);
    return respond(c, () => payments.listManualReceivables(id(c, 'workshopId'), user));
  }));
  routes.get(`${root}/payments/dashboard`, (c) => withSession(c, factory, async (db, user) => {
    const { payments } = services(db);
    return respond(c, () => payments.dashboard(id(c, 'workshopId'), user, {
      page: query(c, 'page'), pageSize: query(c, 'pageSize'), month: query(c, 'month'),
      method: query(c, 'method'), search: query(c, 'search'),
    }));
  }));
  return routes;
}


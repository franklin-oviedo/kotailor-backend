import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkerBindings } from '../index.js';
import { createTestApp } from '../testing/app.js';
import { newSessionId, signSessionId } from '../auth/cookie.js';
import { SESSION_DURATION_MS } from '../auth/types.js';
import type { SqlClient, WorkshopsDatabase } from '../workshops/service.js';

const databaseSuite = process.env.RUN_WORKER_DB_INTEGRATION === 'true' ? describe : describe.skip;
const env: WorkerBindings = {
  ENVIRONMENT: 'production',
  FRONTEND_ORIGIN: 'https://tailor.kolectiv.com.do',
  GOOGLE_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
  GOOGLE_CLIENT_ID: 'synthetic',
  GOOGLE_CLIENT_SECRET: 'synthetic',
  SESSION_SECRET: 'synthetic-session-secret-over-32-characters',
  DATABASE_URL: 'synthetic-only',
};
const sql = (parts: TemplateStringsArray, values: unknown[]) => ({
  text: parts.map((part, index) => part + (index < values.length ? `$${index + 1}` : '')).join(''),
  values,
});

class PgDatabase implements WorkshopsDatabase {
  constructor(private readonly pool: pg.Pool) {}

  async $queryRaw<T = unknown>(parts: TemplateStringsArray, ...values: unknown[]): Promise<T> {
    return (await this.pool.query(sql(parts, values))).rows as T;
  }

  async $transaction<T>(callback: (tx: SqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: SqlClient = {
        async $queryRaw<R = unknown>(parts: TemplateStringsArray, ...values: unknown[]): Promise<R> {
          return (await client.query(sql(parts, values))).rows as R;
        },
      };
      const result = await callback(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async $disconnect() {}
}

databaseSuite('Worker expense and inventory workflows with isolated PostgreSQL', () => {
  let container: string;
  let pool: pg.Pool;
  let app: ReturnType<typeof createTestApp>;
  let workshop: string;
  let foreignWorkshop: string;
  let owner: string;
  let staff: string;
  let outsider: string;

  beforeAll(async () => {
    const existingDatabase = process.env.KOTAILOR_TEST_DATABASE;
    if (existingDatabase) {
      if (!/^kotailor_invitation_test_[a-f0-9]{32}$/.test(existingDatabase)) throw new Error('An isolated test database is required');
      pool = new pg.Pool({ database: existingDatabase, max: 12 });
    } else {
      container = execFileSync('docker', [
        'run', '--pull=never', '--rm', '-d', '--name',
        `kotailor-inventory-test-${randomBytes(8).toString('hex')}`,
        '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-p', '127.0.0.1::5432', 'postgres:17-alpine',
      ], { encoding: 'utf8' }).trim();
      const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
      pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
    }
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        await pool.query('SELECT 1');
        ready = true;
        break;
      } catch {
        await delay(500);
      }
    }
    if (!ready) throw new Error('Isolated PostgreSQL did not start');
    if (existingDatabase) {
      const existing = await pool.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') LIMIT 1`);
      if (existing.rowCount) throw new Error('The inventory test database must be empty');
    }
    for (const file of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '005_garment_catalog.sql',
      '007_orders.sql', '009_administrator_invitations.sql', '010_customer_invitations.sql',
      '013_order_status_history.sql', '038_expenses_inventory.sql', '039_workshop_administrator_limits.sql',
      '041_customer_invitation_revocation.sql', '042_customer_portal_suspension.sql', '045_workshop_employees.sql',
      '046_order_production_costs.sql', '047_invitation_delivery_and_revocation.sql',
      '050_subscription_plan_catalog.sql', '055_saas_subscription_engine.sql']) {
      await pool.query(await readFile(`migrations/${file}`, 'utf8'));
    }
    const users = await pool.query(
      `INSERT INTO app_users (google_subject,email,display_name)
       VALUES ('owner','owner@example.invalid','Owner'),('staff','staff@example.invalid','Staff'),
         ('outsider','outsider@example.invalid','Outsider') RETURNING id`,
    );
    [owner, staff, outsider] = users.rows.map((row) => row.id as string);
    workshop = (await pool.query(
      "INSERT INTO workshops (name) VALUES ('Synthetic workshop') RETURNING id",
    )).rows[0].id;
    foreignWorkshop = (await pool.query(
      "INSERT INTO workshops (name) VALUES ('Foreign workshop') RETURNING id",
    )).rows[0].id;
    await pool.query("UPDATE workshops SET subscription_plan='starter' WHERE id IN ($1,$2)", [workshop, foreignWorkshop]);
    await pool.query(`UPDATE workshop_subscriptions SET plan_code='starter', status='ACTIVE',
      current_period_ends_at=NULL WHERE workshop_id IN ($1,$2)`, [workshop, foreignWorkshop]);
    await pool.query(
      `INSERT INTO workshop_memberships (workshop_id,user_id,role)
       VALUES ($1,$2,'owner'),($1,$3,'staff'),($4,$5,'owner')`,
      [workshop, owner, staff, foreignWorkshop, outsider],
    );
    app = createTestApp(undefined, undefined, undefined, undefined, undefined, undefined,
      () => new PgDatabase(pool));
  }, 30_000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
  }, 30_000);

  async function browser(userId?: string) {
    const sid = newSessionId();
    if (userId) {
      await pool.query(
        "INSERT INTO sessions (sid,sess,expire) VALUES ($1,$2,now()+interval '8 hours')",
        [sid, JSON.stringify({ userId, authenticatedUntil: Date.now() + SESSION_DURATION_MS })],
      );
    }
    const cookie = `kotailor.sid=${encodeURIComponent(signSessionId(sid, env.SESSION_SECRET!))}`;
    return async (method: string, path: string, data?: unknown, requestOrigin = env.FRONTEND_ORIGIN!) => {
      const headers = new Headers({ Origin: requestOrigin, Cookie: cookie });
      if (data !== undefined) headers.set('Content-Type', 'application/json');
      return app.request(path, {
        method, headers, body: data === undefined ? undefined : JSON.stringify(data),
      }, env);
    };
  }

  const root = () => `/api/workshops/${workshop}`;

  it('scopes manager access and keeps expenses separate from inventory', async () => {
    const ownerBrowser = await browser(owner);
    const staffBrowser = await browser(staff);
    const outsiderBrowser = await browser(outsider);
    const categoryResponse = await ownerBrowser('POST', `${root()}/expense-categories`, { name: 'Servicios' });
    expect(categoryResponse.status).toBe(201);
    const category = await categoryResponse.json() as { id: string };
    const expense = {
      requestId: randomUUID(), categoryId: category.id, occurredOn: '2026-03-01',
      amountCents: 12500, description: 'Mantenimiento de máquina',
    };
    const replay = await Promise.all([
      ownerBrowser('POST', `${root()}/expenses`, expense),
      ownerBrowser('POST', `${root()}/expenses`, expense),
    ]);
    expect(replay.map((response) => response.status)).toEqual([201, 201]);
    expect(await replay[0].json()).toEqual(await replay[1].json());
    expect((await staffBrowser('POST', `${root()}/expenses`, expense)).status).toBe(403);
    expect((await outsiderBrowser('GET', `${root()}/expenses`)).status).toBe(403);
    expect((await ownerBrowser('GET', `/api/workshops/${foreignWorkshop}/expenses`)).status).toBe(403);
    expect((await ownerBrowser('GET', `${root()}/inventory/materials`)).status).toBe(200);
    expect((await pool.query('SELECT count(*)::int AS count FROM inventory_movements')).rows[0].count).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM operating_expenses')).rows[0].count).toBe(1);
  });

  it('receives idempotently, allocates costs, blocks stock overdraw and serializes supplier payments', async () => {
    const ownerBrowser = await browser(owner);
    const materialResponse = await ownerBrowser('POST', `${root()}/inventory/materials`, {
      name: 'Lino', baseUnitCode: 'm',
      purchaseUnits: [
        { unitCode: 'cm', label: 'Centímetro' },
        { unitCode: 'package', label: 'Rollo de 10 m', factorToBase: '10' },
      ],
    });
    expect(materialResponse.status).toBe(201);
    const material = await materialResponse.json() as { id: string };
    const listedMaterials = await (await ownerBrowser('GET', `${root()}/inventory/materials`)).json() as {
      materials: Array<{ id: string; units: Array<{ id: string; unitCode: string }> }>;
    };
    const units = listedMaterials.materials.find((entry) => entry.id === material.id)!.units;
    const roll = units.find((unit) => unit.unitCode.startsWith('package:'))!;
    const meter = units.find((unit) => unit.unitCode === 'm')!;
    const receipt = {
      requestId: randomUUID(), receivedOn: '2026-03-02', supplierName: 'Proveedor sintético',
      documentReference: 'DOC-SYN-1',
      lines: [
        { lineId: randomUUID(), materialId: material.id, quantity: '2', unitId: roll.id,
          unitPriceCents: 1000, discountCents: 0, taxCents: 100, taxIncludedInInventoryCost: true },
        { lineId: randomUUID(), materialId: material.id, quantity: '1', unitId: meter.id,
          unitPriceCents: 200, discountCents: 0, taxCents: 50, taxIncludedInInventoryCost: false },
        { lineId: randomUUID(), materialId: material.id, quantity: '100',
          unitId: units.find((unit) => unit.unitCode === 'cm')!.id,
          unitPriceCents: 0, discountCents: 0, taxCents: null, taxIncludedInInventoryCost: null },
      ],
      charges: [{ description: 'Flete', amountCents: 1 }],
    };
    const duplicateReceipts = await Promise.all([
      ownerBrowser('POST', `${root()}/inventory/receipts`, receipt),
      ownerBrowser('POST', `${root()}/inventory/receipts`, receipt),
    ]);
    expect(duplicateReceipts.map((response) => response.status)).toEqual([201, 201]);
    const receiptResult = await duplicateReceipts[0].json() as { id: string };
    expect(await duplicateReceipts[1].json()).toEqual(receiptResult);
    const detail = await (await ownerBrowser('GET', `${root()}/inventory/receipts/${receiptResult.id}`)).json() as {
      totalCents: number; lines: Array<{ baseQuantity: string; additionalChargeCents: number; inventoryCostCents: number }>;
    };
    expect(detail.totalCents).toBe(2351);
    expect(detail.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ baseQuantity: '20.000000000000000000', additionalChargeCents: 1, inventoryCostCents: 2101 }),
      expect.objectContaining({ baseQuantity: '1.000000000000000000', additionalChargeCents: 0, inventoryCostCents: 200 }),
      expect.objectContaining({ baseQuantity: '1.000000000000000000', inventoryCostCents: 0 }),
    ]));
    const balances = await (await ownerBrowser('GET', `${root()}/inventory/materials`)).json() as {
      materials: Array<{ id: string; balance: string; averageCostCentsPerBaseUnit: string }>;
    };
    const balanceBeforeOut = balances.materials.find((entry) => entry.id === material.id)!;
    expect(balanceBeforeOut.balance).toBe('22.000000000000000000');
    const stockOut = await ownerBrowser('POST', `${root()}/inventory/materials/${material.id}/adjustments`, {
      requestId: randomUUID(), direction: 'out', quantity: '23', unitId: meter.id, reason: 'Conteo correctivo',
    });
    expect(stockOut.status).toBe(409);
    const validOut = await ownerBrowser('POST', `${root()}/inventory/materials/${material.id}/adjustments`, {
      requestId: randomUUID(), direction: 'out', quantity: '0.5', unitId: meter.id, reason: 'Uso no productivo',
    });
    expect(validOut.status).toBe(201);
    const validOutMovement = await validOut.json() as { id: string };
    const balanceAfterStockOut = (await (await ownerBrowser('GET', `${root()}/inventory/materials`)).json() as {
      materials: Array<{ id: string; balance: string; averageCostCentsPerBaseUnit: string }>;
    }).materials.find((entry) => entry.id === material.id)!;
    expect(balanceAfterStockOut.averageCostCentsPerBaseUnit).toBe(balanceBeforeOut.averageCostCentsPerBaseUnit);
    expect(balanceAfterStockOut.balance).toBe('21.500000000000000000');
    expect((await ownerBrowser('POST', `${root()}/inventory/materials/${material.id}/adjustments`, {
      requestId: randomUUID(), correctsMovementId: validOutMovement.id, direction: 'in',
      quantity: '0.4', unitId: meter.id, reason: 'Cantidad no coincidente',
    })).status).toBe(400);
    const correction = await ownerBrowser('POST', `${root()}/inventory/materials/${material.id}/adjustments`, {
      requestId: randomUUID(), correctsMovementId: validOutMovement.id, direction: 'in',
      quantity: '0.5', unitId: meter.id, reason: 'Corrección de salida',
    });
    expect(correction.status).toBe(201);
    expect((await ownerBrowser('POST', `${root()}/inventory/materials/${material.id}/adjustments`, {
      requestId: randomUUID(), correctsMovementId: validOutMovement.id, direction: 'in',
      quantity: '0.5', unitId: meter.id, reason: 'Segundo reverso',
    })).status).toBe(409);
    const balanceAfterOut = (await (await ownerBrowser('GET', `${root()}/inventory/materials`)).json() as {
      materials: Array<{ id: string; balance: string; averageCostCentsPerBaseUnit: string }>;
    }).materials.find((entry) => entry.id === material.id)!;
    expect(balanceAfterOut.balance).toBe(balanceBeforeOut.balance);

    const firstPayment = {
      requestId: randomUUID(), amountCents: 1000, method: 'transfer',
    };
    const firstPaymentResponse = await ownerBrowser(
      'POST', `${root()}/inventory/receipts/${receiptResult.id}/payments`, firstPayment,
    );
    expect(firstPaymentResponse.status).toBe(201);
    expect((await ownerBrowser(
      'POST', `${root()}/inventory/receipts/${receiptResult.id}/payments`, firstPayment,
    )).status).toBe(201);
    const concurrentPayments = await Promise.all([
      ownerBrowser('POST', `${root()}/inventory/receipts/${receiptResult.id}/payments`, {
        requestId: randomUUID(), amountCents: 800, method: 'cash',
      }),
      ownerBrowser('POST', `${root()}/inventory/receipts/${receiptResult.id}/payments`, {
        requestId: randomUUID(), amountCents: 800, method: 'card',
      }),
    ]);
    expect(concurrentPayments.map((response) => response.status).sort((left, right) => left - right)).toEqual([201, 409]);
    const paidReceipt = await (await ownerBrowser('GET', `${root()}/inventory/receipts/${receiptResult.id}`)).json() as {
      paidCents: number; payments: unknown[];
    };
    expect(paidReceipt.paidCents).toBe(1800);
    expect(paidReceipt.payments).toHaveLength(2);
    expect((await pool.query(
      'SELECT count(*)::int AS count FROM inventory_movements WHERE workshop_id = $1',
      [workshop],
    )).rows[0].count).toBe(5);
    const movementHistory = (await ownerBrowser(
      'GET', `${root()}/inventory/materials/${material.id}/movements`,
    ).then((response) => response.json())).movements as Array<{
      id: string; correctsMovementId: string | null; totalCostCents: number;
    }>;
    const originalOut = movementHistory.find((movement) => movement.id === validOutMovement.id)!;
    expect(movementHistory).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: (await correction.json()).id, correctsMovementId: validOutMovement.id,
        totalCostCents: originalOut.totalCostCents,
      }),
    ]));
    await expect(pool.query('UPDATE inventory_receipts SET total_cents = total_cents WHERE id = $1', [receiptResult.id]))
      .rejects.toMatchObject({ code: '55000' });
    const paymentId = (paidReceipt.payments as Array<{ id: string }>)[0].id;
    await expect(pool.query('DELETE FROM inventory_supplier_payments WHERE id = $1', [paymentId]))
      .rejects.toMatchObject({ code: '55000' });
  });

  it('records and reverses order costs without crossing workshops or losing inventory history', async () => {
    const ownerBrowser = await browser(owner);
    const staffBrowser = await browser(staff);
    const customer = (await pool.query(
      "INSERT INTO customers (workshop_id,name,phone,kind) VALUES ($1,'Cliente sintético','8095550100','person') RETURNING id",
      [workshop],
    )).rows[0].id as string;
    const order = (await pool.query(
      `INSERT INTO workshop_orders
       (workshop_id,number,customer_id,customer_name,catalog_name,catalog_instructions,tax_treatment,subtotal_cents,
        measurement_snapshots,delivery_local,created_by,status)
       VALUES ($1,1,$2,'Cliente sintético','Prenda','', 'exempt',10000,'[]','2026-03-03',$3,'delivered') RETURNING id`,
      [workshop, customer, owner],
    )).rows[0].id as string;
    await pool.query("INSERT INTO workshop_employees (workshop_id,user_id) VALUES ($1,$2)", [workshop, staff]);
    const made = await ownerBrowser('POST', `${root()}/inventory/materials`,
      { name: 'Tela sintética', baseUnitCode: 'm', purchaseUnits: [] });
    const material = await made.json() as { id: string };
    const materials = await (await ownerBrowser('GET', `${root()}/inventory/materials`)).json() as {
      materials: Array<{ id: string; units: Array<{ id: string }> }>;
    };
    const unit = materials.materials.find((entry) => entry.id === material.id)!.units[0].id;
    const inventoryRequestId = randomUUID();
    expect((await ownerBrowser('POST', `${root()}/inventory/materials/${material.id}/adjustments`, {
      requestId: inventoryRequestId, direction: 'in', quantity: '5', unitId: unit, totalCostCents: 500, reason: 'Inventario inicial',
    })).status).toBe(201);
    const url = `${root()}/orders/${order}/production-costs`;
    const input = { requestId: randomUUID(), kind: 'material', materialId: material.id, unitId: unit,
      quantity: '2', description: 'Tela de la orden' };
    expect((await staffBrowser('POST', url, input)).status).toBe(403);
    expect((await ownerBrowser('GET', `/api/workshops/${foreignWorkshop}/orders/${order}/production-costs`)).status).toBe(403);
    expect((await ownerBrowser('POST', url, { ...input, requestId: inventoryRequestId })).status).toBe(409);
    expect((await pool.query('SELECT balance::text FROM inventory_materials WHERE id=$1', [material.id])).rows[0].balance)
      .toBe('5.000000000000000000');
    const copies = await Promise.all([ownerBrowser('POST', url, input), ownerBrowser('POST', url, input)]);
    expect(copies.map((response) => response.status)).toEqual([201, 201]);
    const cost = await copies[0].json() as { id: string };
    expect(await copies[1].json()).toEqual(cost);
    expect((await ownerBrowser('POST', url, { ...input, quantity: '9', requestId: randomUUID() })).status).toBe(409);
    expect((await ownerBrowser('POST', url, {
      requestId: randomUUID(), kind: 'labor', amountCents: 1500, description: 'Costura', employeeId: staff,
    })).status).toBe(201);
    expect((await ownerBrowser('POST', url, {
      requestId: randomUUID(), kind: 'external', amountCents: 1000, taxCents: 180, taxIncluded: true, description: 'Bordado',
    })).status).toBe(201);
    expect((await ownerBrowser('POST', url, {
      requestId: randomUUID(), kind: 'other', amountCents: 300, description: 'Otro costo',
    })).status).toBe(201);
    const summary = await (await ownerBrowser('GET', url)).json() as {
      totalCents: number; salesCents: number; grossMarginCents: number;
    };
    expect(summary).toMatchObject({ totalCents: 3180, salesCents: 10000, grossMarginCents: 6820 });
    const movement = (await pool.query('SELECT inventory_movement_id FROM order_production_costs WHERE id=$1', [cost.id])).rows[0].inventory_movement_id;
    expect((await ownerBrowser('POST', `${root()}/inventory/materials/${material.id}/adjustments`, {
      requestId: randomUUID(), direction: 'in', quantity: '2', unitId: unit, correctsMovementId: movement, reason: 'Corrección externa',
    })).status).toBe(409);
    const reverse = { requestId: randomUUID(), reason: 'Material devuelto', returnMaterial: true };
    expect((await ownerBrowser('POST', `${url}/${cost.id}/reverse`, { ...reverse, requestId: inventoryRequestId })).status).toBe(409);
    expect((await pool.query('SELECT balance::text FROM inventory_materials WHERE id=$1', [material.id])).rows[0].balance)
      .toBe('3.000000000000000000');
    const reversed = await Promise.all([
      ownerBrowser('POST', `${url}/${cost.id}/reverse`, reverse),
      ownerBrowser('POST', `${url}/${cost.id}/reverse`, reverse),
    ]);
    expect(reversed.map((response) => response.status)).toEqual([201, 201]);
    expect(await reversed[0].json()).toEqual(await reversed[1].json());
    expect((await ownerBrowser('POST', `${url}/${cost.id}/reverse`, { ...reverse, requestId: randomUUID() })).status).toBe(409);
    const after = await (await ownerBrowser('GET', url)).json() as { totalCents: number };
    expect(after.totalCents).toBe(2980);
    expect((await pool.query('SELECT balance::text FROM inventory_materials WHERE id=$1', [material.id])).rows[0].balance)
      .toBe('5.000000000000000000');
    const notReturned = await ownerBrowser('POST', url, { ...input, quantity: '1', requestId: randomUUID() });
    const consumed = await notReturned.json() as { id: string };
    expect(notReturned.status).toBe(201);
    expect((await ownerBrowser('POST', `${url}/${consumed.id}/reverse`, {
      requestId: randomUUID(), reason: 'Material no recuperable', returnMaterial: false,
    })).status).toBe(201);
    expect((await pool.query('SELECT balance::text FROM inventory_materials WHERE id=$1', [material.id])).rows[0].balance)
      .toBe('4.000000000000000000');
    expect((await (await ownerBrowser('GET', url)).json()).totalCents).toBe(2980);
    await expect(pool.query('UPDATE order_production_costs SET description=description WHERE id=$1', [cost.id]))
      .rejects.toMatchObject({ code: '55000' });
    const concurrent = await Promise.all([
      ownerBrowser('POST', url, { ...input, requestId: randomUUID(), quantity: '3' }),
      ownerBrowser('POST', url, { ...input, requestId: randomUUID(), quantity: '3' }),
    ]);
    expect(concurrent.map((response) => response.status).sort()).toEqual([201, 409]);
    for (let index = 0; index < 11; index++) {
      expect((await ownerBrowser('POST', url, {
        requestId: randomUUID(), kind: 'other', amountCents: 1, description: `Costo ${index}`,
      })).status).toBe(201);
    }
    const first = await (await ownerBrowser('GET', `${url}?page=1&pageSize=10`)).json() as {
      costs: Array<{ id: string }>; totalCents: number; hasMore: boolean; pagination: { page: number };
    };
    const second = await (await ownerBrowser('GET', `${url}?page=2&pageSize=10`)).json() as typeof first;
    expect(first).toMatchObject({ totalCents: 3291, hasMore: true, pagination: { page: 1, pageSize: 10 } });
    expect(first.costs).toHaveLength(10);
    expect(second).toMatchObject({ totalCents: 3291, hasMore: false, pagination: { page: 2, pageSize: 10 } });
    expect(second.costs.every((item) => !first.costs.some((previous) => previous.id === item.id))).toBe(true);
    expect((await ownerBrowser('GET', `${url}?page=0`)).status).toBe(400);
  });
});

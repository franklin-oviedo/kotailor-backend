import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import pg from 'pg';
import request from 'supertest';
import { IdentityRepository } from '../src/auth/identity.repository.js';
import { SessionGuard } from '../src/auth/session.guard.js';
import { CONFIGURATION, type Configuration } from '../src/config.js';
import { Database } from '../src/database/database.js';
import { configureHttp } from '../src/http.js';
import { InventoryController } from '../src/inventory/inventory.controller.js';
import { InventoryService } from '../src/inventory/inventory.service.js';
import { ProductionCostsService } from '../src/inventory/production-costs.service.js';
import { newSessionId, signSessionId } from '../worker/auth/cookie.js';
import { SESSION_DURATION_MS } from '../worker/auth/types.js';

const databaseSuite = process.env.RUN_COSTS_HTTP_INTEGRATION === 'true' ? describe : describe.skip;

databaseSuite('Production costs Nest HTTP endpoints', () => {
  let app: NestExpressApplication;
  let pool: pg.Pool;
  let workshop: string;
  let order: string;
  let ownerCookie: string;
  let staffCookie: string;
  const config: Configuration = {
    production: false, port: 3000, frontendOrigin: 'http://localhost:4200', apiOrigin: 'http://localhost:3000',
    googleRedirectUri: 'http://localhost:3000/api/auth/google/callback', googleClientId: 'synthetic',
    googleClientSecret: 'synthetic', sessionSecret: 'synthetic-session-secret-over-32-characters',
    databaseUrl: 'postgres://synthetic.invalid/synthetic',
  };

  beforeAll(async () => {
    const database = process.env.KOTAILOR_TEST_DATABASE;
    if (!database || !/^kotailor_invitation_test_[a-f0-9]{32}$/.test(database)) {
      throw new Error('An isolated test database is required');
    }
    pool = new pg.Pool({ database, max: 10 });
    const existing = await pool.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f') LIMIT 1`);
    if (existing.rowCount) throw new Error('The production costs test database must be empty');
    for (const file of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '005_garment_catalog.sql',
      '007_orders.sql', '009_administrator_invitations.sql', '010_customer_invitations.sql',
      '013_order_status_history.sql', '038_expenses_inventory.sql', '039_workshop_administrator_limits.sql',
      '041_customer_invitation_revocation.sql', '042_customer_portal_suspension.sql', '045_workshop_employees.sql',
      '046_order_production_costs.sql', '047_invitation_delivery_and_revocation.sql',
      '050_subscription_plan_catalog.sql', '055_saas_subscription_engine.sql']) {
      await pool.query(await readFile(`migrations/${file}`, 'utf8'));
    }
    const users = await pool.query<{ id: string }>(
      `INSERT INTO app_users (google_subject,email,display_name)
       VALUES ('http-owner','owner@example.invalid','Owner'),('http-staff','staff@example.invalid','Staff') RETURNING id`,
    );
    const [owner, staff] = users.rows.map((row) => row.id);
    workshop = (await pool.query<{ id: string }>(
      "INSERT INTO workshops (name) VALUES ('Synthetic workshop') RETURNING id",
    )).rows[0].id;
    await pool.query("UPDATE workshops SET subscription_plan='starter' WHERE id=$1", [workshop]);
    await pool.query(`UPDATE workshop_subscriptions SET plan_code='starter', status='ACTIVE',
      current_period_ends_at=NULL WHERE workshop_id=$1`, [workshop]);
    await pool.query(
      "INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'staff')",
      [workshop, owner, staff],
    );
    const customer = (await pool.query<{ id: string }>(
      "INSERT INTO customers (workshop_id,name,phone,kind) VALUES ($1,'Synthetic','8095550100','person') RETURNING id",
      [workshop],
    )).rows[0].id;
    order = (await pool.query<{ id: string }>(
      `INSERT INTO workshop_orders
       (workshop_id,number,customer_id,customer_name,catalog_name,catalog_instructions,tax_treatment,subtotal_cents,
        measurement_snapshots,delivery_local,created_by)
       VALUES ($1,1,$2,'Synthetic','Garment','','exempt',10000,'[]','2031-02-01',$3) RETURNING id`,
      [workshop, customer, owner],
    )).rows[0].id;
    const cookie = async (userId: string): Promise<string> => {
      const sid = newSessionId();
      await pool.query("INSERT INTO sessions (sid,sess,expire) VALUES ($1,$2,now()+interval '8 hours')",
        [sid, JSON.stringify({ userId, authenticatedUntil: Date.now() + SESSION_DURATION_MS,
          cookie: { originalMaxAge: SESSION_DURATION_MS, expires: new Date(Date.now() + SESSION_DURATION_MS).toISOString(),
            secure: false, httpOnly: true, path: '/', sameSite: 'lax' } })]);
      return `kotailor.sid=${encodeURIComponent(signSessionId(sid, config.sessionSecret))}`;
    };
    ownerCookie = await cookie(owner);
    staffCookie = await cookie(staff);
    const module = await Test.createTestingModule({
      controllers: [InventoryController],
      providers: [InventoryService, ProductionCostsService, SessionGuard, IdentityRepository,
        { provide: Database, useValue: { pool } },
        { provide: CONFIGURATION, useValue: config },
      ],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    configureHttp(app, config);
    await app.init();
  }, 30_000);

  afterAll(async () => {
    if (app) await app.close();
    if (pool) await pool.end();
  });

  it('enforces session, role and origin and preserves idempotent costs and corrections', async () => {
    const url = `/api/workshops/${workshop}/orders/${order}/production-costs`;
    const input = { requestId: randomUUID(), kind: 'labor', amountCents: 1500, description: 'Synthetic labor' };
    await request(app.getHttpServer()).get(url).expect(401);
    await request(app.getHttpServer()).get(url).set('Cookie', staffCookie).expect(403);
    await request(app.getHttpServer()).post(url).set('Cookie', ownerCookie).send(input).expect(403);
    const first = await request(app.getHttpServer()).post(url).set('Cookie', ownerCookie)
      .set('Origin', config.frontendOrigin).send(input).expect(201);
    const retry = await request(app.getHttpServer()).post(url).set('Cookie', ownerCookie)
      .set('Origin', config.frontendOrigin).send(input).expect(201);
    expect(retry.body.id).toBe(first.body.id);
    const before = await request(app.getHttpServer()).get(url).set('Cookie', ownerCookie)
      .query({ page: 1, pageSize: 10 }).expect(200).expect('Cache-Control', 'no-store');
    expect(before.body).toMatchObject({ totalCents: 1500, salesCents: 10000, pagination: { page: 1 }, hasMore: false });
    await request(app.getHttpServer()).post(`${url}/${first.body.id}/reverse`).set('Cookie', ownerCookie)
      .set('Origin', config.frontendOrigin)
      .send({ requestId: randomUUID(), reason: 'Synthetic correction' }).expect(201);
    const after = await request(app.getHttpServer()).get(url).set('Cookie', ownerCookie).expect(200);
    expect(after.body.totalCents).toBe(0);
    expect(after.body.costs).toHaveLength(2);
  });
});

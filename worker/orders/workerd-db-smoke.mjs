import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare, convertV4MiniflareOptions, WebSocketPair, Response as MiniflareResponse } from 'miniflare';
import pg from 'pg';

let container;
let pool;
let worker;
try {
  const existingDatabase = process.env.KOTAILOR_TEST_DATABASE;
  if (existingDatabase) {
    assert.match(existingDatabase, /^kotailor_invitation_test_[a-f0-9]{32}$/);
    pool = new pg.Pool({ database: existingDatabase, max: 12 });
  } else {
    container = execFileSync('docker', ['run', '--pull=never', '--rm', '-d', '--name',
      `kotailor-workerd-orders-${randomBytes(8).toString('hex')}`, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
      '-p', '127.0.0.1::5432', 'postgres:17-alpine'], { encoding: 'utf8' }).trim();
    const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
    pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 12 });
  }
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try { await pool.query('SELECT 1'); ready = true; break; } catch { await delay(500); }
  }
  assert(ready, 'Isolated PostgreSQL did not start');
  if (existingDatabase) {
    const existing = await pool.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f') LIMIT 1`);
    assert.equal(existing.rowCount, 0, 'The orders test database must be empty');
  }
  for (const file of ['001_identity.sql', '002_clients.sql', '003_measurements.sql', '004_measurement_garments.sql',
    '005_garment_catalog.sql', '006_catalog_revision.sql', '007_orders.sql', '008_order_idempotency.sql',
    '009_administrator_invitations.sql', '010_customer_invitations.sql',
    '013_order_status_history.sql', '014_order_responsible.sql', '024_order_payments.sql', '025_administrative_invoices.sql',
    '026_invoice_payment_links.sql', '027_invoice_issued_total_constraint.sql', '028_payment_reference.sql',
    '029_invoice_reissue_after_void.sql', '030_optional_invoice_tax.sql', '031_invoice_company_seal.sql',
    '032_customer_address.sql', '033_workshop_commercial_name.sql', '034_catalog_laundry.sql', '035_order_quantity.sql', '036_worker_rate_limits.sql',
    '038_expenses_inventory.sql', '039_workshop_administrator_limits.sql',
    '041_customer_invitation_revocation.sql', '042_customer_portal_suspension.sql',
    '045_workshop_employees.sql', '046_order_production_costs.sql', '047_invitation_delivery_and_revocation.sql',
    '048_workshop_audit_events.sql', '049_audit_tax_settings.sql',
    '050_subscription_plan_catalog.sql', '055_saas_subscription_engine.sql']) {
    await pool.query(await readFile(`migrations/${file}`, 'utf8'));
  }
  const user = (await pool.query("INSERT INTO app_users (google_subject,email,display_name) VALUES ('synthetic','test@example.invalid','Synthetic') RETURNING id")).rows[0].id;
  const workshop = (await pool.query("INSERT INTO workshops (name,itbis_basis_points) VALUES ('Synthetic',1800) RETURNING id")).rows[0].id;
  await pool.query("UPDATE workshops SET subscription_plan='starter' WHERE id=$1", [workshop]);
  await pool.query(`UPDATE workshop_subscriptions SET plan_code='starter', status='ACTIVE',
    current_period_ends_at=NULL WHERE workshop_id=$1`, [workshop]);
  await pool.query("INSERT INTO workshop_memberships (workshop_id,user_id,role) VALUES ($1,$2,'owner')", [workshop, user]);
  const customer = (await pool.query("INSERT INTO customers (workshop_id,name,phone,kind) VALUES ($1,'Synthetic','8095550100','person') RETURNING id", [workshop])).rows[0].id;
  const catalog = (await pool.query(`INSERT INTO garment_catalog (workshop_id,name,category,base_price_cents,tax_treatment,measurement_garments,instructions)
    VALUES ($1,'Synthetic garment','tailoring',10000,'taxable',ARRAY['womens_trousers'::measurement_garment],'') RETURNING id`, [workshop])).rows[0].id;
  const measurements = { waist: 70, hip: 90, totalLength: 100, kneeWidth: 40, hemWidth: 30, rise: 25 };
  const version = (await pool.query(`INSERT INTO customer_measurement_versions (workshop_id,customer_id,garment,version,measurements,verified_by)
    VALUES ($1,$2,'womens_trousers',1,$3::jsonb,$4) RETURNING id`, [workshop, customer, JSON.stringify(measurements), user])).rows[0].id;
  const secret = 'synthetic-session-secret-over-32-characters';
  const sid = randomBytes(24).toString('base64url');
  await pool.query("INSERT INTO sessions (sid,sess,expire) VALUES ($1,$2,now()+interval '8 hours')",
    [sid, JSON.stringify({ userId: user, authenticatedUntil: Date.now() + 8 * 60 * 60 * 1000 })]);
  const signature = createHmac('sha256', secret).update(sid).digest('base64').replace(/=+$/, '');
  const cookie = `kotailor.sid=${encodeURIComponent(`s:${sid}.${signature}`)}`;
  const frames = (result, isExec) => isExec ? [
    { columns: [{ name: 'rowsAffected', typeOid: 20 }] }, { values: [String(result.rowCount ?? 0)] }, { complete: true },
  ] : [
    { columns: result.fields.map((field) => ({ name: field.name, typeOid: field.dataTypeID })) },
    ...result.rows.map((row) => ({ values: row.map((value) => {
      if (value === null) return null;
      if (typeof value === 'boolean') return value ? 't' : 'f';
      if (typeof value === 'object') return JSON.stringify(value);
      return String(value);
    }) })), { complete: true },
  ];
  const query = async (executor, descriptor) => executor.query({
    text: descriptor.query ?? descriptor.exec,
    values: (descriptor.parameters ?? []).map((parameter) => parameter.value), rowMode: 'array',
  });
  const hydrate = async (descriptor, extended) => {
    const indexes = { text: 0, binary: 0 };
    const parameters = [];
    for (const parameter of descriptor.parameters ?? []) {
      if (!Object.hasOwn(parameter, 'byteSize')) {
        parameters.push(parameter);
        continue;
      }
      const value = extended[parameter.type][indexes[parameter.type]++];
      parameters.push({
        ...parameter,
        value: parameter.type === 'binary' && value instanceof Blob
          ? Buffer.from(await value.arrayBuffer())
          : value,
      });
    }
    descriptor.parameters = parameters;
    return descriptor;
  };
  let transactions = 0;
  const options = convertV4MiniflareOptions({
    modules: [{ type: 'ESModule', path: 'worker/dist/index.mjs' },
      { type: 'CompiledWasm', path: 'worker/dist/query_compiler_fast_bg.wasm' }],
    compatibilityDate: '2026-12-17', compatibilityFlags: ['nodejs_compat'], cf: false,
    bindings: {
      ENVIRONMENT: 'production', FRONTEND_ORIGIN: 'https://tailor.kolectiv.com.do',
      GOOGLE_REDIRECT_URI: 'https://tailor-api.kolectiv.com.do/api/auth/google/callback',
      GOOGLE_CLIENT_ID: 'synthetic', GOOGLE_CLIENT_SECRET: 'synthetic', SESSION_SECRET: secret,
      DATABASE_URL: 'postgres://synthetic:synthetic@db.prisma.io:5432/postgres?sslmode=require',
    },
    outboundService: async (request) => {
      assert.equal(new URL(request.url).hostname, 'db.prisma.io', 'Unexpected outbound request');
      if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        transactions++;
        const pair = new WebSocketPair();
        const socket = pair[1];
        socket.accept();
        const client = await pool.connect();
        let authenticated = false;
        let urn;
        let pendingDescriptor;
        let pendingExtended = { text: [], binary: [] };
        let expectedExtended = { text: 0, binary: 0 };
        let pending = Promise.resolve();
        socket.addEventListener('message', (event) => {
          if (!authenticated) { authenticated = true; return; }
          if (!urn) { urn = event.data; return; }
          const currentUrn = urn;
          urn = undefined;
          if (currentUrn === 'urn:prisma:query:descriptor') {
            pendingDescriptor = JSON.parse(event.data);
            expectedExtended = (pendingDescriptor.parameters ?? [])
              .filter((parameter) => Object.hasOwn(parameter, 'byteSize'))
              .reduce((counts, parameter) => ({ ...counts, [parameter.type]: counts[parameter.type] + 1 }), { text: 0, binary: 0 });
            pendingExtended = { text: [], binary: [] };
            if (expectedExtended.text + expectedExtended.binary === 0) {
              enqueue(pendingDescriptor);
              pendingDescriptor = undefined;
            }
            return;
          }
          if (currentUrn === 'urn:prisma:query:param:text' || currentUrn === 'urn:prisma:query:param:binary') {
            const type = currentUrn.endsWith(':binary') ? 'binary' : 'text';
            const value = type === 'binary' ? Buffer.from(event.data) : event.data;
            pendingExtended[type].push(value);
            const received = pendingExtended.text.length + pendingExtended.binary.length;
            if (pendingDescriptor && received === expectedExtended.text + expectedExtended.binary) {
              void hydrate(pendingDescriptor, pendingExtended).then(enqueue);
              pendingDescriptor = undefined;
              pendingExtended = { text: [], binary: [] };
              expectedExtended = { text: 0, binary: 0 };
            }
          }
          function enqueue(descriptor) {
            pending = pending.then(async () => {
              try {
                const result = await query(client, descriptor);
                for (const frame of frames(result, Boolean(descriptor.exec))) {
                  const kind = frame.columns ? 'description' : frame.values ? 'datarow' : 'complete';
                  socket.send(`urn:prisma:query:result:${kind}`);
                  socket.send(JSON.stringify(frame));
                }
              } catch (error) {
                socket.send('urn:prisma:query:result:error');
                socket.send(JSON.stringify({ error: { message: 'Synthetic PostgreSQL query failed', code: error.code } }));
              }
            });
          }
        });
        socket.addEventListener('close', () => { void pending.finally(() => client.release(true)); });
        return new MiniflareResponse(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': 'prisma-postgres-1.0' } });
      }
      const form = await request.formData();
      const descriptor = JSON.parse(form.get('urn:prisma:query:descriptor'));
      const extended = {
        text: form.getAll('urn:prisma:query:param:text'),
        binary: form.getAll('urn:prisma:query:param:binary'),
      };
      await hydrate(descriptor, extended);
      const result = await query(pool, descriptor);
      return new Response(`${frames(result, Boolean(descriptor.exec)).map((frame) => JSON.stringify(frame)).join('\n')}\n`);
    },
  });
  options.telemetry = { enabled: false };
  worker = new Miniflare(options);
  const call = (path, method, data, requestOrigin = 'https://tailor.kolectiv.com.do') => worker.dispatchFetch(`http://worker.local${path}`, {
    method, headers: { Cookie: cookie, Origin: requestOrigin, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const root = `/api/workshops/${workshop}`;
  assert.equal((await call(`${root}/order-settings`, 'PUT', { itbisBasisPoints: 1600 })).status, 200);
  assert.equal((await call(`${root}/order-settings`, 'PUT', { itbisBasisPoints: 1800 })).status, 200);
  assert.deepEqual((await pool.query(`SELECT previous_integer, next_integer FROM workshop_audit_events
    WHERE workshop_id=$1 AND action='workshop.order_tax_settings_updated' ORDER BY created_at, id`, [workshop])).rows,
  [{ previous_integer: 1800, next_integer: 1600 }, { previous_integer: 1600, next_integer: 1800 }]);
  const input = { requestId: randomUUID(), customerId: customer, catalogId: catalog, catalogRevision: 1,
    quantity: 2, subtotalCents: 20000, expectedTaxBasisPoints: 1800, measurementIds: [version],
    deliveryLocal: '2031-02-01T09:30', responsibleId: user };
  const attempts = await Promise.all([call(`${root}/orders`, 'POST', input), call(`${root}/orders`, 'POST', input)]);
  assert.deepEqual(attempts.map((r) => r.status), [201, 201]);
  const created = await Promise.all(attempts.map((r) => r.json()));
  assert.deepEqual(created[0], created[1]);
  const order = created[0].id;
  const costUrl = `${root}/orders/${order}/production-costs`;
  const labor = { requestId: randomUUID(), kind: 'labor', amountCents: 1500, description: 'Synthetic labor' };
  const laborResponse = await call(costUrl, 'POST', labor);
  assert.equal(laborResponse.status, 201, await laborResponse.clone().text());
  const laborId = (await laborResponse.json()).id;
  const laborRetry = await call(costUrl, 'POST', labor);
  assert.equal(laborRetry.status, 201, await laborRetry.clone().text());
  assert.equal((await laborRetry.json()).id, laborId);
  const costSummary = await call(`${costUrl}?page=1&pageSize=10`, 'GET');
  assert.equal(costSummary.status, 200, await costSummary.clone().text());
  assert.equal((await costSummary.json()).totalCents, 1500);
  const correctedLabor = await call(`${costUrl}/${laborId}/reverse`, 'POST', {
    requestId: randomUUID(), reason: 'Synthetic correction',
  });
  assert.equal(correctedLabor.status, 201, await correctedLabor.clone().text());
  assert.equal((await (await call(costUrl, 'GET')).json()).totalCents, 0);
  const materialResponse = await call(`${root}/inventory/materials`, 'POST', {
    name: 'Synthetic cloth', baseUnitCode: 'm', purchaseUnits: [],
  });
  assert.equal(materialResponse.status, 201, await materialResponse.clone().text());
  const materialId = (await materialResponse.json()).id;
  const materialList = await call(`${root}/inventory/materials`, 'GET');
  assert.equal(materialList.status, 200, await materialList.clone().text());
  const unitId = (await materialList.json()).materials.find((item) => item.id === materialId).units[0].id;
  const adjustment = await call(`${root}/inventory/materials/${materialId}/adjustments`, 'POST', {
    requestId: randomUUID(), direction: 'in', quantity: '5', unitId, totalCostCents: 500, reason: 'Synthetic stock',
  });
  assert.equal(adjustment.status, 201, await adjustment.clone().text());
  const consumption = await call(costUrl, 'POST', {
    requestId: randomUUID(), kind: 'material', materialId, unitId, quantity: '2', description: 'Synthetic material',
  });
  assert.equal(consumption.status, 201, await consumption.clone().text());
  const consumptionId = (await consumption.json()).id;
  assert.equal((await (await call(costUrl, 'GET')).json()).totalCents, 200);
  const returned = await call(`${costUrl}/${consumptionId}/reverse`, 'POST', {
    requestId: randomUUID(), reason: 'Synthetic return', returnMaterial: true,
  });
  assert.equal(returned.status, 201, await returned.clone().text());
  assert.equal((await (await call(costUrl, 'GET')).json()).totalCents, 0);
  const otherCost = await call(costUrl, 'POST', {
    requestId: randomUUID(), kind: 'other', amountCents: 300, description: 'Synthetic supplies',
  });
  assert.equal(otherCost.status, 201, await otherCost.clone().text());
  const detail = await call(`${root}/orders/${order}`, 'GET');
  assert.equal(detail.status, 200);
  const record = await detail.json();
  assert.equal(record.quantity, 2);
  assert.equal(record.subtotalCents, 20000);
  assert.equal(record.taxCents, 3600);
  assert.equal(record.measurementSnapshots[0].id, version);
  assert.deepEqual(record.measurementSnapshots[0].measurements, measurements);
  const list = await call(`${root}/orders?invoiceEligible=true`, 'GET');
  assert.equal(list.status, 200);
  assert.equal((await list.json()).orders[0].subtotalCents, 20000);
  assert.equal((await call(`${root}/order-dashboard`, 'GET')).status, 200);
  assert.equal((await call(`${root}/production`, 'GET')).status, 200);
  assert.equal((await call(`${root}/orders/${order}/status`, 'PUT', { expectedStatus: 'received', status: 'cutting' })).status, 200);
  await pool.query("UPDATE workshop_orders SET created_at='2031-02-01T04:30:00Z' WHERE id=$1", [order]);
  const report = await call(`${root}/reports/executive?from=2031-02-01&to=2031-02-01`, 'GET');
  assert.equal(report.status, 200);
  const totals = await report.json();
  assert.equal(totals.summary.salesCents, 23600);
  assert.equal(totals.production.netSalesCents, 20000);
  assert.equal(totals.production.directCostsCents, 300);
  assert.equal(totals.production.grossMarginCents, 19700);
  assert.equal(totals.monthly[0].salesCents, 23600);
  assert.equal(totals.topCustomers[0].salesCents, 23600);
  assert.equal(totals.topProducts[0].salesCents, 23600);

  const profile = await call(`${root}/billing-profile`, 'GET');
  assert.equal(profile.status, 200);
  const profileUpdate = await call(`${root}/billing-profile`, 'PUT', {
    legalName: 'Synthetic Legal Entity', tradeName: 'Synthetic Tailoring',
    rnc: null, fiscalAddress: 'Synthetic address', phone: null, email: null,
  });
  assert.equal(profileUpdate.status, 200);
  assert.equal((await profileUpdate.json()).tradeName, 'Synthetic Tailoring');
  assert.equal((await call(`${root}/invoice-tax-settings`, 'PUT', { allowInvoicesWithoutTax: true })).status, 200);
  assert.deepEqual((await pool.query(`SELECT actor_id, previous_boolean, next_boolean FROM workshop_audit_events
    WHERE workshop_id=$1 AND action='workshop.invoice_tax_settings_updated'`, [workshop])).rows,
  [{ actor_id: user, previous_boolean: false, next_boolean: true }]);
  assert.equal((await call(`${root}/invoice-tax-settings`, 'PUT', { allowInvoicesWithoutTax: false }, 'https://attacker.invalid')).status, 403);

  const pendingOrder = (await pool.query(`INSERT INTO workshop_orders
    (workshop_id,number,customer_id,customer_name,catalog_name,catalog_instructions,tax_treatment,subtotal_cents,
     tax_basis_points,tax_cents,measurement_snapshots,delivery_local,created_by)
    VALUES ($1,2,$2,'Synthetic','Pending tax','', 'taxable',5000,NULL,NULL,'[]','2031-02-02',$3) RETURNING id`,
  [workshop, customer, user])).rows[0].id;
  const appliedTax = await call(`${root}/orders/apply-pending-itbis`, 'POST', { itbisBasisPoints: 1800 });
  assert.equal(appliedTax.status, 201);
  assert.deepEqual(await appliedTax.json(), { updatedOrders: 1, updatedDrafts: 0 });

  const invoiceInput = {
    source: 'order', orderId: order, requestId: randomUUID(), issueDate: '2031-02-01',
    dueDate: null, terms: '', notes: '',
  };
  const invoiceResponse = await call(`${root}/invoices`, 'POST', invoiceInput);
  assert.equal(invoiceResponse.status, 201);
  const invoice = await invoiceResponse.json();
  const invoiceRetry = await call(`${root}/invoices`, 'POST', invoiceInput);
  assert.equal(invoiceRetry.status, 201);
  assert.equal((await invoiceRetry.json()).id, invoice.id);
  const draft = await call(`${root}/invoices/${invoice.id}`, 'GET');
  assert.equal(draft.status, 200);
  assert.equal((await draft.json()).totalCents, 23600);
  const invoiceList = await call(`${root}/invoices?search=FA-000001&status=draft`, 'GET');
  assert.equal(invoiceList.status, 200);
  assert.equal((await invoiceList.json()).invoices[0].totalCents, 23600);
  assert.equal((await call(`${root}/invoices/${invoice.id}`, 'PUT', {
    expectedVersion: 1, dueDate: '2031-02-05', terms: 'Synthetic terms', notes: 'Synthetic note',
    lines: [{ description: 'Synthetic garment', quantityMilli: 2000, unitPriceCents: 10000,
      discountCents: 0, taxTreatment: 'taxable' }],
  }, 'https://attacker.invalid')).status, 403);
  assert.equal((await call(`${root}/invoices/${invoice.id}`, 'PUT', {
    expectedVersion: 1, dueDate: '2031-02-05', terms: 'Synthetic terms', notes: 'Synthetic note',
    lines: [{ description: 'Synthetic garment', quantityMilli: 2000, unitPriceCents: 10000,
      discountCents: 0, taxTreatment: 'taxable' }],
  })).status, 200);
  assert.equal((await call(`${root}/invoices/${invoice.id}/issue`, 'POST', { expectedVersion: 2 })).status, 201);
  assert.deepEqual((await (await call(`${root}/payments/order-receivables`, 'GET')).json()).orders
    .map(({ id }) => id).sort(), [order, pendingOrder].sort());
  const orderLedger = await call(`${root}/orders/${order}/payments?includeCustomerBalance=true`, 'GET');
  assert.equal(orderLedger.status, 200);
  assert.equal((await orderLedger.json()).totalCents, 23600);
  const orderPaymentInput = { kind: 'payment', method: 'cash', amountCents: 5000, requestId: randomUUID() };
  const paymentResponse = await call(`${root}/orders/${order}/payments`, 'POST', orderPaymentInput);
  assert.equal(paymentResponse.status, 201);
  const payment = await paymentResponse.json();
  const paymentRetry = await call(`${root}/orders/${order}/payments`, 'POST', orderPaymentInput);
  assert.equal(paymentRetry.status, 201);
  assert.equal((await paymentRetry.json()).id, payment.id);
  const ledger = await call(`${root}/invoices/${invoice.id}/payments?includeCustomerBalance=true`, 'GET');
  assert.equal(ledger.status, 200);
  assert.equal((await ledger.json()).paidCents, 5000);
  const secondPayment = await call(`${root}/invoices/${invoice.id}/payments`, 'POST', {
    kind: 'payment', method: 'transfer', amountCents: 1000, requestId: randomUUID(),
  });
  assert.equal(secondPayment.status, 201, await secondPayment.clone().text());
  const invoiceTicket = await call(`${root}/invoices/${invoice.id}/ticket`, 'GET');
  assert.equal(invoiceTicket.status, 200);
  assert.match(invoiceTicket.headers.get('content-security-policy'), /script-src 'sha256-/);
  assert.match(await invoiceTicket.text(), /Código QR/);
  const paymentTicket = await call(`${root}/payments/${payment.id}/ticket`, 'GET');
  assert.equal(paymentTicket.status, 200);
  assert.match(await paymentTicket.text(), /Recibo de pago/);
  const dashboard = await call(`${root}/payments/dashboard`, 'GET');
  assert.equal(dashboard.status, 200);
  assert.equal((await dashboard.json()).collectedMonthCents, 6000);

  const concurrentPayments = await Promise.all([
    call(`${root}/invoices/${invoice.id}/payments`, 'POST', {
      kind: 'payment', method: 'cash', amountCents: 10000, requestId: randomUUID(),
    }),
    call(`${root}/invoices/${invoice.id}/payments`, 'POST', {
      kind: 'payment', method: 'cash', amountCents: 10000, requestId: randomUUID(),
    }),
  ]);
  assert.deepEqual(concurrentPayments.map(({ status }) => status).sort(), [201, 409]);
  const winningPaymentResponse = concurrentPayments.find(({ status }) => status === 201);
  assert(winningPaymentResponse);
  const winningPayment = await winningPaymentResponse.json();
  assert.equal((await (await call(`${root}/orders/${order}/payments`, 'GET')).json()).paidCents, 16000);

  const pdfResponse = await call(`${root}/invoices/${invoice.id}/pdf`, 'GET');
  assert.equal(pdfResponse.status, 200);
  assert.equal(pdfResponse.headers.get('content-type'), 'application/pdf');
  assert.equal(Buffer.from(await pdfResponse.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  for (const original of [
    { id: payment.id, amountCents: 5000 },
    { id: (await secondPayment.json()).id, amountCents: 1000 },
    { id: winningPayment.id, amountCents: 10000 },
  ]) {
    const refund = await call(`${root}/invoices/${invoice.id}/payments`, 'POST', {
      kind: 'refund', method: 'cash', amountCents: original.amountCents,
      originalPaymentId: original.id, reason: 'Synthetic refund', requestId: randomUUID(),
    });
    assert.equal(refund.status, 201, await refund.clone().text());
  }
  assert.equal((await call(`${root}/invoices/${invoice.id}/void`, 'POST', {
    expectedVersion: 3, reason: 'Synthetic correction',
  })).status, 201);

  const manualInvoice = await call(`${root}/invoices`, 'POST', {
    source: 'manual', requestId: randomUUID(), customerId: customer, hasTax: true,
    issueDate: '2031-02-02', dueDate: null, terms: '', notes: '',
    lines: [{ description: 'Manual service', quantityMilli: 1000, unitPriceCents: 5000, discountCents: 0 }],
  });
  assert.equal(manualInvoice.status, 201);
  const manual = await manualInvoice.json();
  assert.equal((await call(`${root}/invoices/${manual.id}/issue`, 'POST', { expectedVersion: 1 })).status, 201);
  const manualReceivables = await call(`${root}/payments/manual-receivables`, 'GET');
  assert.equal(manualReceivables.status, 200);
  assert((await manualReceivables.json()).invoices.some(({ id }) => id === manual.id));
  assert.equal((await call(`${root}/invoices/${manual.id}/payments`, 'POST', {
    kind: 'payment', method: 'cash', amountCents: 5900, requestId: randomUUID(),
  })).status, 201);
  assert(!(await (await call(`${root}/payments/manual-receivables`, 'GET')).json()).invoices
    .some(({ id }) => id === manual.id));

  await pool.query(`INSERT INTO workshop_monthly_order_usage (workshop_id,period_start,order_id,request_id)
    SELECT $1,date_trunc('month', (clock_timestamp() AT TIME ZONE 'America/Santo_Domingo')::date)::date,
      gen_random_uuid(),gen_random_uuid()
    FROM generate_series(1, 49 - (SELECT count(*)::int FROM workshop_monthly_order_usage WHERE workshop_id=$1))`,
  [workshop]);
  await pool.query(`UPDATE workshop_order_sequences SET last_number=(
    SELECT max(number) FROM workshop_orders WHERE workshop_id=$1
  ) WHERE workshop_id=$1`, [workshop]);
  const before = (await pool.query('SELECT count(*)::int AS count FROM workshop_orders WHERE workshop_id=$1', [workshop])).rows[0].count;
  const sequence = (await pool.query('SELECT last_number FROM workshop_order_sequences WHERE workshop_id=$1', [workshop])).rows[0].last_number;
  const lastSlot = await Promise.all([
    call(`${root}/orders`, 'POST', { ...input, requestId: randomUUID() }),
    call(`${root}/orders`, 'POST', { ...input, requestId: randomUUID() }),
  ]);
  assert.deepEqual(lastSlot.map(({ status }) => status).sort(), [201, 409]);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM workshop_orders WHERE workshop_id=$1', [workshop])).rows[0].count, before + 1);
  assert.equal((await pool.query('SELECT last_number FROM workshop_order_sequences WHERE workshop_id=$1', [workshop])).rows[0].last_number, sequence + 1);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM workshop_monthly_order_usage WHERE workshop_id=$1', [workshop])).rows[0].count, 50);

  if (process.env.KOTAILOR_SYNTHETIC_LOAD === 'true') {
    const latencies = [];
    const start = performance.now();
    await Promise.all(Array.from({ length: 10 }, async () => {
      for (let i = 0; i < 10; i++) {
        const requestStart = performance.now();
        const response = await call(`${root}/orders`, 'GET');
        assert.equal(response.status, 200);
        await response.arrayBuffer();
        latencies.push(performance.now() - requestStart);
      }
    }));
    latencies.sort((a, b) => a - b);
    const total = performance.now() - start;
    console.log(`Synthetic Workerd read load: 100/100, concurrency 10, p50 ${latencies[49].toFixed(1)} ms, p95 ${latencies[94].toFixed(1)} ms, p99 ${latencies[98].toFixed(1)} ms, total ${total.toFixed(1)} ms, ${(100000 / total).toFixed(1)} requests/s.`);
  }

  assert(transactions >= 3);
  console.log('Workerd orders, reports, invoices, payments and documents passed with isolated PostgreSQL.');
} finally {
  if (worker) await worker.dispose();
  if (pool) await pool.end();
  if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
}

import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { Database } from '../database/database.js';
import { parsePage } from '../database/pagination.js';
import { decimalProduct, decimalToScaledInteger } from './inventory-math.js';

const uuid = z.string().uuid();
const money = z.number().int().min(0).max(99_999_999_999);
const quantity = z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,9})?$/)
  .refine((value) => decimalToScaledInteger(value, 9) > 0n);
const createSchema = z.discriminatedUnion('kind', [
  z.strictObject({ requestId: uuid, kind: z.literal('material'), description: z.string().trim().min(1).max(300),
    materialId: uuid, unitId: uuid, quantity }),
  z.strictObject({ requestId: uuid, kind: z.literal('labor'), description: z.string().trim().min(1).max(300),
    amountCents: money.min(1), employeeId: uuid.optional().nullable() }),
  z.strictObject({ requestId: uuid, kind: z.literal('external'), description: z.string().trim().min(1).max(300),
    amountCents: money.min(1), taxCents: money, taxIncluded: z.boolean() }),
  z.strictObject({ requestId: uuid, kind: z.literal('other'), description: z.string().trim().min(1).max(300),
    amountCents: money.min(1) }),
]);
const reverseSchema = z.strictObject({
  requestId: uuid,
  reason: z.string().trim().min(1).max(300),
  returnMaterial: z.boolean().optional(),
});

type Cost = {
  id: string; kind: 'material' | 'labor' | 'external' | 'other'; amount_cents: string;
  tax_cents: string | null; tax_included: boolean | null; employee_id: string | null;
  employee_name: string | null; material_id: string | null; inventory_movement_id: string | null;
  reverses_id: string | null; already_reversed: boolean;
};

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

@Injectable()
export class ProductionCostsService {
  constructor(@Inject(Database) private readonly database: Database) {}

  async list(workshopId: string, userId: string, orderId: string, page?: unknown, pageSize?: unknown) {
    const pagination = parsePage(page, pageSize, 25);
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const access = await client.query(
      `SELECT 1 FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2 AND role IN ('owner','manager')`,
      [workshopId, userId],
      );
      if (!access.rowCount) throw new ForbiddenException('Owner or manager access required');
      const order = await client.query<{ subtotal_cents: string }>(
      'SELECT subtotal_cents FROM workshop_orders WHERE workshop_id=$1 AND id=$2', [workshopId, orderId],
      );
      if (!order.rowCount) throw new NotFoundException('Order not found');
      const result = await client.query(
      `SELECT c.id, c.kind, c.description, c.amount_cents::float8 AS "amountCents", c.tax_cents::float8 AS "taxCents",
              c.tax_included AS "taxIncluded", c.employee_name AS "employeeName", c.reverses_id AS "reversesId",
              c.material_returned AS "materialReturned", c.created_at AS "createdAt", u.display_name AS "createdBy",
              m.material_name AS "materialName", m.quantity_base::text AS "quantityBase",
              m.unit_code AS "unitCode", m.unit_label AS "unitLabel", m.factor_to_base::text AS "factorToBase",
              EXISTS (SELECT 1 FROM order_production_costs r WHERE r.workshop_id=c.workshop_id
                AND r.order_id=c.order_id AND r.reverses_id=c.id) AS reversed
       FROM order_production_costs c JOIN app_users u ON u.id=c.created_by
       LEFT JOIN inventory_movements m ON m.id=c.inventory_movement_id
       WHERE c.workshop_id=$1 AND c.order_id=$2 ORDER BY c.created_at DESC, c.id DESC
       LIMIT $3::int OFFSET $4::bigint`,
      [workshopId, orderId, pagination.pageSize + 1,
        ((BigInt(pagination.page) - 1n) * BigInt(pagination.pageSize)).toString()],
      );
      const total = await client.query<{ total: string }>(
      'SELECT COALESCE(sum(amount_cents),0)::text AS total FROM order_production_costs WHERE workshop_id=$1 AND order_id=$2',
      [workshopId, orderId],
      );
      const totalCents = Number(total.rows[0].total);
      const salesCents = Number(order.rows[0].subtotal_cents);
      const grossMarginCents = salesCents - totalCents;
      if (!Number.isSafeInteger(salesCents) || !Number.isSafeInteger(totalCents) || !Number.isSafeInteger(grossMarginCents)) {
        throw new Error('Production cost total exceeds the supported range');
      }
      await client.query('COMMIT');
      return { costs: result.rows.slice(0, pagination.pageSize), totalCents, salesCents, grossMarginCents,
        grossMarginPercent: salesCents === 0 ? null : Number((100 * grossMarginCents / salesCents).toFixed(2)),
        pagination, hasMore: result.rows.length > pagination.pageSize };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async create(workshopId: string, userId: string, orderId: string, body: unknown) {
    const parsed = createSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid production cost');
    const input = parsed.data;
    const requestHash = hash({ orderId, input });
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await this.authorize(client, workshopId, userId, orderId);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`production-cost:${workshopId}:${userId}:${input.requestId}`]);
      const previous = await client.query<{ id: string; request_hash: string }>(
        'SELECT id,request_hash FROM order_production_costs WHERE workshop_id=$1 AND created_by=$2 AND request_id=$3',
        [workshopId, userId, input.requestId],
      );
      if (previous.rowCount) {
        if (previous.rows[0].request_hash !== requestHash) throw new ConflictException('Production cost request changed');
        await client.query('COMMIT');
        return { id: previous.rows[0].id };
      }
      let amount = input.kind === 'material' ? 0 : input.amountCents;
      let movementId: string | null = null;
      let employeeName: string | null = null;
      if (input.kind === 'labor' && input.employeeId) {
        const employee = await client.query<{ name: string }>(
          `SELECT u.display_name AS name FROM workshop_employees e JOIN app_users u ON u.id=e.user_id
           JOIN workshop_memberships m ON m.workshop_id=e.workshop_id AND m.user_id=e.user_id AND m.role='staff'
           WHERE e.workshop_id=$1 AND e.user_id=$2 FOR SHARE OF e,m,u`,
          [workshopId, input.employeeId],
        );
        if (!employee.rowCount) throw new BadRequestException('Active employee not found');
        employeeName = employee.rows[0].name;
      }
      if (input.kind === 'external' && input.taxIncluded) amount += input.taxCents;
      if (amount > 99_999_999_999) throw new BadRequestException('Production cost exceeds the supported range');
      if (input.kind === 'material') {
        const material = await client.query<{ name: string; unit_code: string; label: string; factor: string; average: string }>(
          `SELECT m.name, u.unit_code, u.label, u.factor_to_base::text AS factor,
                  m.average_cost_cents_per_base_unit::text AS average
           FROM inventory_materials m JOIN inventory_material_units u ON u.workshop_id=m.workshop_id AND u.material_id=m.id
           WHERE m.workshop_id=$1 AND m.id=$2 AND u.id=$3 FOR UPDATE OF m`,
          [workshopId, input.materialId, input.unitId],
        );
        if (!material.rowCount) throw new NotFoundException('Inventory material or unit not found');
        const unit = material.rows[0];
        const baseQuantity = decimalProduct(input.quantity, unit.factor);
        const stock = await client.query<{ balance: string; cost: string }>(
          `UPDATE inventory_materials SET balance=balance-$3::numeric
           WHERE workshop_id=$1 AND id=$2 AND balance >= $3::numeric
           RETURNING balance::text, round($3::numeric*average_cost_cents_per_base_unit)::bigint::text AS cost`,
          [workshopId, input.materialId, baseQuantity],
        );
        if (!stock.rowCount) throw new ConflictException('Insufficient inventory');
        amount = Number(stock.rows[0].cost);
        if (!Number.isSafeInteger(amount) || amount > 99_999_999_999) {
          throw new BadRequestException('Production cost exceeds the supported range');
        }
        const movement = await client.query<{ id: string }>(
          `INSERT INTO inventory_movements
           (workshop_id,material_id,material_name,kind,quantity_base,unit_code,unit_label,factor_to_base,
            balance_after,unit_cost_cents_per_base_unit,total_cost_cents,reason,request_id,request_hash,created_by)
           VALUES ($1,$2,$3,'adjustment_out',$4::numeric,$5,$6,$7::numeric,$8::numeric,$9::numeric,$10,$11,$12,$13,$14)
           ON CONFLICT (workshop_id,created_by,request_id) DO NOTHING
           RETURNING id`,
          [workshopId, input.materialId, unit.name, baseQuantity, unit.unit_code, unit.label, unit.factor,
            stock.rows[0].balance, unit.average, amount, input.description, input.requestId, requestHash, userId],
        );
        if (!movement.rowCount) throw new ConflictException('Inventory request ID already used');
        movementId = movement.rows[0].id;
      }
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO order_production_costs
         (workshop_id,order_id,kind,description,amount_cents,tax_cents,tax_included,employee_id,employee_name,
          material_id,inventory_movement_id,created_by,request_id,request_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [workshopId, orderId, input.kind, input.description, amount,
          input.kind === 'external' ? input.taxCents : null, input.kind === 'external' ? input.taxIncluded : null,
          input.kind === 'labor' ? input.employeeId ?? null : null, employeeName,
          input.kind === 'material' ? input.materialId : null, movementId, userId, input.requestId, requestHash],
      );
      await client.query('COMMIT');
      return inserted.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async reverse(workshopId: string, userId: string, orderId: string, costId: string, body: unknown) {
    const parsed = reverseSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid production cost correction');
    const input = parsed.data;
    const requestHash = hash({ orderId, costId, input });
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await this.authorize(client, workshopId, userId, orderId);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`production-cost:${workshopId}:${userId}:${input.requestId}`]);
      const previous = await client.query<{ id: string; request_hash: string }>(
        'SELECT id,request_hash FROM order_production_costs WHERE workshop_id=$1 AND created_by=$2 AND request_id=$3',
        [workshopId, userId, input.requestId],
      );
      if (previous.rowCount) {
        if (previous.rows[0].request_hash !== requestHash) throw new ConflictException('Production cost request changed');
        await client.query('COMMIT');
        return { id: previous.rows[0].id };
      }
      const original = await client.query<Cost>(
        `SELECT c.*, EXISTS (SELECT 1 FROM order_production_costs r
            WHERE r.workshop_id=c.workshop_id AND r.order_id=c.order_id AND r.reverses_id=c.id) AS already_reversed
         FROM order_production_costs c WHERE c.workshop_id=$1 AND c.order_id=$2 AND c.id=$3 FOR UPDATE OF c`,
        [workshopId, orderId, costId],
      );
      if (!original.rowCount) throw new NotFoundException('Production cost not found');
      const cost = original.rows[0];
      if (cost.reverses_id || cost.already_reversed) throw new ConflictException('Production cost already corrected');
      if ((cost.kind === 'material') !== (input.returnMaterial !== undefined)) {
        throw new BadRequestException('Material return decision required only for material costs');
      }
      let movementId: string | null = null;
      if (cost.kind === 'material' && input.returnMaterial) {
        const material = await client.query<{ id: string }>(
          'SELECT id FROM inventory_materials WHERE workshop_id=$1 AND id=$2 FOR UPDATE',
          [workshopId, cost.material_id],
        );
        if (!material.rowCount) throw new NotFoundException('Inventory material not found');
        const movement = await client.query<{
          material_name: string; quantity_base: string; unit_code: string; unit_label: string;
          factor_to_base: string; unit_cost_cents_per_base_unit: string; total_cost_cents: string;
        }>(
          `SELECT material_name,quantity_base::text,unit_code,unit_label,factor_to_base::text,
                  unit_cost_cents_per_base_unit::text,total_cost_cents::text
           FROM inventory_movements WHERE workshop_id=$1 AND material_id=$2 AND id=$3`,
          [workshopId, cost.material_id, cost.inventory_movement_id],
        );
        if (!movement.rowCount) throw new Error('Production inventory movement is missing');
        const source = movement.rows[0];
        const stock = await client.query<{ balance: string }>(
          `UPDATE inventory_materials SET balance=balance+$3::numeric,
             average_cost_cents_per_base_unit=round((balance*average_cost_cents_per_base_unit+$4::numeric)
               /(balance+$3::numeric),18)
           WHERE workshop_id=$1 AND id=$2 RETURNING balance::text`,
          [workshopId, cost.material_id, source.quantity_base, source.total_cost_cents],
        );
        const created = await client.query<{ id: string }>(
          `INSERT INTO inventory_movements
           (workshop_id,material_id,material_name,kind,quantity_base,unit_code,unit_label,factor_to_base,
            balance_after,unit_cost_cents_per_base_unit,total_cost_cents,corrects_movement_id,reason,request_id,request_hash,created_by)
           VALUES ($1,$2,$3,'adjustment_in',$4::numeric,$5,$6,$7::numeric,$8::numeric,$9::numeric,$10,$11,$12,$13,$14,$15)
           ON CONFLICT (workshop_id,created_by,request_id) DO NOTHING
           RETURNING id`,
          [workshopId, cost.material_id, source.material_name, source.quantity_base, source.unit_code, source.unit_label,
            source.factor_to_base, stock.rows[0].balance, source.unit_cost_cents_per_base_unit, source.total_cost_cents,
            cost.inventory_movement_id, input.reason, input.requestId, requestHash, userId],
        );
        if (!created.rowCount) throw new ConflictException('Inventory request ID already used');
        movementId = created.rows[0].id;
      }
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO order_production_costs
         (workshop_id,order_id,kind,description,amount_cents,tax_cents,tax_included,employee_id,employee_name,
          material_id,inventory_movement_id,reverses_id,material_returned,created_by,request_id,request_hash)
         VALUES ($1,$2,$3,$4,-$5::bigint,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [workshopId, orderId, cost.kind, input.reason, cost.amount_cents, cost.tax_cents, cost.tax_included,
          cost.employee_id, cost.employee_name, cost.material_id, movementId, cost.id,
          cost.kind === 'material' ? input.returnMaterial : null, userId, input.requestId, requestHash],
      );
      await client.query('COMMIT');
      return inserted.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async authorize(client: import('pg').PoolClient, workshopId: string, userId: string, orderId: string) {
    const access = await client.query(
      `SELECT 1 FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2 AND role IN ('owner','manager') FOR SHARE`,
      [workshopId, userId],
    );
    if (!access.rowCount) throw new ForbiddenException('Owner or manager access required');
    const order = await client.query('SELECT id FROM workshop_orders WHERE workshop_id=$1 AND id=$2 FOR UPDATE', [workshopId, orderId]);
    if (!order.rowCount) throw new NotFoundException('Order not found');
  }
}

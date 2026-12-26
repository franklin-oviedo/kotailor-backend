import { createHash } from 'node:crypto';
import {
  BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { Database } from '../database/database.js';
import {
  expenseCategorySchema, inventoryAdjustmentSchema, inventoryMaterialSchema, inventoryReceiptSchema,
  operatingExpenseSchema, supplierPaymentSchema, type InventoryUnitCode,
} from './inventory.schema.js';
import {
  allocateLargestRemainder, decimalProduct, decimalToScaledInteger, multiplyDecimalByIntegerRounded,
} from './inventory-math.js';

const maxMoneyCents = 99_999_999_999n;
const canonicalUnitScale = 1_000_000_000n;
const unitFamilies: Record<Exclude<InventoryUnitCode, 'package'>, string> = {
  m: 'length', cm: 'length', mm: 'length', yd: 'length',
  g: 'mass', kg: 'mass', lb: 'mass',
  ml: 'volume', l: 'volume',
  unit: 'count', dozen: 'count', hundred: 'count',
};
const canonicalUnits: Record<Exclude<InventoryUnitCode, 'package'>, bigint> = {
  m: canonicalUnitScale, cm: canonicalUnitScale / 100n, mm: canonicalUnitScale / 1000n, yd: 914_400_000n,
  g: canonicalUnitScale, kg: canonicalUnitScale * 1000n, lb: 453_592_370_000n,
  ml: canonicalUnitScale, l: canonicalUnitScale * 1000n,
  unit: canonicalUnitScale, dozen: canonicalUnitScale * 12n, hundred: canonicalUnitScale * 100n,
};
interface InventoryCorrectionTarget {
  kind: 'receipt' | 'adjustment_in' | 'adjustment_out';
  quantity_base: string;
  total_cost_cents: number;
  unit_cost_cents_per_base_unit: string;
  already_corrected: boolean;
}

function stableHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function checkDate(value: string): void {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException('Invalid date');
  }
}

function cents(value: bigint): number {
  if (value < 0n || value > maxMoneyCents) throw new BadRequestException('Amount is outside the supported range');
  return Number(value);
}

function conversionFactor(unitCode: InventoryUnitCode, baseUnitCode: InventoryUnitCode, custom?: string): string {
  if (unitCode === 'package') {
    if (!custom) throw new BadRequestException('Custom package conversion is required');
    return custom;
  }
  if (unitFamilies[unitCode] !== unitFamilies[baseUnitCode as Exclude<InventoryUnitCode, 'package'>]) {
    throw new BadRequestException('Unit family mismatch');
  }
  const numerator = canonicalUnits[unitCode];
  const denominator = canonicalUnits[baseUnitCode as Exclude<InventoryUnitCode, 'package'>];
  const scaled = (numerator * canonicalUnitScale + denominator / 2n) / denominator;
  const whole = scaled / canonicalUnitScale;
  const fraction = (scaled % canonicalUnitScale).toString().padStart(9, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function uniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

function conflictOnUnique(error: unknown): never {
  if (uniqueViolation(error)) throw new ConflictException('A record with the same name or request already exists');
  throw error;
}

@Injectable()
export class InventoryService {
  constructor(@Inject(Database) private readonly database: Database) {}

  async listCategories(workshopId: string, userId: string) {
    await this.requireManager(workshopId, userId);
    const result = await this.database.pool.query(
      `SELECT id, name, active, created_at AS "createdAt"
       FROM expense_categories WHERE workshop_id = $1 AND active
       ORDER BY lower(name), id`,
      [workshopId],
    );
    return { categories: result.rows };
  }

  async createCategory(workshopId: string, userId: string, body: unknown) {
    const parsed = expenseCategorySchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid expense category');
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await this.requireManagerTx(client, workshopId, userId);
      const result = await client.query(
        `INSERT INTO expense_categories (workshop_id, name, created_by)
         VALUES ($1, $2, $3) RETURNING id, name, active`,
        [workshopId, parsed.data.name, userId],
      );
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      conflictOnUnique(error);
    } finally {
      client.release();
    }
  }

  async listExpenses(workshopId: string, userId: string) {
    await this.requireManager(workshopId, userId);
    const result = await this.database.pool.query(
      `SELECT e.id, e.category_id AS "categoryId", e.category_name AS "categoryName",
              e.occurred_on::text AS "occurredOn", e.amount_cents AS "amountCents", e.description,
              e.supplier_name AS "supplierName", e.reference, e.created_at AS "createdAt",
              u.display_name AS "createdBy"
       FROM operating_expenses e JOIN app_users u ON u.id = e.created_by
       WHERE e.workshop_id = $1 ORDER BY e.occurred_on DESC, e.created_at DESC, e.id DESC LIMIT 500`,
      [workshopId],
    );
    return { expenses: result.rows };
  }

  async createExpense(workshopId: string, userId: string, body: unknown) {
    const parsed = operatingExpenseSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid operating expense');
    checkDate(parsed.data.occurredOn);
    const input = parsed.data;
    const hash = stableHash(input);
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await this.requireManagerTx(client, workshopId, userId);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`expense:${workshopId}:${userId}:${input.requestId}`]);
      const previous = await client.query<{ id: string; request_hash: string }>(
        `SELECT id, request_hash FROM operating_expenses
         WHERE workshop_id = $1 AND created_by = $2 AND request_id = $3`,
        [workshopId, userId, input.requestId],
      );
      if (previous.rowCount) {
        if (previous.rows[0].request_hash !== hash) throw new ConflictException('Expense request changed');
        await client.query('COMMIT');
        return { id: previous.rows[0].id };
      }
      const category = await client.query<{ name: string }>(
        `SELECT name FROM expense_categories
         WHERE workshop_id = $1 AND id = $2 AND active FOR SHARE`,
        [workshopId, input.categoryId],
      );
      if (!category.rowCount) throw new BadRequestException('Invalid expense category');
      const result = await client.query<{ id: string }>(
        `INSERT INTO operating_expenses
          (workshop_id, category_id, category_name, occurred_on, amount_cents, description,
           supplier_name, reference, created_by, request_id, request_hash)
         VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [workshopId, input.categoryId, category.rows[0].name, input.occurredOn,
          input.amountCents, input.description, input.supplierName || null, input.reference || null,
          userId, input.requestId, hash],
      );
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      conflictOnUnique(error);
    } finally {
      client.release();
    }
  }

  async listMaterials(workshopId: string, userId: string) {
    await this.requireManager(workshopId, userId);
    const result = await this.database.pool.query(
      `SELECT m.id, m.name, m.unit_family AS "unitFamily", m.base_unit_code AS "baseUnitCode",
              m.balance::text AS balance, m.average_cost_cents_per_base_unit::text AS "averageCostCentsPerBaseUnit",
              COALESCE(json_agg(json_build_object(
                'id', u.id, 'unitCode', u.unit_code, 'label', u.label, 'factorToBase', u.factor_to_base::text
              ) ORDER BY u.label) FILTER (WHERE u.id IS NOT NULL), '[]'::json) AS units
       FROM inventory_materials m LEFT JOIN inventory_material_units u
         ON u.workshop_id = m.workshop_id AND u.material_id = m.id
       WHERE m.workshop_id = $1
       GROUP BY m.id ORDER BY lower(m.name), m.id`,
      [workshopId],
    );
    return { materials: result.rows };
  }

  async createMaterial(workshopId: string, userId: string, body: unknown) {
    const parsed = inventoryMaterialSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid inventory material');
    const input = parsed.data;
    const baseFamily = unitFamilies[input.baseUnitCode as Exclude<InventoryUnitCode, 'package'>];
    const units = [
      { unitCode: input.baseUnitCode, label: input.baseUnitCode, factorToBase: '1' },
      ...input.purchaseUnits.map((unit, index) => ({
        unitCode: unit.unitCode === 'package' ? `package:${index + 1}` : unit.unitCode,
        label: unit.label,
        factorToBase: conversionFactor(unit.unitCode, input.baseUnitCode, unit.factorToBase),
      })),
    ];
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await this.requireManagerTx(client, workshopId, userId);
      const material = await client.query<{ id: string }>(
        `INSERT INTO inventory_materials (workshop_id, name, unit_family, base_unit_code, created_by)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [workshopId, input.name, baseFamily, input.baseUnitCode, userId],
      );
      for (const unit of units) {
        await client.query(
          `INSERT INTO inventory_material_units
            (workshop_id, material_id, unit_code, label, unit_family, factor_to_base)
           VALUES ($1,$2,$3,$4,$5,$6::numeric)`,
          [workshopId, material.rows[0].id, unit.unitCode, unit.label, baseFamily, unit.factorToBase],
        );
      }
      await client.query('COMMIT');
      return { id: material.rows[0].id };
    } catch (error) {
      await client.query('ROLLBACK');
      conflictOnUnique(error);
    } finally {
      client.release();
    }
  }

  async listReceipts(workshopId: string, userId: string) {
    await this.requireManager(workshopId, userId);
    const result = await this.database.pool.query(
      `SELECT r.id, r.received_on::text AS "receivedOn", r.supplier_name AS "supplierName",
              r.document_reference AS "documentReference", r.subtotal_cents AS "subtotalCents",
              r.tax_cents AS "taxCents", r.additional_charges_cents AS "additionalChargesCents",
              r.total_cents AS "totalCents",
              COALESCE(sum(p.amount_cents), 0)::bigint AS "paidCents",
              (r.total_cents - COALESCE(sum(p.amount_cents), 0))::bigint AS "balanceCents",
              r.created_at AS "createdAt", u.display_name AS "createdBy"
       FROM inventory_receipts r JOIN app_users u ON u.id = r.created_by
       LEFT JOIN inventory_supplier_payments p ON p.workshop_id = r.workshop_id AND p.receipt_id = r.id
       WHERE r.workshop_id = $1
       GROUP BY r.id, u.display_name ORDER BY r.received_on DESC, r.created_at DESC, r.id DESC LIMIT 500`,
      [workshopId],
    );
    return { receipts: result.rows };
  }

  async receiptDetail(workshopId: string, userId: string, receiptId: string) {
    await this.requireManager(workshopId, userId);
    const receipt = await this.database.pool.query(
      `SELECT r.id, r.received_on::text AS "receivedOn", r.supplier_name AS "supplierName",
              r.document_reference AS "documentReference", r.subtotal_cents AS "subtotalCents",
              r.tax_cents AS "taxCents", r.additional_charges_cents AS "additionalChargesCents",
              r.total_cents AS "totalCents", r.created_at AS "createdAt",
              COALESCE((SELECT sum(p.amount_cents) FROM inventory_supplier_payments p
                WHERE p.workshop_id = r.workshop_id AND p.receipt_id = r.id), 0)::bigint AS "paidCents",
              (r.total_cents - COALESCE((SELECT sum(p.amount_cents) FROM inventory_supplier_payments p
                WHERE p.workshop_id = r.workshop_id AND p.receipt_id = r.id), 0))::bigint AS "balanceCents",
              COALESCE((SELECT json_agg(json_build_object(
                'id', l.id, 'materialId', l.material_id, 'materialName', l.material_name,
                'quantity', l.quantity::text, 'unitCode', l.unit_code, 'unitLabel', l.unit_label,
                'factorToBase', l.factor_to_base::text, 'baseQuantity', l.base_quantity::text,
                'unitPriceCents', l.unit_price_cents, 'discountCents', l.discount_cents,
                'subtotalCents', l.subtotal_cents, 'taxCents', l.tax_cents,
                'taxIncludedInInventoryCost', l.tax_included_in_inventory_cost,
                'additionalChargeCents', l.additional_charge_cents,
                'inventoryCostCents', l.inventory_cost_cents
              ) ORDER BY l.position) FROM inventory_receipt_lines l
                WHERE l.workshop_id = r.workshop_id AND l.receipt_id = r.id), '[]'::json) AS lines,
              COALESCE((SELECT json_agg(json_build_object(
                'id', c.id, 'description', c.description, 'amountCents', c.amount_cents
              ) ORDER BY c.id) FROM inventory_receipt_charges c
                WHERE c.workshop_id = r.workshop_id AND c.receipt_id = r.id), '[]'::json) AS charges,
              COALESCE((SELECT json_agg(json_build_object(
                'chargeId', a.charge_id, 'chargeDescription', c.description,
                'receiptLineId', a.receipt_line_id, 'materialName', l.material_name,
                'amountCents', a.amount_cents
              ) ORDER BY c.id, l.position)
              FROM inventory_charge_allocations a
              JOIN inventory_receipt_charges c
                ON c.workshop_id = a.workshop_id AND c.receipt_id = a.receipt_id AND c.id = a.charge_id
              JOIN inventory_receipt_lines l
                ON l.workshop_id = a.workshop_id AND l.receipt_id = a.receipt_id AND l.id = a.receipt_line_id
              WHERE a.workshop_id = r.workshop_id AND a.receipt_id = r.id), '[]'::json) AS "chargeAllocations",
              COALESCE((SELECT json_agg(json_build_object(
                'id', p.id, 'amountCents', p.amount_cents, 'method', p.method,
                'reference', p.reference, 'createdAt', p.created_at, 'createdBy', u.display_name
              ) ORDER BY p.created_at, p.id)
              FROM inventory_supplier_payments p JOIN app_users u ON u.id = p.created_by
              WHERE p.workshop_id = r.workshop_id AND p.receipt_id = r.id), '[]'::json) AS payments
       FROM inventory_receipts r WHERE r.workshop_id = $1 AND r.id = $2`,
      [workshopId, receiptId],
    );
    if (!receipt.rowCount) throw new NotFoundException('Inventory receipt not found');
    return receipt.rows[0];
  }

  async confirmReceipt(workshopId: string, userId: string, body: unknown) {
    const parsed = inventoryReceiptSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid inventory receipt');
    const input = parsed.data;
    checkDate(input.receivedOn);
    const hash = stableHash(input);
    const calculatedLines = input.lines.map((line) => {
      const gross = multiplyDecimalByIntegerRounded(line.quantity, BigInt(line.unitPriceCents));
      const discount = BigInt(line.discountCents);
      if (discount > gross) throw new BadRequestException('Discount exceeds line subtotal');
      return { ...line, subtotal: gross - discount };
    });
    const subtotal = calculatedLines.reduce((sum, line) => sum + line.subtotal, 0n);
    const tax = calculatedLines.reduce((sum, line) => sum + BigInt(line.taxCents ?? 0), 0n);
    const chargeAllocations = new Map<string, bigint>();
    const chargeAllocationsByCharge = input.charges.map((charge) => allocateLargestRemainder(
      BigInt(charge.amountCents),
      calculatedLines.map((line) => ({ id: line.lineId, weightCents: line.subtotal })),
    ));
    for (const allocation of chargeAllocationsByCharge) {
      for (const [lineId, amount] of allocation) {
        chargeAllocations.set(lineId, (chargeAllocations.get(lineId) ?? 0n) + amount);
      }
    }
    const totalCharges = input.charges.reduce((sum, charge) => sum + BigInt(charge.amountCents), 0n);
    const total = subtotal + tax + totalCharges;
    const safeSubtotal = cents(subtotal);
    const safeTax = cents(tax);
    const safeCharges = cents(totalCharges);
    const safeTotal = cents(total);

    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await this.requireManagerTx(client, workshopId, userId);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`inventory-receipt:${workshopId}:${userId}:${input.requestId}`]);
      const previous = await client.query<{ id: string; request_hash: string }>(
        `SELECT id, request_hash FROM inventory_receipts
         WHERE workshop_id = $1 AND created_by = $2 AND request_id = $3`,
        [workshopId, userId, input.requestId],
      );
      if (previous.rowCount) {
        if (previous.rows[0].request_hash !== hash) throw new ConflictException('Receipt request changed');
        await client.query('COMMIT');
        return { id: previous.rows[0].id };
      }

      const materialIds = [...new Set(input.lines.map((line) => line.materialId))].sort();
      const unitIds = [...new Set(input.lines.map((line) => line.unitId))].sort();
      await client.query(
        `SELECT id FROM inventory_materials
         WHERE workshop_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
        [workshopId, materialIds],
      );
      const units = await client.query<{
        id: string; material_id: string; material_name: string; unit_family: string; material_family: string;
        base_unit_code: string; unit_code: string; label: string; factor_to_base: string;
      }>(
        `SELECT u.id, u.material_id, m.name AS material_name, u.unit_family,
                m.unit_family AS material_family, m.base_unit_code,
                u.unit_code, u.label, u.factor_to_base::text
         FROM inventory_material_units u JOIN inventory_materials m
           ON m.workshop_id = u.workshop_id AND m.id = u.material_id
         WHERE u.workshop_id = $1 AND u.material_id = ANY($2::uuid[]) AND u.id = ANY($3::uuid[])
         ORDER BY u.material_id, u.id FOR SHARE OF u`,
        [workshopId, materialIds, unitIds],
      );
      const unitsById = new Map(units.rows.map((unit) => [unit.id, unit]));
      for (const line of calculatedLines) {
        const unit = unitsById.get(line.unitId);
        if (!unit || unit.material_id !== line.materialId || unit.unit_family !== unit.material_family
          || unitFamilies[unit.base_unit_code as Exclude<InventoryUnitCode, 'package'>] !== unit.material_family) {
          throw new BadRequestException('Invalid material unit');
        }
        const baseQuantity = decimalProduct(line.quantity, unit.factor_to_base);
        if (decimalToScaledInteger(baseQuantity, 18) <= 0n) {
          throw new BadRequestException('Invalid converted quantity');
        }
      }

      const receipt = await client.query<{ id: string }>(
        `INSERT INTO inventory_receipts
          (workshop_id, received_on, supplier_name, document_reference, subtotal_cents, tax_cents,
           additional_charges_cents, total_cents, created_by, request_id, request_hash)
         VALUES ($1,$2::date,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [workshopId, input.receivedOn, input.supplierName || null, input.documentReference || null,
          safeSubtotal, safeTax, safeCharges, safeTotal, userId, input.requestId, hash],
      );
      const receiptId = receipt.rows[0].id;
      const chargeIds: string[] = [];
      for (const charge of input.charges) {
        const result = await client.query<{ id: string }>(
          `INSERT INTO inventory_receipt_charges (workshop_id, receipt_id, description, amount_cents)
           VALUES ($1,$2,$3,$4) RETURNING id`,
          [workshopId, receiptId, charge.description, charge.amountCents],
        );
        chargeIds.push(result.rows[0].id);
      }
      for (const [index, line] of calculatedLines.entries()) {
        const unit = unitsById.get(line.unitId)!;
        const baseQuantity = decimalProduct(line.quantity, unit.factor_to_base);
        const lineCharge = chargeAllocations.get(line.lineId) ?? 0n;
        const includedTax = line.taxIncludedInInventoryCost ? BigInt(line.taxCents ?? 0) : 0n;
        const inventoryCost = cents(line.subtotal + includedTax + lineCharge);
        await client.query(
          `INSERT INTO inventory_receipt_lines
            (id, workshop_id, receipt_id, position, material_id, material_name, quantity, unit_id,
             unit_code, unit_label, factor_to_base, base_quantity, unit_price_cents, discount_cents,
             subtotal_cents, tax_cents, tax_included_in_inventory_cost, additional_charge_cents, inventory_cost_cents)
           VALUES ($1,$2,$3,$4,$5,$6,$7::numeric,$8,$9,$10,$11::numeric,$12::numeric,$13,$14,$15,$16,$17,$18,$19)`,
          [line.lineId, workshopId, receiptId, index + 1, line.materialId, unit.material_name,
            line.quantity, unit.id, unit.unit_code, unit.label, unit.factor_to_base, baseQuantity,
            line.unitPriceCents, line.discountCents, cents(line.subtotal), line.taxCents ?? null,
            line.taxCents == null ? null : line.taxIncludedInInventoryCost ?? false,
            cents(lineCharge), inventoryCost],
        );
        const updated = await client.query<{ balance: string; average: string }>(
          `UPDATE inventory_materials
           SET balance = balance + $3::numeric,
               average_cost_cents_per_base_unit = CASE
                 WHEN balance + $3::numeric = 0 THEN 0
                 ELSE round((balance * average_cost_cents_per_base_unit + $4::numeric)
                   / (balance + $3::numeric), 18)
               END
           WHERE workshop_id = $1 AND id = $2
           RETURNING balance::text, average_cost_cents_per_base_unit::text AS average`,
          [workshopId, line.materialId, baseQuantity, inventoryCost],
        );
        if (!updated.rowCount) throw new BadRequestException('Invalid material');
        await client.query(
          `INSERT INTO inventory_movements
            (workshop_id, material_id, material_name, kind, quantity_base, unit_code, unit_label,
             factor_to_base, balance_after, unit_cost_cents_per_base_unit, total_cost_cents,
             receipt_id, receipt_line_id, created_by)
           VALUES ($1,$2,$3,'receipt',$4::numeric,$5,$6,$7::numeric,$8::numeric,
             $9::numeric / $4::numeric,$10,$11,$12,$13)`,
          [workshopId, line.materialId, unit.material_name, baseQuantity, unit.unit_code,
            unit.label, unit.factor_to_base, updated.rows[0].balance, inventoryCost,
            inventoryCost, receiptId, line.lineId, userId],
        );
      }
      for (const [index, allocations] of chargeAllocationsByCharge.entries()) {
        for (const [lineId, lineAmount] of allocations) {
          if (lineAmount > 0n) {
            await client.query(
              `INSERT INTO inventory_charge_allocations
                (workshop_id, receipt_id, charge_id, receipt_line_id, amount_cents)
               VALUES ($1,$2,$3,$4,$5)`,
              [workshopId, receiptId, chargeIds[index], lineId, cents(lineAmount)],
            );
          }
        }
      }
      await client.query('COMMIT');
      return { id: receiptId };
    } catch (error) {
      await client.query('ROLLBACK');
      conflictOnUnique(error);
    } finally {
      client.release();
    }
  }

  async createSupplierPayment(workshopId: string, userId: string, receiptId: string, body: unknown) {
    const parsed = supplierPaymentSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid supplier payment');
    const input = parsed.data;
    const hash = stableHash({ receiptId, ...input });
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await this.requireManagerTx(client, workshopId, userId);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`supplier-payment:${workshopId}:${userId}:${input.requestId}`]);
      const previous = await client.query<{ id: string; request_hash: string }>(
        `SELECT id, request_hash FROM inventory_supplier_payments
         WHERE workshop_id = $1 AND created_by = $2 AND request_id = $3`,
        [workshopId, userId, input.requestId],
      );
      if (previous.rowCount) {
        if (previous.rows[0].request_hash !== hash) throw new ConflictException('Payment request changed');
        await client.query('COMMIT');
        return { id: previous.rows[0].id };
      }
      const receipt = await client.query<{ total_cents: string }>(
        `SELECT total_cents FROM inventory_receipts
         WHERE workshop_id = $1 AND id = $2 FOR UPDATE`,
        [workshopId, receiptId],
      );
      if (!receipt.rowCount) throw new NotFoundException('Inventory receipt not found');
      const paid = await client.query<{ paid: string }>(
        `SELECT COALESCE(sum(amount_cents), 0)::text AS paid FROM inventory_supplier_payments
         WHERE workshop_id = $1 AND receipt_id = $2`,
        [workshopId, receiptId],
      );
      if (BigInt(paid.rows[0].paid) + BigInt(input.amountCents) > BigInt(receipt.rows[0].total_cents)) {
        throw new ConflictException('Payment exceeds receipt balance');
      }
      const result = await client.query<{ id: string }>(
        `INSERT INTO inventory_supplier_payments
          (workshop_id, receipt_id, amount_cents, method, reference, created_by, request_id, request_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [workshopId, receiptId, input.amountCents, input.method, input.reference || null,
          userId, input.requestId, hash],
      );
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      conflictOnUnique(error);
    } finally {
      client.release();
    }
  }

  async listMovements(workshopId: string, userId: string, materialId: string) {
    await this.requireManager(workshopId, userId);
    const material = await this.database.pool.query(
      `SELECT id FROM inventory_materials WHERE workshop_id = $1 AND id = $2`,
      [workshopId, materialId],
    );
    if (!material.rowCount) throw new NotFoundException('Inventory material not found');
    const result = await this.database.pool.query(
      `SELECT m.id, m.material_id AS "materialId", m.material_name AS "materialName", m.kind,
              m.quantity_base::text AS "quantityBase", m.unit_code AS "unitCode", m.unit_label AS "unitLabel",
              m.factor_to_base::text AS "factorToBase", m.balance_after::text AS "balanceAfter",
              m.unit_cost_cents_per_base_unit::text AS "unitCostCentsPerBaseUnit",
              m.total_cost_cents AS "totalCostCents", m.receipt_id AS "receiptId",
              m.corrects_movement_id AS "correctsMovementId", m.reason,
              (SELECT c.id FROM inventory_movements c
               WHERE c.workshop_id = m.workshop_id AND c.material_id = m.material_id
                 AND c.corrects_movement_id = m.id LIMIT 1) AS "correctedByMovementId",
              m.created_at AS "createdAt", u.display_name AS "createdBy"
       FROM inventory_movements m JOIN app_users u ON u.id = m.created_by
       WHERE m.workshop_id = $1 AND m.material_id = $2
       ORDER BY m.created_at DESC, m.id DESC LIMIT 500`,
      [workshopId, materialId],
    );
    return { movements: result.rows };
  }

  async adjustMaterial(workshopId: string, userId: string, materialId: string, body: unknown) {
    const parsed = inventoryAdjustmentSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid inventory adjustment');
    const input = parsed.data;
    const hash = stableHash({ materialId, ...input });
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await this.requireManagerTx(client, workshopId, userId);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`inventory-adjustment:${workshopId}:${userId}:${input.requestId}`]);
      const previous = await client.query<{ id: string; request_hash: string }>(
        `SELECT id, request_hash FROM inventory_movements
         WHERE workshop_id = $1 AND created_by = $2 AND request_id = $3`,
        [workshopId, userId, input.requestId],
      );
      if (previous.rowCount) {
        if (previous.rows[0].request_hash !== hash) throw new ConflictException('Adjustment request changed');
        await client.query('COMMIT');
        return { id: previous.rows[0].id };
      }
      const result = await client.query<{
        material_name: string; balance: string; average: string; unit_family: string;
        material_family: string; base_unit_code: string; unit_code: string; label: string; factor_to_base: string;
      }>(
        `SELECT m.name AS material_name, m.balance::text, m.average_cost_cents_per_base_unit::text AS average,
                m.unit_family AS material_family, m.base_unit_code, u.unit_family,
                u.unit_code, u.label, u.factor_to_base::text
         FROM inventory_materials m JOIN inventory_material_units u
           ON u.workshop_id = m.workshop_id AND u.material_id = m.id
         WHERE m.workshop_id = $1 AND m.id = $2 AND u.id = $3
         FOR UPDATE OF m`,
        [workshopId, materialId, input.unitId],
      );
      if (!result.rowCount) throw new NotFoundException('Inventory material or unit not found');
      const material = result.rows[0];
      if (material.unit_family !== material.material_family
        || unitFamilies[material.base_unit_code as Exclude<InventoryUnitCode, 'package'>] !== material.material_family) {
        throw new BadRequestException('Invalid material unit');
      }
      const quantityBase = decimalProduct(input.quantity, material.factor_to_base);
      let correctionTarget: InventoryCorrectionTarget | null = null;
      if (input.correctsMovementId) {
        const productionCost = await client.query(
          'SELECT 1 FROM order_production_costs WHERE workshop_id=$1 AND inventory_movement_id=$2',
          [workshopId, input.correctsMovementId],
        );
        if (productionCost.rowCount) throw new ConflictException('Correct production consumption from its order');
        const target = await client.query<InventoryCorrectionTarget>(
          `SELECT m.kind, m.quantity_base::text, m.total_cost_cents,
                  m.unit_cost_cents_per_base_unit::text,
                  EXISTS (SELECT 1 FROM inventory_movements c
                          WHERE c.workshop_id = m.workshop_id AND c.material_id = m.material_id
                            AND c.corrects_movement_id = m.id) AS already_corrected
           FROM inventory_movements m
           WHERE m.workshop_id = $1 AND m.material_id = $2 AND m.id = $3
           FOR UPDATE`,
          [workshopId, materialId, input.correctsMovementId],
        );
        if (!target.rowCount) throw new NotFoundException('Movement to correct not found');
        correctionTarget = target.rows[0];
        if (correctionTarget.already_corrected) throw new ConflictException('Movement already corrected');
        const expectedDirection = correctionTarget.kind === 'adjustment_out' ? 'in' : 'out';
        if (input.direction !== expectedDirection
          || decimalToScaledInteger(quantityBase, 18)
            !== decimalToScaledInteger(correctionTarget.quantity_base, 18)) {
          throw new BadRequestException('Compensating movement must exactly reverse the original quantity and direction');
        }
      }
      let totalCost: number;
      let unitCost: string | null;
      let balanceAfter: string;
      if (input.direction === 'out') {
        const movement = correctionTarget
          ? await client.query<{ balance: string; cost: string }>(
            `UPDATE inventory_materials
             SET balance = balance - $3::numeric,
                 average_cost_cents_per_base_unit = CASE
                   WHEN balance = $3::numeric THEN 0
                   ELSE round((balance * average_cost_cents_per_base_unit - $4::numeric)
                     / (balance - $3::numeric), 18)
                 END
             WHERE workshop_id = $1 AND id = $2 AND balance >= $3::numeric
               AND balance * average_cost_cents_per_base_unit >= $4::numeric
               AND (balance > $3::numeric OR
                 abs(balance * average_cost_cents_per_base_unit - $4::numeric) <= 1)
             RETURNING balance::text, $4::numeric::text AS cost`,
            [workshopId, materialId, quantityBase, correctionTarget.total_cost_cents],
          )
          : await client.query<{ balance: string; cost: string }>(
            `UPDATE inventory_materials SET balance = balance - $3::numeric
             WHERE workshop_id = $1 AND id = $2 AND balance >= $3::numeric
             RETURNING balance::text, round($3::numeric * average_cost_cents_per_base_unit)::bigint::text AS cost`,
            [workshopId, materialId, quantityBase],
          );
        if (!movement.rowCount) {
          throw new ConflictException('Adjustment would create negative stock or inventory value');
        }
        balanceAfter = movement.rows[0].balance;
        totalCost = Number(movement.rows[0].cost);
        unitCost = correctionTarget?.unit_cost_cents_per_base_unit ?? material.average;
      } else {
        const movement = correctionTarget
          ? await client.query<{ balance: string; average: string; cost: string }>(
            `UPDATE inventory_materials
             SET balance = balance + $3::numeric,
                 average_cost_cents_per_base_unit = round(
                   (balance * average_cost_cents_per_base_unit + $4::numeric) / (balance + $3::numeric), 18)
             WHERE workshop_id = $1 AND id = $2
             RETURNING balance::text, average_cost_cents_per_base_unit::text AS average,
               $4::numeric::text AS cost`,
            [workshopId, materialId, quantityBase, correctionTarget.total_cost_cents],
          )
          : await client.query<{ balance: string; average: string; cost: string }>(
            `UPDATE inventory_materials
             SET balance = balance + $3::numeric,
                 average_cost_cents_per_base_unit = round(
                   (balance * average_cost_cents_per_base_unit + $4::numeric) / (balance + $3::numeric), 18)
             WHERE workshop_id = $1 AND id = $2
             RETURNING balance::text, average_cost_cents_per_base_unit::text AS average,
               $4::numeric::text AS cost`,
            [workshopId, materialId, quantityBase, input.totalCostCents!],
          );
        balanceAfter = movement.rows[0].balance;
        totalCost = Number(movement.rows[0].cost);
        unitCost = correctionTarget?.unit_cost_cents_per_base_unit ?? null;
      }
      const created = await client.query<{ id: string }>(
        `INSERT INTO inventory_movements
          (workshop_id, material_id, material_name, kind, quantity_base, unit_code, unit_label,
           factor_to_base, balance_after, unit_cost_cents_per_base_unit, total_cost_cents,
           corrects_movement_id, reason, request_id, request_hash, created_by)
         VALUES ($1,$2,$3,$4::inventory_movement_kind,$5::numeric,$6,$7,$8::numeric,$9::numeric,
           COALESCE($10::numeric, $11::numeric / $5::numeric),$11,$12,$13,$14,$15,$16) RETURNING id`,
        [workshopId, materialId, material.material_name,
          input.direction === 'in' ? 'adjustment_in' : 'adjustment_out',
          quantityBase, material.unit_code, material.label, material.factor_to_base,
          balanceAfter, unitCost, totalCost, input.correctsMovementId || null,
          input.reason, input.requestId, hash, userId],
      );
      await client.query('COMMIT');
      return created.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      conflictOnUnique(error);
    } finally {
      client.release();
    }
  }

  private async requireManager(workshopId: string, userId: string): Promise<void> {
    const result = await this.database.pool.query(
      `SELECT 1 FROM workshop_memberships
       WHERE workshop_id = $1 AND user_id = $2 AND role IN ('owner', 'manager')`,
      [workshopId, userId],
    );
    if (!result.rowCount) throw new ForbiddenException('Owner or manager access required');
  }

  private async requireManagerTx(client: PoolClient, workshopId: string, userId: string): Promise<void> {
    const result = await client.query(
      `SELECT 1 FROM workshop_memberships
       WHERE workshop_id = $1 AND user_id = $2 AND role IN ('owner', 'manager') FOR SHARE`,
      [workshopId, userId],
    );
    if (!result.rowCount) throw new ForbiddenException('Owner or manager access required');
  }
}

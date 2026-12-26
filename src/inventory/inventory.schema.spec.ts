import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  inventoryAdjustmentSchema, inventoryMaterialSchema, inventoryReceiptSchema, supplierPaymentSchema,
} from './inventory.schema.js';

describe('inventory input schemas', () => {
  it('accepts multiple material-specific packages while rejecting incompatible standard families', () => {
    const material = {
      name: 'Tela',
      baseUnitCode: 'm',
      purchaseUnits: [
        { unitCode: 'package', label: 'Rollo de 10 m', factorToBase: '10' },
        { unitCode: 'package', label: 'Rollo de 25 m', factorToBase: '25' },
      ],
    };
    expect(inventoryMaterialSchema.safeParse(material).success).toBe(true);
    expect(inventoryMaterialSchema.safeParse({
      ...material,
      purchaseUnits: [{ unitCode: 'kg', label: 'Kilogramo' }],
    }).success).toBe(false);
  });

  it('requires an explicit user choice only when an amount of tax is supplied', () => {
    const lineId = randomUUID();
    const receipt = {
      requestId: randomUUID(),
      receivedOn: '2026-03-02',
      lines: [{
        lineId, materialId: randomUUID(), quantity: '1', unitId: randomUUID(),
        unitPriceCents: 500, discountCents: 0, taxCents: 25,
      }],
      charges: [],
    };
    expect(inventoryReceiptSchema.safeParse(receipt).success).toBe(false);
    expect(inventoryReceiptSchema.safeParse({
      ...receipt,
      lines: [{ ...receipt.lines[0], taxIncludedInInventoryCost: false }],
    }).success).toBe(true);
    expect(inventoryReceiptSchema.safeParse({
      ...receipt,
      lines: [{ ...receipt.lines[0], taxCents: null, taxIncludedInInventoryCost: false }],
    }).success).toBe(false);
  });

  it('requires idempotency and a positive cent amount for each supplier payment', () => {
    expect(supplierPaymentSchema.safeParse({
      requestId: randomUUID(), amountCents: 0, method: 'cash',
    }).success).toBe(false);
    expect(supplierPaymentSchema.safeParse({
      requestId: randomUUID(), amountCents: 101, method: 'transfer',
    }).success).toBe(true);
  });

  it('derives cost for a linked compensation and requires explicit cost for a new inbound adjustment', () => {
    const requestId = randomUUID();
    const correctsMovementId = randomUUID();
    const adjustment = {
      requestId, correctsMovementId, quantity: '1', unitId: randomUUID(), reason: 'Corrección',
    };
    expect(inventoryAdjustmentSchema.safeParse({ ...adjustment, direction: 'in' }).success).toBe(true);
    expect(inventoryAdjustmentSchema.safeParse({
      ...adjustment, direction: 'in', totalCostCents: 500,
    }).success).toBe(false);
    expect(inventoryAdjustmentSchema.safeParse({
      ...adjustment, correctsMovementId: null, direction: 'in', totalCostCents: 500,
    }).success).toBe(true);
  });
});

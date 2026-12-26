import { z } from 'zod';
import { decimalToScaledInteger } from './inventory-math.js';

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optionalText = (max: number) => z.string().trim().max(max).optional().nullable();

export const expenseCategorySchema = z.object({
  name: z.string().trim().min(1).max(100),
});

export const operatingExpenseSchema = z.object({
  requestId: uuid,
  categoryId: uuid,
  occurredOn: date,
  amountCents: z.number().int().min(1).max(99_999_999_999),
  description: z.string().trim().min(1).max(500),
  supplierName: optionalText(200),
  reference: optionalText(120),
});

export const inventoryUnitFamily = z.enum(['length', 'mass', 'volume', 'count']);
export const inventoryUnitCode = z.enum([
  'm', 'cm', 'mm', 'yd', 'g', 'kg', 'lb', 'ml', 'l', 'unit', 'dozen', 'hundred', 'package',
]);

const decimal = z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,9})?$/);
const positiveDecimal = decimal.refine((value) => decimalToScaledInteger(value, 9) > 0n);

export const inventoryMaterialSchema = z.object({
  name: z.string().trim().min(1).max(120),
  baseUnitCode: inventoryUnitCode.exclude(['package']),
  purchaseUnits: z.array(z.object({
    unitCode: inventoryUnitCode,
    label: z.string().trim().min(1).max(80),
    factorToBase: positiveDecimal.optional(),
  })).max(12),
}).superRefine((value, context) => {
  const allowedFamilies: Record<string, string> = {
    m: 'length', cm: 'length', mm: 'length', yd: 'length',
    g: 'mass', kg: 'mass', lb: 'mass',
    ml: 'volume', l: 'volume',
    unit: 'count', dozen: 'count', hundred: 'count',
  };
  const baseFamily = allowedFamilies[value.baseUnitCode];
  const seen = new Set([value.baseUnitCode]);
  const seenLabels = new Set<string>();
  for (const [index, unit] of value.purchaseUnits.entries()) {
    if (unit.unitCode !== 'package' && seen.has(unit.unitCode)) {
      context.addIssue({ code: 'custom', path: ['purchaseUnits', index, 'unitCode'], message: 'Duplicate purchase unit' });
    }
    if (unit.unitCode !== 'package') seen.add(unit.unitCode);
    const normalizedLabel = unit.label.toLocaleLowerCase();
    if (seenLabels.has(normalizedLabel)) {
      context.addIssue({ code: 'custom', path: ['purchaseUnits', index, 'label'], message: 'Duplicate purchase unit label' });
    }
    seenLabels.add(normalizedLabel);
    if (unit.unitCode === 'package') {
      if (unit.factorToBase === undefined) context.addIssue({ code: 'custom', path: ['purchaseUnits', index, 'factorToBase'], message: 'Custom packages need a conversion factor' });
    } else {
      if (allowedFamilies[unit.unitCode] !== baseFamily) {
        context.addIssue({ code: 'custom', path: ['purchaseUnits', index, 'unitCode'], message: 'Unit family mismatch' });
      }
      if (unit.factorToBase !== undefined) {
        context.addIssue({ code: 'custom', path: ['purchaseUnits', index, 'factorToBase'], message: 'Standard unit factors are calculated' });
      }
    }
  }
});

const receiptLine = z.object({
  lineId: uuid,
  materialId: uuid,
  quantity: positiveDecimal,
  unitId: uuid,
  unitPriceCents: z.number().int().min(0).max(99_999_999_999),
  discountCents: z.number().int().min(0).max(99_999_999_999),
  taxCents: z.number().int().min(0).max(99_999_999_999).optional().nullable(),
  taxIncludedInInventoryCost: z.boolean().optional().nullable(),
});

export const inventoryReceiptSchema = z.object({
  requestId: uuid,
  receivedOn: date,
  supplierName: optionalText(200),
  documentReference: optionalText(120),
  lines: z.array(receiptLine).min(1).max(100),
  charges: z.array(z.object({
    description: z.string().trim().min(1).max(200),
    amountCents: z.number().int().min(1).max(99_999_999_999),
  })).max(50),
}).superRefine((value, context) => {
  if (new Set(value.lines.map((line) => line.lineId)).size !== value.lines.length) {
    context.addIssue({ code: 'custom', path: ['lines'], message: 'Line identifiers must be unique' });
  }
  value.lines.forEach((line, index) => {
    if ((line.taxCents === null || line.taxCents === undefined)
      !== (line.taxIncludedInInventoryCost === null || line.taxIncludedInInventoryCost === undefined)) {
      context.addIssue({ code: 'custom', path: ['lines', index, 'taxIncludedInInventoryCost'], message: 'Tax treatment is required only when tax is provided' });
    }
  });
});

export const supplierPaymentSchema = z.object({
  requestId: uuid,
  amountCents: z.number().int().min(1).max(99_999_999_999),
  method: z.enum(['cash', 'transfer', 'card', 'other']),
  reference: optionalText(120),
});

export const inventoryAdjustmentSchema = z.object({
  requestId: uuid,
  correctsMovementId: uuid.optional().nullable(),
  quantity: positiveDecimal,
  unitId: uuid,
  direction: z.enum(['in', 'out']),
  totalCostCents: z.number().int().min(0).max(99_999_999_999).optional(),
  reason: z.string().trim().min(1).max(300),
}).superRefine((value, context) => {
  if (value.direction === 'in' && value.totalCostCents === undefined && !value.correctsMovementId) {
    context.addIssue({ code: 'custom', path: ['totalCostCents'], message: 'Inbound adjustments need an explicit total cost' });
  }
  if (value.direction === 'out' && value.totalCostCents !== undefined) {
    context.addIssue({ code: 'custom', path: ['totalCostCents'], message: 'Outbound adjustments use the current average cost' });
  }
  if (value.correctsMovementId && value.totalCostCents !== undefined) {
    context.addIssue({ code: 'custom', path: ['totalCostCents'], message: 'Compensating movements preserve the original cost' });
  }
});

export type InventoryUnitCode = z.infer<typeof inventoryUnitCode>;

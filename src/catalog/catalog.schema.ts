import { z } from 'zod';
import { MeasurementGarment } from '../customers/measurement.schema.js';

export enum CatalogCategory {
  Tailoring = 'tailoring',
  Alteration = 'alteration',
  Laundry = 'laundry',
}

export enum TaxTreatment {
  Taxable = 'taxable',
  Exempt = 'exempt',
}

const catalogFields = z.strictObject({
  name: z.string().trim().min(2).max(120),
  category: z.enum(CatalogCategory),
  basePriceCents: z.number().int().min(0).max(99999999999),
  taxTreatment: z.enum(TaxTreatment),
  measurementGarments: z.array(z.enum(MeasurementGarment)).max(4)
    .refine((items) => new Set(items).size === items.length),
  instructions: z.string().trim().max(1000),
});

const validateMeasurements = (item: { category: CatalogCategory; measurementGarments: MeasurementGarment[] }) =>
  item.category !== CatalogCategory.Laundry || item.measurementGarments.length === 0;

export const catalogSchema = catalogFields.refine(validateMeasurements);

export const catalogUpdateSchema = catalogFields.extend({
  revision: z.number().int().min(1).max(2147483646),
}).refine(validateMeasurements);

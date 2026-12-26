import type { z } from 'zod';
import type { customerEditSchema } from './customer.schema.js';

type CustomerProfile = Pick<z.infer<typeof customerEditSchema>,
  'name' | 'phone' | 'kind' | 'documentKind' | 'documentNumber' | 'contactAuthorized'> & { address: string | null };

export function changedCustomerProfileFields(previous: CustomerProfile, next: CustomerProfile): (keyof CustomerProfile)[] {
  const fields: (keyof CustomerProfile)[] = [
    'name', 'phone', 'address', 'kind', 'documentKind', 'documentNumber', 'contactAuthorized',
  ];
  return fields.filter((field) => previous[field] !== next[field]);
}

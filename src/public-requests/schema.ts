import { z } from 'zod';

const name = z.string().trim().min(2).max(200).refine((value) => !/[\r\n]/.test(value));
const phone = z.string().trim().min(7).max(30).regex(/^[+\d\s().-]+$/);
const email = z.email().max(254).transform((value) => value.toLowerCase());
const address = z.string().trim().min(5).max(300).refine((value) => !/[\r\n]/.test(value));

export const publicRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('access'),
    workshopName: name,
    contactName: name,
    email,
    phone,
    address,
  }),
  z.strictObject({
    kind: z.literal('information'),
    contactName: name,
    email,
    phone,
    message: z.string().trim().min(5).max(2000),
  }),
]);

export type PublicRequest = z.output<typeof publicRequestSchema>;

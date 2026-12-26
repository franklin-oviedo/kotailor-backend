import { z } from 'zod';

export enum PlatformInviteKind {
  CreateWorkshop = 'create_workshop',
  AuthorizeCreator = 'authorize_creator',
}

export const invitationEmailSchema = z.email().max(254).transform((value) => value.toLowerCase());
const workshopName = z.string().trim().min(2).max(200);

export const platformInvitationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal(PlatformInviteKind.CreateWorkshop), email: invitationEmailSchema, workshopName }),
  z.strictObject({ kind: z.literal(PlatformInviteKind.AuthorizeCreator), email: invitationEmailSchema }),
]);
export const workshopAdministratorInvitationSchema = z.strictObject({
  kind: z.literal(PlatformInviteKind.AuthorizeCreator), email: invitationEmailSchema, resend: z.boolean().optional(),
});
export const stageInvitationSchema = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
export const workshopSchema = z.strictObject({ name: workshopName });

export const customerInvitationSchema = z.strictObject({ customerId: z.uuid(), resend: z.boolean().optional() });
export const staffInvitationSchema = z.strictObject({ email: invitationEmailSchema, resend: z.boolean().optional() });
export const customerEmailChangeSchema = z.strictObject({ newEmail: invitationEmailSchema });
export const customerAcceptanceSchema = z.strictObject({});
export const revokeCustomerInvitationsSchema = z.strictObject({});

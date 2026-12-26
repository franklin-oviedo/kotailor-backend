import { randomBytes, createHash } from 'node:crypto';
import type { TaggedDatabase } from '../database/tagged-database.js';

type Target = { id: string; recipient_email: string; workshop_id: string | null;
  kind: 'workshop_creator' | 'workshop_member'; role: string | null; accepted_at: Date | null };

export class PlatformInvitationResendError extends Error {
  constructor(readonly status: 403 | 409, message: string) { super(message); }
}

export class PlatformInvitationResendService {
  constructor(private readonly db: TaggedDatabase, private readonly frontendOrigin: string) {}

  async resend(actorId: string, invitationId: string) {
    return this.db.$transaction(async (tx) => {
      const administrators = await tx.$queryRaw<{ id: string }[]>`
        SELECT user_id AS id FROM platform_administrators WHERE user_id=${actorId}::uuid FOR SHARE
      `;
      if (!administrators.length) throw new PlatformInvitationResendError(403, 'Platform administrator required');
      const targets = await tx.$queryRaw<Target[]>`
        SELECT id, recipient_email, workshop_id, kind, role, accepted_at FROM administrator_invitations
        WHERE id=${invitationId}::uuid AND issued_by_platform
      `;
      const target = targets[0];
      if (!target || (target.kind === 'workshop_member' && target.role !== 'owner')) {
        throw new PlatformInvitationResendError(403, 'Invitation unavailable');
      }
      if (target.workshop_id) {
        await tx.$queryRaw`SELECT id FROM workshops WHERE id=${target.workshop_id}::uuid FOR UPDATE`;
      }
      const lockKey = `platform-invitation:${target.kind}:${target.workshop_id ?? ''}:${target.recipient_email.toLowerCase()}`;
      await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))) locked`;
      const current = await tx.$queryRaw<Target[]>`
        SELECT id, recipient_email, workshop_id, kind, role, accepted_at FROM administrator_invitations
        WHERE id=${invitationId}::uuid AND issued_by_platform FOR UPDATE
      `;
      if (!current.length) throw new PlatformInvitationResendError(403, 'Invitation unavailable');
      if (current[0].accepted_at) throw new PlatformInvitationResendError(409, 'Invitation already accepted');
      await tx.$queryRaw`
        UPDATE administrator_invitations SET expires_at=statement_timestamp(),
          revoked_at=statement_timestamp(), revoked_by=${actorId}::uuid
        WHERE issued_by_platform AND kind=${target.kind}::administrator_invitation_kind
          AND workshop_id IS NOT DISTINCT FROM ${target.workshop_id}::uuid
          AND lower(recipient_email)=lower(${target.recipient_email})
          AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp() RETURNING id
      `;
      const raw = randomBytes(32).toString('base64url');
      const hash = createHash('sha256').update(raw).digest('hex');
      const rows = await tx.$queryRaw<{ id: string; expiresAt: Date }[]>`
        INSERT INTO administrator_invitations
          (token_hash,recipient_email,kind,workshop_id,role,created_by,issued_by_platform,expires_at)
        SELECT ${hash}, ${target.recipient_email}, ${target.kind}::administrator_invitation_kind,
          ${target.workshop_id}::uuid, ${target.role}::membership_role, ${actorId}::uuid, true,
          now() + (ttl_hours * interval '1 hour')
        FROM administrator_invitation_policy WHERE id=true
        RETURNING id, expires_at AS "expiresAt"
      `;
      if (!rows.length) throw new Error('Invitation policy is missing');
      return { id: rows[0].id, link: `${this.frontendOrigin}/invitacion#${raw}`, expiresAt: rows[0].expiresAt,
        audience: target.kind === 'workshop_creator' ? 'creator' as const : 'owner' as const };
    }, { timeout: 15_000, maxWait: 10_000 });
  }
}

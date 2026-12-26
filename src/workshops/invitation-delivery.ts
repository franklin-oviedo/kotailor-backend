import { createHash } from 'node:crypto';
import type { TaggedSql } from '../database/tagged-database.js';
import type { InvitationAudience } from '../public-requests/email-templates.js';
import { describeMailFailure, type ZohoMail } from '../public-requests/zoho-mail.js';

type IssuedInvitation = { link: string; expiresAt: Date | string };
type Recipient = { recipient_email: string; workshop_name: string | null };

export async function deliverInvitation(
  db: TaggedSql,
  createMail: () => ZohoMail,
  issued: IssuedInvitation,
  audience: InvitationAudience,
  logFailure: (message: string) => void,
): Promise<IssuedInvitation & { delivery: 'accepted' | 'not_confirmed' }> {
  let delivery: 'accepted' | 'not_confirmed' = 'not_confirmed';
  let hash: string | undefined;
  try {
    const token = new URL(issued.link).hash.slice(1);
    hash = createHash('sha256').update(token).digest('hex');
    const rows = audience === 'customer'
      ? await db.$queryRaw<Recipient[]>`
        SELECT i.recipient_email, w.name AS workshop_name FROM customer_invitations i
        JOIN workshops w ON w.id=i.workshop_id WHERE i.token_hash=${hash}
      `
      : await db.$queryRaw<Recipient[]>`
        SELECT i.recipient_email, w.name AS workshop_name FROM administrator_invitations i
        LEFT JOIN workshops w ON w.id=i.workshop_id WHERE i.token_hash=${hash}
      `;
    if (!rows.length) throw new Error('Issued invitation unavailable');
    const expiresAt = new Date(issued.expiresAt);
    if (!Number.isFinite(expiresAt.getTime())) throw new Error('Invalid invitation expiration');
    await createMail().sendInvitation(rows[0].recipient_email, audience, rows[0].workshop_name, issued.link, expiresAt);
    delivery = 'accepted';
  } catch (error) {
    logFailure(`Invitation delivery could not be confirmed: ${describeMailFailure(error)}`);
  }
  if (hash) {
    try {
      const saved = audience === 'customer'
        ? await db.$queryRaw<{ id: string }[]>`
          UPDATE customer_invitations SET delivery_status=${delivery}, delivery_checked_at=clock_timestamp()
          WHERE token_hash=${hash} RETURNING id
        `
        : await db.$queryRaw<{ id: string }[]>`
          UPDATE administrator_invitations SET delivery_status=${delivery}, delivery_checked_at=clock_timestamp()
          WHERE token_hash=${hash} RETURNING id
        `;
      if (!saved.length) throw new Error('Issued invitation unavailable');
    } catch (error) {
      logFailure(`Invitation delivery status could not be recorded: ${describeMailFailure(error)}`);
    }
  }
  return { ...issued, delivery };
}

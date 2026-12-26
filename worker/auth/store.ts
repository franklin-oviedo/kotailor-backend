import { createDatabase } from '../database.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { SESSION_DURATION_MS, type AuthStore, type Identity, type Membership, type SessionData, type User } from './types.js';

type StoredSession = { sess: SessionData };

export class PrismaAuthStore implements AuthStore {
  private readonly db: PrismaClient;

  constructor(databaseUrl: string) {
    this.db = createDatabase(databaseUrl);
  }

  async getSession(sid: string): Promise<SessionData | undefined> {
    const rows = await this.db.$queryRaw<StoredSession[]>`
      SELECT sess FROM sessions WHERE sid = ${sid} AND expire >= to_timestamp(${Math.floor(Date.now() / 1000)})
        AND (sess->>'authDestination' IS DISTINCT FROM 'client_portal' OR sess->>'userId' IS NULL OR EXISTS (
          SELECT 1 FROM app_users u WHERE u.id::text = sess->>'userId'
            AND CASE WHEN json_typeof(sess->'authenticatedUntil') = 'number'
              THEN (sess->>'authenticatedUntil')::numeric - ${SESSION_DURATION_MS} > u.portal_sessions_revoked_at_ms
              ELSE false END
        ))
    `;
    return rows[0]?.sess;
  }

  async consumeOAuth(sid: string): Promise<SessionData | undefined> {
    const rows = await this.db.$queryRaw<StoredSession[]>`
      WITH previous AS (
        SELECT sess FROM sessions
        WHERE sid = ${sid} AND expire >= to_timestamp(${Math.floor(Date.now() / 1000)})
        FOR UPDATE
      )
      UPDATE sessions AS current
      SET sess = (previous.sess::jsonb - 'oauth' - 'authDestination')::json
      FROM previous WHERE current.sid = ${sid}
      RETURNING previous.sess
    `;
    return rows[0]?.sess;
  }

  async replaceSession(oldSid: string | undefined, sid: string, data: SessionData, expiresAt: number, requireOld: boolean): Promise<boolean> {
    const serialized = JSON.stringify(data);
    const rows = await this.db.$queryRaw<{ sid: string }[]>`
      WITH removed AS (
        DELETE FROM sessions WHERE sid = ${oldSid ?? ''} AND expire >= to_timestamp(${Math.floor(Date.now() / 1000)})
        RETURNING sid
      )
      INSERT INTO sessions (sid, sess, expire)
      SELECT ${sid}, ${serialized}::json, to_timestamp(${Math.ceil(expiresAt / 1000)})
      WHERE ${!requireOld} OR EXISTS (SELECT 1 FROM removed)
      RETURNING sid
    `;
    return rows.length === 1;
  }

  async destroySession(sid: string): Promise<void> {
    await this.db.$executeRaw`DELETE FROM sessions WHERE sid = ${sid}`;
  }

  async signIn(identity: Identity): Promise<User> {
    const rows = await this.db.$queryRaw<User[]>`
      INSERT INTO app_users (google_subject, email, display_name)
      VALUES (${identity.subject}, ${identity.email}, ${identity.name})
      ON CONFLICT (google_subject) DO UPDATE
      SET email = EXCLUDED.email, display_name = EXCLUDED.display_name, updated_at = now()
      RETURNING id, email, display_name AS name
    `;
    return rows[0];
  }

  async findUser(id: string): Promise<User | undefined> {
    const rows = await this.db.$queryRaw<User[]>`
      SELECT id, email, display_name AS name FROM app_users WHERE id = ${id}::uuid
    `;
    return rows[0];
  }

  async memberships(id: string): Promise<Membership[]> {
    return this.db.$queryRaw<Membership[]>`
      SELECT w.id, w.name, m.role FROM workshops w
      JOIN workshop_memberships m ON m.workshop_id = w.id
      WHERE m.user_id = ${id}::uuid ORDER BY w.created_at
    `;
  }

  async isPlatformAdministrator(id: string): Promise<boolean> {
    const rows = await this.db.$queryRaw<{ present: number }[]>`
      SELECT 1 AS present FROM platform_administrators WHERE user_id = ${id}::uuid
    `;
    return rows.length > 0;
  }

  async canCreateWorkshop(id: string): Promise<boolean> {
    const rows = await this.db.$queryRaw<{ present: number }[]>`
      SELECT 1 AS present FROM workshop_creation_grants
      WHERE user_id = ${id}::uuid AND used_at IS NULL LIMIT 1
    `;
    return rows.length > 0;
  }

  async hasWorkshopAccess(id: string, pendingInvitation: string | undefined): Promise<boolean> {
    const rows = await this.db.$queryRaw<{ authorized: boolean }[]>`
      SELECT (
        EXISTS (SELECT 1 FROM workshop_memberships WHERE user_id = ${id}::uuid)
        OR EXISTS (SELECT 1 FROM platform_administrators WHERE user_id = ${id}::uuid)
        OR EXISTS (SELECT 1 FROM workshop_creation_grants WHERE user_id = ${id}::uuid AND used_at IS NULL)
        OR EXISTS (
          SELECT 1 FROM administrator_invitations i
          JOIN app_users u ON u.id = ${id}::uuid
          WHERE i.token_hash = ${pendingInvitation ?? null} AND i.kind IN ('workshop_creator', 'workshop_member')
            AND lower(i.recipient_email) = lower(u.email) AND i.expires_at > now()
            AND i.accepted_at IS NULL
            AND (
              (i.issued_by_platform AND EXISTS (
                SELECT 1 FROM platform_administrators p WHERE p.user_id = i.created_by
              ))
              OR (i.kind = 'workshop_member' AND NOT i.issued_by_platform AND EXISTS (
                SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = i.workshop_id
                  AND m.user_id = i.created_by AND m.role = 'owner'
              ))
            )
        )
      ) AS authorized
    `;
    return rows[0].authorized;
  }

  async hasCustomerAccess(id: string, pendingInvitation: string | undefined): Promise<boolean> {
    const rows = await this.db.$queryRaw<{ authorized: boolean }[]>`
      SELECT (
        EXISTS (SELECT 1 FROM customer_account_links WHERE user_id = ${id}::uuid AND suspended_at IS NULL)
        OR EXISTS (
          SELECT 1 FROM customer_invitations i
          JOIN app_users u ON u.id = ${id}::uuid
          JOIN customers c ON c.id = i.customer_id AND c.workshop_id = i.workshop_id
          WHERE i.token_hash = ${pendingInvitation ?? null} AND lower(i.recipient_email) = lower(u.email)
            AND lower(c.email) = lower(i.recipient_email)
            AND i.expires_at > now() AND i.accepted_at IS NULL AND i.revoked_at IS NULL
            AND EXISTS (
              SELECT 1 FROM workshop_memberships m
              WHERE m.workshop_id = i.workshop_id AND m.user_id = i.created_by
                AND m.role IN ('owner', 'manager')
            )
        )
        OR EXISTS (
          SELECT 1 FROM customer_email_changes e
          JOIN app_users u ON u.id = ${id}::uuid
          JOIN customers c ON c.id = e.customer_id AND c.workshop_id = e.workshop_id
          WHERE e.token_hash = ${pendingInvitation ?? null} AND lower(e.new_email) = lower(u.email)
            AND c.email IS NOT DISTINCT FROM e.previous_email
            AND e.expires_at > clock_timestamp() AND e.cancelled_at IS NULL AND e.verified_at IS NULL
            AND EXISTS (SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = e.workshop_id
              AND m.user_id = e.requested_by AND m.role IN ('owner', 'manager'))
        )
      ) AS authorized
    `;
    return rows[0].authorized;
  }

  async close(): Promise<void> {
    await this.db.$disconnect();
  }
}

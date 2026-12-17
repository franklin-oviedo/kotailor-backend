import { createDatabase } from '../database.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { AuthStore, Identity, Membership, SessionData, User } from './types.js';

type StoredSession = { sess: SessionData };

export class PrismaAuthStore implements AuthStore {
  private readonly db: PrismaClient;

  constructor(databaseUrl: string) {
    this.db = createDatabase(databaseUrl);
  }

  async getSession(sid: string): Promise<SessionData | undefined> {
    const rows = await this.db.$queryRaw<StoredSession[]>`
      SELECT sess FROM sessions WHERE sid = ${sid} AND expire >= to_timestamp(${Math.floor(Date.now() / 1000)})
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

  async close(): Promise<void> {
    await this.db.$disconnect();
  }
}

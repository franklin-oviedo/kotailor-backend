import { Inject, Injectable } from '@nestjs/common';
import { Database } from '../database/database.js';
import { SESSION_DURATION_MS } from './auth.types.js';
import type {
  AuthenticatedUser,
  GoogleIdentity,
  WorkshopMembership,
} from './auth.types.js';

@Injectable()
export class IdentityRepository {
  constructor(@Inject(Database) private readonly database: Database) {}

  async signIn(identity: GoogleIdentity): Promise<AuthenticatedUser> {
    const result = await this.database.pool.query<AuthenticatedUser>(
      `INSERT INTO app_users (google_subject, email, display_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (google_subject) DO UPDATE
       SET email = EXCLUDED.email, display_name = EXCLUDED.display_name, updated_at = now()
       RETURNING id, email, display_name AS name`,
      [identity.subject, identity.email, identity.name],
    );
    return result.rows[0];
  }

  async findUser(userId: string): Promise<AuthenticatedUser | undefined> {
    const result = await this.database.pool.query<AuthenticatedUser>(
      'SELECT id, email, display_name AS name FROM app_users WHERE id = $1',
      [userId],
    );
    return result.rows[0];
  }

  async memberships(userId: string): Promise<WorkshopMembership[]> {
    const result = await this.database.pool.query<WorkshopMembership>(
      `SELECT w.id, w.name, m.role
       FROM workshops w JOIN workshop_memberships m ON m.workshop_id = w.id
       WHERE m.user_id = $1 ORDER BY w.created_at`,
      [userId],
    );
    return result.rows;
  }

  async isPlatformAdministrator(userId: string): Promise<boolean> {
    const result = await this.database.pool.query('SELECT 1 FROM platform_administrators WHERE user_id = $1', [userId]);
    return Boolean(result.rowCount);
  }

  async canCreateWorkshop(userId: string): Promise<boolean> {
    const result = await this.database.pool.query(
      'SELECT 1 FROM workshop_creation_grants WHERE user_id = $1 AND used_at IS NULL LIMIT 1', [userId],
    );
    return Boolean(result.rowCount);
  }

  async hasWorkshopAccess(userId: string, pendingInvitation: string | undefined): Promise<boolean> {
    const result = await this.database.pool.query<{ authorized: boolean }>(
      `SELECT (
         EXISTS (SELECT 1 FROM workshop_memberships WHERE user_id = $1)
         OR EXISTS (SELECT 1 FROM platform_administrators WHERE user_id = $1)
         OR EXISTS (SELECT 1 FROM workshop_creation_grants WHERE user_id = $1 AND used_at IS NULL)
         OR EXISTS (
           SELECT 1 FROM administrator_invitations i
           JOIN app_users u ON u.id = $1
           WHERE i.token_hash = $2 AND i.kind IN ('workshop_creator', 'workshop_member')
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
       ) AS authorized`,
      [userId, pendingInvitation ?? null],
    );
    return result.rows[0].authorized;
  }

  async isWorkshopWritable(workshopId: string): Promise<boolean> {
    const result = await this.database.pool.query<{ writable: boolean }>(
      'SELECT COALESCE(workshop_subscription_can_write($1::uuid), false) AS writable',
      [workshopId],
    );
    return result.rows[0]?.writable === true;
  }

  async hasCustomerAccess(userId: string, pendingInvitation: string | undefined): Promise<boolean> {
    const result = await this.database.pool.query<{ authorized: boolean }>(
      `SELECT (
         EXISTS (SELECT 1 FROM customer_account_links WHERE user_id = $1 AND suspended_at IS NULL)
         OR EXISTS (
           SELECT 1 FROM customer_invitations i
           JOIN app_users u ON u.id = $1
           JOIN customers c ON c.id = i.customer_id AND c.workshop_id = i.workshop_id
           WHERE i.token_hash = $2 AND lower(i.recipient_email) = lower(u.email)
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
           JOIN app_users u ON u.id = $1
           JOIN customers c ON c.id = e.customer_id AND c.workshop_id = e.workshop_id
           WHERE e.token_hash = $2 AND lower(e.new_email) = lower(u.email)
             AND c.email IS NOT DISTINCT FROM e.previous_email
             AND e.expires_at > clock_timestamp() AND e.cancelled_at IS NULL AND e.verified_at IS NULL
             AND EXISTS (SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = e.workshop_id
               AND m.user_id = e.requested_by AND m.role IN ('owner', 'manager'))
         )
       ) AS authorized`,
      [userId, pendingInvitation ?? null],
    );
    return result.rows[0].authorized;
  }

  async isPortalSessionCurrent(userId: string, authenticatedUntil: number): Promise<boolean> {
    const result = await this.database.pool.query<{ current: boolean }>(
      `SELECT $2::bigint - $3::bigint > portal_sessions_revoked_at_ms AS current FROM app_users WHERE id = $1`,
      [userId, authenticatedUntil, SESSION_DURATION_MS],
    );
    return result.rows[0]?.current === true;
  }
}

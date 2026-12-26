import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, Inject, Logger, Param, ParseUUIDPipe, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { SessionGuard } from '../auth/session.guard.js';
import { CONFIGURATION, type Configuration } from '../config.js';
import { Database } from '../database/database.js';
import { postgresTaggedDatabase } from '../database/tagged-database.js';
import { parsePage } from '../database/pagination.js';
import { CustomerEmailChangeError, CustomerEmailChangeService } from '../customers/customer-email-change.service.js';
import type { InvitationAudience } from '../public-requests/email-templates.js';
import { readMailConfig, ZohoMail } from '../public-requests/zoho-mail.js';
import { deliverInvitation } from './invitation-delivery.js';
import { InvitationListForbidden, InvitationListService, invitationListFilterSchema } from './invitation-list.service.js';
import { PlatformInvitationResendError, PlatformInvitationResendService } from './platform-invitation-resend.service.js';
import { EmployeeError, EmployeesService } from './employees.service.js';
import { AuditHistoryForbidden, AuditHistoryService } from './audit-history.service.js';
import {
  customerAcceptanceSchema, customerInvitationSchema, invitationEmailSchema,
  platformInvitationSchema, PlatformInviteKind, revokeCustomerInvitationsSchema, staffInvitationSchema, stageInvitationSchema,
  workshopAdministratorInvitationSchema, workshopSchema,
} from './invitation.schema.js';

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

@Controller()
export class WorkshopsController {
  private readonly logger = new Logger(WorkshopsController.name);

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(CONFIGURATION) private readonly config: Configuration,
  ) {}

  @Post('admin/invitations')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async inviteFirstAdministrator(@Req() request: Request, @Body() body: unknown) {
    this.requireOrigin(request);
    const parsed = platformInvitationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid invitation');
    const client = await this.database.pool.connect();
    let invitation: { link: string; expiresAt: Date };
    try {
      await client.query('BEGIN');
      const admin = await client.query('SELECT 1 FROM platform_administrators WHERE user_id = $1 FOR SHARE', [request.session.userId]);
      if (!admin.rowCount) throw new ForbiddenException('Platform administrator required');
      let workshopId: string | null = null;
      if (parsed.data.kind === PlatformInviteKind.CreateWorkshop) {
        const workshop = await client.query('INSERT INTO workshops (name) VALUES ($1) RETURNING id', [parsed.data.workshopName]);
        workshopId = workshop.rows[0].id;
      }

      invitation = await this.createInvitation(client, parsed.data.email, workshopId, request.session.userId!, true);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return this.deliver(invitation, parsed.data.kind === PlatformInviteKind.CreateWorkshop ? 'owner' : 'creator');
  }

  @Get('admin/invitations')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  async platformInvitations(@Req() request: Request, @Query('status') status: unknown,
    @Query('page') page: unknown, @Query('pageSize') pageSize: unknown) {
    const filter = invitationListFilterSchema.safeParse({ status });
    if (!filter.success) throw new BadRequestException('Invalid invitation filters');
    const pagination = parsePage(page, pageSize);
    try {
      return await new InvitationListService(postgresTaggedDatabase(this.database.pool))
        .listPlatform(request.session.userId!, filter.data.status, pagination.page, pagination.pageSize);
    } catch (error) {
      if (error instanceof InvitationListForbidden) throw new ForbiddenException(error.message);
      throw error;
    }
  }

  @Post('admin/invitations/:invitationId/resend')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async resendPlatformInvitation(@Req() request: Request, @Param('invitationId', ParseUUIDPipe) invitationId: string,
    @Body() body: unknown) {
    this.requireOrigin(request);
    if (!customerAcceptanceSchema.safeParse(body).success) throw new BadRequestException('Invalid request');
    try {
      const db = postgresTaggedDatabase(this.database.pool);
      const { audience, ...invitation } = await new PlatformInvitationResendService(db, this.config.frontendOrigin)
        .resend(request.session.userId!, invitationId);
      return this.deliver(invitation, audience);
    } catch (error) {
      if (error instanceof PlatformInvitationResendError) {
        if (error.status === 403) throw new ForbiddenException(error.message);
        throw new ConflictException(error.message);
      }
      throw error;
    }
  }

  @Post('workshops/:workshopId/administrator-invitations')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async inviteAdministrator(
    @Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string, @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    const parsed = workshopAdministratorInvitationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid invitation');
    return this.inviteWorkshopMember(request.session.userId!, workshopId, parsed.data.email, 'owner', parsed.data.resend);
  }

  @Post('workshops/:workshopId/staff-invitations')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async inviteStaff(
    @Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string, @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    const parsed = staffInvitationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid invitation');
    return this.inviteWorkshopMember(request.session.userId!, workshopId, parsed.data.email, 'staff', parsed.data.resend);
  }

  private async inviteWorkshopMember(userId: string, workshopId: string, email: string, role: 'owner' | 'staff', resend = false) {
    const client = await this.database.pool.connect();
    let invitation: { link: string; expiresAt: Date };
    try {
      await client.query('BEGIN');
      const membership = await client.query(
        "SELECT 1 FROM workshop_memberships WHERE workshop_id = $1 AND user_id = $2 AND role = 'owner'",
        [workshopId, userId],
      );
      if (!membership.rowCount) throw new ForbiddenException('Workshop administrator required');
      await client.query('SELECT id FROM workshops WHERE id=$1 FOR UPDATE', [workshopId]);
      const currentMembership = await client.query(
        "SELECT 1 FROM workshop_memberships WHERE workshop_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE",
        [workshopId, userId],
      );
      if (!currentMembership.rowCount) throw new ForbiddenException('Workshop administrator required');
      if (resend) {
        await client.query(
          `UPDATE administrator_invitations SET expires_at=statement_timestamp(), revoked_at=statement_timestamp(), revoked_by=$3
           WHERE workshop_id=$1 AND lower(recipient_email)=lower($2) AND accepted_at IS NULL
             AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
          [workshopId, email, userId],
        );
      }
      await this.requireAdministratorCapacity(client, workshopId, null);
      invitation = await this.createInvitation(client, email, workshopId, userId, false, role);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return this.deliver(invitation, role);
  }

  @Get('workshops/:workshopId/employees')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  async employees(@Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Query('page') page: unknown, @Query('pageSize') pageSize: unknown) {
    const pagination = parsePage(page, pageSize);
    try {
      return await new EmployeesService(postgresTaggedDatabase(this.database.pool))
        .list(workshopId, request.session.userId!, pagination.page, pagination.pageSize);
    } catch (error) { return this.employeeError(error); }
  }

  @Get('workshops/:workshopId/audit-events')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  async auditEvents(@Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Query('page') page: unknown, @Query('pageSize') pageSize: unknown) {
    const pagination = parsePage(page, pageSize);
    try {
      return await new AuditHistoryService(postgresTaggedDatabase(this.database.pool))
        .list(workshopId, request.session.userId!, pagination.page, pagination.pageSize);
    } catch (error) {
      if (error instanceof AuditHistoryForbidden) throw new ForbiddenException(error.message);
      throw error;
    }
  }

  @Get('workshops/:workshopId/invitations')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  async invitations(@Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Query('kind') kind: unknown, @Query('status') status: unknown,
    @Query('page') page: unknown, @Query('pageSize') pageSize: unknown) {
    const filter = invitationListFilterSchema.safeParse({ kind, status });
    if (!filter.success) throw new BadRequestException('Invalid invitation filters');
    const pagination = parsePage(page, pageSize);
    try {
      return await new InvitationListService(postgresTaggedDatabase(this.database.pool))
        .list(workshopId, request.session.userId!, filter.data, pagination.page, pagination.pageSize);
    } catch (error) {
      if (error instanceof InvitationListForbidden) throw new ForbiddenException(error.message);
      throw error;
    }
  }

  @Post('workshops/:workshopId/employees/:employeeId/remove')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async removeEmployee(@Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('employeeId', ParseUUIDPipe) employeeId: string, @Body() body: unknown) {
    this.requireOrigin(request);
    if (!customerAcceptanceSchema.safeParse(body).success) throw new BadRequestException('Invalid request');
    try {
      return await new EmployeesService(postgresTaggedDatabase(this.database.pool))
        .remove(workshopId, request.session.userId!, employeeId);
    } catch (error) { return this.employeeError(error); }
  }

  private employeeError(error: unknown): never {
    if (error instanceof EmployeeError) {
      if (error.status === 403) throw new ForbiddenException(error.message);
      throw new ConflictException(error.message);
    }
    throw error;
  }

  @Post('workshops/:workshopId/customer-invitations')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async inviteCustomer(
    @Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string, @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    const parsed = customerInvitationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid invitation');
    const client = await this.database.pool.connect();
    let invitation: { link: string; expiresAt: Date };
    try {
      await client.query('BEGIN');
      const membership = await client.query(
        `SELECT 1 FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2 AND role IN ('owner','manager')`,
        [workshopId, request.session.userId],
      );
      if (!membership.rowCount) throw new ForbiddenException('Customer unavailable');
      await client.query('SELECT id FROM workshops WHERE id=$1 FOR UPDATE', [workshopId]);
      const currentMembership = await client.query(
        `SELECT 1 FROM workshop_memberships WHERE workshop_id=$1 AND user_id=$2 AND role IN ('owner','manager') FOR SHARE`,
        [workshopId, request.session.userId],
      );
      if (!currentMembership.rowCount) throw new ForbiddenException('Customer unavailable');
      const customer = await client.query<{ email: string | null }>(
        'SELECT email FROM customers WHERE id=$1 AND workshop_id=$2 FOR UPDATE',
        [parsed.data.customerId, workshopId],
      );
      if (!customer.rowCount) throw new ForbiddenException('Customer unavailable');
      const email = invitationEmailSchema.safeParse(customer.rows[0].email);
      if (!email.success) throw new BadRequestException('Customer must have a valid email');
      const linked = await client.query('SELECT 1 FROM customer_account_links WHERE customer_id=$1', [parsed.data.customerId]);
      if (linked.rowCount) throw new ConflictException('Customer already linked');
      const emailChange = await client.query(
        `SELECT 1 FROM customer_email_changes WHERE customer_id = $1 AND workshop_id = $2
         AND cancelled_at IS NULL AND verified_at IS NULL`, [parsed.data.customerId, workshopId],
      );
      if (emailChange.rowCount) throw new ConflictException('Customer email verification pending');
      if (parsed.data.resend) {
        await client.query(
          `UPDATE customer_invitations SET revoked_at=clock_timestamp(), revoked_by=$3
           WHERE customer_id=$1 AND workshop_id=$2 AND accepted_at IS NULL AND revoked_at IS NULL
             AND expires_at > clock_timestamp()`,
          [parsed.data.customerId, workshopId, request.session.userId],
        );
      }
      const token = randomBytes(32).toString('base64url');
      const result = await client.query<{ expiresAt: Date }>(
        `INSERT INTO customer_invitations (token_hash, recipient_email, workshop_id, customer_id, created_by, expires_at)
         SELECT $1, $2, $3, $4, $5, now() + (ttl_hours * interval '1 hour')
         FROM administrator_invitation_policy WHERE id = true RETURNING expires_at AS "expiresAt"`,
        [hashToken(token), email.data, workshopId, parsed.data.customerId, request.session.userId],
      );
      if (!result.rowCount) throw new Error('Invitation policy is missing');
      invitation = { link: `${this.config.frontendOrigin}/invitacion#${token}`, expiresAt: result.rows[0].expiresAt };
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return this.deliver(invitation, 'customer');
  }

  @Get('workshops/:workshopId/customers/:customerId/customer-invitations')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  async customerInvitationStatus(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('customerId', ParseUUIDPipe) customerId: string,
  ) {
    const result = await this.database.pool.query<{ pendingCount: number }>(
      `SELECT count(i.id)::int AS "pendingCount"
       FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
       LEFT JOIN customer_invitations i ON i.customer_id = c.id AND i.workshop_id = c.workshop_id
         AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
       WHERE c.id = $1 AND c.workshop_id = $2 AND m.user_id = $3 AND m.role IN ('owner', 'manager')
       GROUP BY c.id`,
      [customerId, workshopId, request.session.userId],
    );
    if (!result.rowCount) throw new ForbiddenException('Customer unavailable');
    return result.rows[0];
  }

  @Get('workshops/:workshopId/customers/:customerId/portal-access')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  async customerPortalAccess(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('customerId', ParseUUIDPipe) customerId: string,
  ) {
    const result = await this.database.pool.query<{ status: string }>(
      `SELECT CASE WHEN l.customer_id IS NULL THEN 'NOT_LINKED'
              WHEN l.suspended_at IS NULL THEN 'ACTIVE' ELSE 'SUSPENDED' END AS status
       FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
       LEFT JOIN customer_account_links l ON l.customer_id = c.id AND l.workshop_id = c.workshop_id
       WHERE c.id = $1 AND c.workshop_id = $2 AND m.user_id = $3 AND m.role = 'owner'`,
      [customerId, workshopId, request.session.userId],
    );
    if (!result.rowCount) throw new ForbiddenException('Customer unavailable');
    return result.rows[0];
  }

  @Post('workshops/:workshopId/customers/:customerId/portal-access/:action')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async changeCustomerPortalAccess(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('action') action: string,
    @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    if ((action !== 'suspend' && action !== 'reactivate') || !revokeCustomerInvitationsSchema.safeParse(body).success) {
      throw new BadRequestException('Invalid request');
    }
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      const membership = await client.query(
        `SELECT 1 FROM workshop_memberships WHERE workshop_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE`,
        [workshopId, request.session.userId],
      );
      if (!membership.rowCount) throw new ForbiddenException('Workshop owner required');
      const link = await client.query<{ user_id: string; suspended_at: Date | null; suspension_reason: string | null }>(
        `SELECT user_id, suspended_at, suspension_reason FROM customer_account_links
         WHERE workshop_id = $1 AND customer_id = $2 FOR UPDATE`,
        [workshopId, customerId],
      );
      if (!link.rowCount) throw new ForbiddenException('Customer link unavailable');
      const current = link.rows[0];
      if (action === 'reactivate') {
        const identity = await client.query<{ email_matches: boolean }>(
          `SELECT lower(c.email) = lower(u.email) AS email_matches FROM customers c JOIN app_users u ON u.id = $3
           WHERE c.id = $1 AND c.workshop_id = $2 FOR SHARE OF c, u`, [customerId, workshopId, current.user_id],
        );
        if (!identity.rows[0]?.email_matches || current.suspension_reason === 'email_change') {
          throw new ConflictException('Customer email requires verification');
        }
      }
      const change = action === 'suspend' ? current.suspended_at === null : current.suspended_at !== null;
      if (change) {
        await client.query(
          `UPDATE customer_account_links SET suspended_at = CASE WHEN $3 THEN now() ELSE NULL END,
           suspended_by = CASE WHEN $3 THEN $4::uuid ELSE NULL END,
           suspension_reason = CASE WHEN $3 THEN 'manual' ELSE NULL END WHERE workshop_id = $1 AND customer_id = $2`,
          [workshopId, customerId, action === 'suspend', request.session.userId],
        );
        await client.query(
          `INSERT INTO customer_portal_access_events (workshop_id, customer_id, actor_id, action)
           VALUES ($1, $2, $3, $4)`, [workshopId, customerId, request.session.userId,
            action === 'suspend' ? 'suspended' : 'reactivated'],
        );
      }
      if (action === 'suspend') {
        await client.query(
          `UPDATE app_users SET portal_sessions_revoked_at_ms =
           GREATEST(portal_sessions_revoked_at_ms, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint)
           WHERE id = $1`, [current.user_id],
        );
        await client.query(
          `DELETE FROM sessions WHERE sess->>'userId' = $1 AND sess->>'authDestination' = 'client_portal'`,
          [current.user_id],
        );
      }
      await client.query('COMMIT');
      return { status: action === 'suspend' ? 'SUSPENDED' : 'ACTIVE' };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  @Post('workshops/:workshopId/customers/:customerId/customer-invitations/revoke')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async revokeCustomerInvitations(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    if (!revokeCustomerInvitationsSchema.safeParse(body).success) throw new BadRequestException('Invalid request');
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      const membership = await client.query(
        `SELECT 1 FROM customers c JOIN workshop_memberships m ON m.workshop_id = c.workshop_id
         WHERE c.id = $1 AND c.workshop_id = $2 AND m.user_id = $3 AND m.role IN ('owner', 'manager')
         FOR SHARE OF m`, [customerId, workshopId, request.session.userId],
      );
      if (!membership.rowCount) throw new ForbiddenException('Customer unavailable');
      const revoked = await client.query(
        `UPDATE customer_invitations SET revoked_at = now(), revoked_by = $3
         WHERE customer_id = $1 AND workshop_id = $2 AND accepted_at IS NULL
           AND revoked_at IS NULL AND expires_at > now() RETURNING id`,
        [customerId, workshopId, request.session.userId],
      );
      await client.query('COMMIT');
      return { revoked: revoked.rowCount };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  @Post('invitations/stage')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async stage(@Req() request: Request, @Body() body: unknown) {
    this.requireOrigin(request);
    const parsed = stageInvitationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid invitation');
    const hash = hashToken(parsed.data.token);
    const invitation = await this.database.pool.query(
      `SELECT 'administrator' AS kind FROM administrator_invitations WHERE token_hash = $1 AND expires_at > now()
       UNION ALL SELECT 'customer' AS kind FROM customer_invitations
       WHERE token_hash = $1 AND expires_at > now() AND accepted_at IS NULL AND revoked_at IS NULL AND customer_id IS NOT NULL
       UNION ALL SELECT 'customer' AS kind FROM customer_email_changes
       WHERE token_hash = $1 AND expires_at > clock_timestamp() AND verified_at IS NULL AND cancelled_at IS NULL`,
      [hash],
    );
    if (!invitation.rowCount) throw new BadRequestException('Invitation unavailable');
    request.session.pendingInvitation = hash;
    await new Promise<void>((resolve, reject) => request.session.save((error) => error ? reject(error) : resolve()));
    return { staged: true, kind: invitation.rows[0].kind as 'administrator' | 'customer' };
  }

  @Get('invitations/pending')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  async pending(@Req() request: Request) {
    const result = await this.database.pool.query(
      `SELECT i.kind, i.role, w.name AS "workshopName", i.expires_at AS "expiresAt"
       FROM administrator_invitations i JOIN app_users u ON u.id = $2
       LEFT JOIN workshops w ON w.id = i.workshop_id
       WHERE i.token_hash = $1 AND lower(i.recipient_email) = lower(u.email)
         AND i.expires_at > now() AND (i.accepted_at IS NULL OR i.accepted_by = u.id)`,
      [request.session.pendingInvitation ?? null, request.session.userId],
    );
    if (result.rowCount) return result.rows[0];
    const customer = await this.database.pool.query(
      `SELECT 'customer' AS kind, w.name AS "workshopName", i.expires_at AS "expiresAt",
              i.workshop_id AS "workshopId",
              EXISTS (SELECT 1 FROM customer_account_links l
                      WHERE l.customer_id = i.customer_id AND l.workshop_id = i.workshop_id AND l.user_id = u.id) AS "alreadyLinked"
       FROM customer_invitations i JOIN app_users u ON u.id = $2
       JOIN customers c ON c.id = i.customer_id AND c.workshop_id = i.workshop_id
       JOIN workshops w ON w.id = i.workshop_id
       WHERE i.token_hash = $1 AND lower(i.recipient_email) = lower(u.email)
         AND lower(c.email) = lower(i.recipient_email)
         AND i.expires_at > now() AND i.accepted_at IS NULL AND i.revoked_at IS NULL
         AND EXISTS (
           SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = i.workshop_id
           AND m.user_id = i.created_by AND m.role IN ('owner', 'manager'))`,
      [request.session.pendingInvitation ?? null, request.session.userId],
    );
    if (!customer.rowCount) {
      const emailChange = await this.database.pool.query(
        `SELECT 'customer_email_change' AS kind, w.name AS "workshopName", e.expires_at AS "expiresAt"
         FROM customer_email_changes e JOIN app_users u ON u.id = $2
         JOIN customers c ON c.id = e.customer_id AND c.workshop_id = e.workshop_id
         JOIN workshops w ON w.id = e.workshop_id
         WHERE e.token_hash = $1 AND lower(e.new_email) = lower(u.email)
           AND c.email IS NOT DISTINCT FROM e.previous_email
           AND e.expires_at > clock_timestamp() AND e.cancelled_at IS NULL AND e.verified_at IS NULL
           AND EXISTS (SELECT 1 FROM workshop_memberships m WHERE m.workshop_id = e.workshop_id
             AND m.user_id = e.requested_by AND m.role IN ('owner', 'manager'))`,
        [request.session.pendingInvitation ?? null, request.session.userId],
      );
      if (!emailChange.rowCount) throw new ForbiddenException('Invitation unavailable for this account');
      return emailChange.rows[0];
    }
    return { kind: 'customer', workshopName: customer.rows[0].workshopName,
      expiresAt: customer.rows[0].expiresAt, alreadyLinked: customer.rows[0].alreadyLinked };
  }

  @Post('invitations/accept')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  async accept(@Req() request: Request, @Body() body: unknown) {
    this.requireOrigin(request);
    const emailChange = await this.database.pool.query(
      'SELECT 1 FROM customer_email_changes WHERE token_hash = $1', [request.session.pendingInvitation ?? null],
    );
    if (emailChange.rowCount) {
      if (!customerAcceptanceSchema.safeParse(body).success) throw new BadRequestException('Invalid request');
      try {
        const result = await new CustomerEmailChangeService(postgresTaggedDatabase(this.database.pool))
          .complete(request.session.pendingInvitation ?? null, request.session.userId!);
        delete request.session.pendingInvitation;
        await new Promise<void>((resolve, reject) => request.session.save((error) => error ? reject(error) : resolve()));
        return result;
      } catch (error) {
        if (error instanceof CustomerEmailChangeError) {
          if (error.status === 403) throw new ForbiddenException(error.message);
          throw new ConflictException(error.message);
        }
        throw error;
      }
    }
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      const targets = await client.query<{ id: string; workshop_id: string | null }>(
        `SELECT i.id, i.workshop_id FROM administrator_invitations i JOIN app_users u ON u.id = $2
         WHERE i.token_hash = $1 AND lower(i.recipient_email) = lower(u.email) AND i.expires_at > clock_timestamp()`,
        [request.session.pendingInvitation ?? null, request.session.userId],
      );
      if (targets.rows[0]?.workshop_id) {
        await client.query('SELECT id FROM workshops WHERE id = $1 FOR UPDATE', [targets.rows[0].workshop_id]);
      }
      const result = await client.query(
        `SELECT i.id, i.kind, i.workshop_id, i.role, i.accepted_by, i.issued_by_platform, i.created_by
         FROM administrator_invitations i JOIN app_users u ON u.id = $2
         WHERE i.token_hash = $1 AND lower(i.recipient_email) = lower(u.email)
           AND i.id = $3 AND i.workshop_id IS NOT DISTINCT FROM $4::uuid AND i.expires_at > clock_timestamp()
         FOR UPDATE OF i`,
        [request.session.pendingInvitation ?? null, request.session.userId,
          targets.rows[0]?.id ?? null, targets.rows[0]?.workshop_id ?? null],
      );
      if (!result.rowCount) {
        const accepted = await this.acceptCustomer(client, request, body);
        await client.query('COMMIT');
        delete request.session.pendingInvitation;
        await new Promise<void>((resolve, reject) => request.session.save((error) => error ? reject(error) : resolve()));
        return accepted;
      }
      const invitation = result.rows[0] as {
        id: string; kind: string; workshop_id: string | null; role: string | null;
        accepted_by: string | null; issued_by_platform: boolean; created_by: string;
      };
      if (invitation.accepted_by && invitation.accepted_by !== request.session.userId) {
        throw new ForbiddenException('Invitation unavailable for this account');
      }

      if (!invitation.accepted_by) {
        const issuer = invitation.issued_by_platform
          ? await client.query('SELECT 1 FROM platform_administrators WHERE user_id = $1 FOR SHARE', [invitation.created_by])
          : await client.query(
            "SELECT 1 FROM workshop_memberships WHERE workshop_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE",
            [invitation.workshop_id, invitation.created_by],
          );
        if (!issuer.rowCount) throw new ForbiddenException('Invitation is no longer authorized');
        if (invitation.kind === 'workshop_creator') {
          await client.query('INSERT INTO workshop_creation_grants (user_id, invitation_id) VALUES ($1, $2)',
            [request.session.userId, invitation.id]);
        } else {
          const access = await client.query<{ allowed: boolean }>(
            'SELECT workshop_invitation_can_accept($1::uuid, $2::boolean) AS allowed',
            [invitation.workshop_id, invitation.issued_by_platform && invitation.role === 'owner'],
          );
          if (!access.rows[0]?.allowed) throw new ConflictException('Subscription is expired or read-only');
          await this.requireAdministratorCapacity(client, invitation.workshop_id!, request.session.userId!);
          if (invitation.role === 'staff') {
            const existing = await client.query<{ role: string }>(
              'SELECT role FROM workshop_memberships WHERE workshop_id = $1 AND user_id = $2 FOR UPDATE',
              [invitation.workshop_id, request.session.userId],
            );
            if (existing.rowCount && existing.rows[0].role !== 'staff') {
              throw new ConflictException('Existing membership has another role');
            }
          }
          await client.query(
            `INSERT INTO workshop_memberships (workshop_id, user_id, role) VALUES ($1, $2, $3)
             ON CONFLICT (workshop_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
            [invitation.workshop_id, request.session.userId, invitation.role],
          );
          if (invitation.role === 'staff') {
            await client.query(
              `INSERT INTO workshop_employees (workshop_id, user_id) VALUES ($1, $2)
               ON CONFLICT (workshop_id, user_id) DO NOTHING`,
              [invitation.workshop_id, request.session.userId],
            );
            await client.query(
              `INSERT INTO workshop_employee_access_events (workshop_id, user_id, actor_id, action)
               VALUES ($1, $2, $3, 'granted')`,
              [invitation.workshop_id, request.session.userId, invitation.created_by],
            );
          }
        }
        await client.query('UPDATE administrator_invitations SET accepted_at = now(), accepted_by = $2 WHERE id = $1',
          [invitation.id, request.session.userId]);
      }
      await client.query('COMMIT');
      delete request.session.pendingInvitation;
      await new Promise<void>((resolve, reject) => request.session.save((error) => error ? reject(error) : resolve()));
      return { kind: invitation.kind, workshopId: invitation.workshop_id };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async acceptCustomer(client: PoolClient, request: Request, body: unknown) {
    const targets = await client.query<{
      id: string; workshop_id: string; created_by: string; customer_id: string;
    }>(
      `SELECT i.id, i.workshop_id, i.created_by, i.customer_id
       FROM customer_invitations i JOIN app_users u ON u.id = $2
       JOIN customers c ON c.id = i.customer_id AND c.workshop_id = i.workshop_id
       WHERE i.token_hash = $1 AND lower(i.recipient_email) = lower(u.email)
         AND lower(c.email) = lower(i.recipient_email)
         AND i.expires_at > clock_timestamp() AND i.accepted_at IS NULL AND i.revoked_at IS NULL`,
      [request.session.pendingInvitation ?? null, request.session.userId],
    );
    if (!targets.rowCount) throw new ForbiddenException('Invitation unavailable for this account');
    const target = targets.rows[0];
    if (!customerAcceptanceSchema.safeParse(body).success) throw new BadRequestException('Invalid customer selection');
    await client.query('SELECT id FROM workshops WHERE id = $1 FOR UPDATE', [target.workshop_id]);
    const access = await client.query<{ allowed: boolean }>(
      'SELECT workshop_invitation_can_accept($1::uuid, false) AS allowed', [target.workshop_id],
    );
    if (!access.rows[0]?.allowed) throw new ConflictException('Subscription is expired or read-only');
    const issuer = await client.query(
      `SELECT 1 FROM workshop_memberships WHERE workshop_id = $1 AND user_id = $2
       AND role IN ('owner', 'manager') FOR SHARE`, [target.workshop_id, target.created_by],
    );
    if (!issuer.rowCount) throw new ForbiddenException('Invitation is no longer authorized');
    await client.query('SELECT id FROM customers WHERE workshop_id = $1 AND id = $2 FOR UPDATE',
      [target.workshop_id, target.customer_id]);
    const result = await client.query<{
      id: string; workshop_id: string; created_by: string; customer_id: string;
    }>(
      `SELECT i.id, i.workshop_id, i.created_by, i.customer_id
       FROM customer_invitations i JOIN app_users u ON u.id = $2
       JOIN customers c ON c.id = i.customer_id AND c.workshop_id = i.workshop_id
       WHERE i.id = $3 AND i.token_hash = $1 AND i.workshop_id = $4 AND i.customer_id = $5
         AND i.created_by = $6 AND lower(i.recipient_email) = lower(u.email)
         AND lower(c.email) = lower(i.recipient_email) AND i.expires_at > clock_timestamp()
         AND i.accepted_at IS NULL AND i.revoked_at IS NULL FOR UPDATE OF i`,
      [request.session.pendingInvitation ?? null, request.session.userId, target.id, target.workshop_id,
        target.customer_id, target.created_by],
    );
    if (!result.rowCount) throw new ForbiddenException('Invitation unavailable for this account');
    const invitation = result.rows[0];
    const existing = await client.query(
      'SELECT customer_id FROM customer_account_links WHERE workshop_id = $1 AND user_id = $2',
      [invitation.workshop_id, request.session.userId],
    );
    if (existing.rowCount) throw new ConflictException('Account already linked to this workshop');
    const customer = await client.query(
      `SELECT c.id FROM customers c JOIN app_users u ON u.id = $3
       LEFT JOIN customer_account_links l ON l.customer_id = c.id
       WHERE c.workshop_id = $1 AND c.id = $2 AND lower(c.email) = lower(u.email)
         AND l.customer_id IS NULL FOR UPDATE OF c`,
      [invitation.workshop_id, invitation.customer_id, request.session.userId],
    );
    if (!customer.rowCount) throw new ForbiddenException('Customer record unavailable for this account');
    const customerId = invitation.customer_id;
    await client.query('INSERT INTO customer_account_links (customer_id, workshop_id, user_id) VALUES ($1, $2, $3)',
      [customerId, invitation.workshop_id, request.session.userId]);
    await client.query('UPDATE customer_invitations SET accepted_at = now(), accepted_by = $2, customer_id = $3 WHERE id = $1',
      [invitation.id, request.session.userId, customerId]);
    return { kind: 'customer', workshopId: invitation.workshop_id, customerId };
  }

  @Get('workshops/creation-permission')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  async creationPermission(@Req() request: Request) {
    const result = await this.database.pool.query(
      'SELECT 1 FROM workshop_creation_grants WHERE user_id = $1 AND used_at IS NULL LIMIT 1',
      [request.session.userId],
    );
    return { canCreate: Boolean(result.rowCount) };
  }

  @Post('workshops')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  async createWorkshop(@Req() request: Request, @Body() body: unknown) {
    this.requireOrigin(request);
    const parsed = workshopSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid workshop');
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      const grant = await client.query(
        `SELECT invitation_id FROM workshop_creation_grants WHERE user_id = $1 AND used_at IS NULL
         ORDER BY invitation_id LIMIT 1 FOR UPDATE`,
        [request.session.userId],
      );
      if (!grant.rowCount) throw new ForbiddenException('Workshop creation invitation required');
      const workshop = await client.query('INSERT INTO workshops (name) VALUES ($1) RETURNING id, name', [parsed.data.name]);
      await client.query("INSERT INTO workshop_memberships (workshop_id, user_id, role) VALUES ($1, $2, 'owner')",
        [workshop.rows[0].id, request.session.userId]);
      await client.query('UPDATE workshop_creation_grants SET used_at = now() WHERE user_id = $1 AND invitation_id = $2',
        [request.session.userId, grant.rows[0].invitation_id]);
      await client.query('COMMIT');
      return workshop.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private requireOrigin(request: Request): void {
    if (request.get('origin') !== this.config.frontendOrigin) throw new ForbiddenException('Invalid request origin');
  }

  private deliver(invitation: { link: string; expiresAt: Date }, audience: InvitationAudience) {
    const db = postgresTaggedDatabase(this.database.pool);
    return deliverInvitation(db, () => new ZohoMail(readMailConfig(process.env), db), invitation, audience,
      (message) => this.logger.warn(message));
  }

  private async requireAdministratorCapacity(client: PoolClient, workshopId: string, userId: string | null): Promise<void> {
    const result = await client.query<{ available: boolean }>(
      'SELECT workshop_has_administrator_capacity($1, $2) AS available',
      [workshopId, userId],
    );
    if (!result.rows[0].available) throw new ConflictException('Workshop administrator limit reached');
  }

  private async createInvitation(
    client: PoolClient, email: string, workshopId: string | null, issuer: string, platform: boolean,
    role: 'owner' | 'staff' = 'owner',
  ) {
    const token = randomBytes(32).toString('base64url');
    const policy = await client.query('SELECT ttl_hours FROM administrator_invitation_policy WHERE id = true');
    if (!policy.rowCount) throw new Error('Invitation policy is missing');
    const kind = workshopId ? 'workshop_member' : 'workshop_creator';
    const result = await client.query(
      `INSERT INTO administrator_invitations
       (token_hash, recipient_email, kind, workshop_id, role, created_by, issued_by_platform, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + ($8 * interval '1 hour'))
       RETURNING id, expires_at AS "expiresAt"`,
      [hashToken(token), email, kind, workshopId, workshopId ? role : null, issuer, platform, policy.rows[0].ttl_hours],
    );
    return { id: result.rows[0].id, link: `${this.config.frontendOrigin}/invitacion#${token}`, expiresAt: result.rows[0].expiresAt };
  }
}

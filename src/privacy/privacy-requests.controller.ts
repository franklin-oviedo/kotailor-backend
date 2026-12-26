import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, Inject,
  Param, ParseUUIDPipe, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { SessionGuard } from '../auth/session.guard.js';
import { CONFIGURATION, type Configuration } from '../config.js';
import { Database } from '../database/database.js';
import { parsePage } from '../database/pagination.js';
import { postgresTaggedDatabase } from '../database/tagged-database.js';
import {
  PrivacyRequestError, PrivacyRequestsService, privacyDecisionSchema, privacyHoldReleaseSchema, privacyHoldSchema,
  privacyIdentitySchema, privacyRequestSchema, privacyApprovalSchema, privacyConservationApprovalSchema,
  privacyAnonymizationSchema, privacySuppressionAttemptSchema,
} from './privacy-requests.service.js';

abstract class PrivacyControllerBase {
  constructor(protected readonly database: Database, protected readonly config: Configuration) {}

  protected service() { return new PrivacyRequestsService(postgresTaggedDatabase(this.database.pool)); }

  protected async handle<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (error instanceof PrivacyRequestError) {
        if (error.status === 403) throw new ForbiddenException(error.message);
        throw new ConflictException(error.message);
      }
      throw error;
    }
  }

  protected requestId(req: Request, body: unknown): string {
    this.requireOrigin(req);
    const parsed = privacyRequestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid privacy request');
    return parsed.data.requestId;
  }

  protected requireOrigin(req: Request): void {
    if (req.get('origin') !== this.config.frontendOrigin) throw new ForbiddenException('Invalid request origin');
  }
}

@Controller('workshops/:workshopId/customers/:customerId/deletion-requests')
@UseGuards(SessionGuard)
export class WorkshopPrivacyRequestsController extends PrivacyControllerBase {
  constructor(@Inject(Database) database: Database, @Inject(CONFIGURATION) config: Configuration) { super(database, config); }

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('customerId', ParseUUIDPipe) customer: string, @Query('page') page: unknown, @Query('pageSize') size: unknown) {
    const pagination = parsePage(page, size, 10);
    return this.handle(() => this.service().list(workshop, req.session.userId!, 'workshop', pagination.page, pagination.pageSize, customer));
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async create(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('customerId', ParseUUIDPipe) customer: string, @Body() body: unknown) {
    const requestId = this.requestId(req, body);
    return this.handle(() => this.service().create(workshop, req.session.userId!, 'workshop', requestId, customer));
  }
}

@Controller('client/workshops/:workshopId/deletion-requests')
@UseGuards(SessionGuard)
export class PortalPrivacyRequestsController extends PrivacyControllerBase {
  constructor(@Inject(Database) database: Database, @Inject(CONFIGURATION) config: Configuration) { super(database, config); }

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Query('page') page: unknown, @Query('pageSize') size: unknown) {
    const pagination = parsePage(page, size, 10);
    return this.handle(() => this.service().list(workshop, req.session.userId!, 'portal', pagination.page, pagination.pageSize));
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async create(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string, @Body() body: unknown) {
    const requestId = this.requestId(req, body);
    return this.handle(() => this.service().create(workshop, req.session.userId!, 'portal', requestId));
  }
}

@Controller('workshops/:workshopId/deletion-requests')
@UseGuards(SessionGuard)
export class WorkshopPrivacyQueueController extends PrivacyControllerBase {
  constructor(@Inject(Database) database: Database, @Inject(CONFIGURATION) config: Configuration) { super(database, config); }

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Query('page') page: unknown, @Query('pageSize') size: unknown) {
    const pagination = parsePage(page, size, 10);
    return this.handle(() => this.service().listWorkshop(workshop, req.session.userId!, pagination.page, pagination.pageSize));
  }

  @Get(':requestId/references')
  @Header('Cache-Control', 'no-store')
  async references(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('requestId', ParseUUIDPipe) request: string) {
    return this.handle(() => this.service().inspectReferences(workshop, req.session.userId!, request));
  }

  @Post(':requestId/review')
  @Header('Cache-Control', 'no-store')
  async review(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('requestId', ParseUUIDPipe) request: string) {
    this.requireOrigin(req);
    return this.handle(() => this.service().review(workshop, req.session.userId!, request, false));
  }

  @Post(':requestId/identity-attestation')
  @Header('Cache-Control', 'no-store')
  async attestIdentity(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('requestId', ParseUUIDPipe) request: string, @Body() body: unknown) {
    this.requireOrigin(req);
    if (!privacyIdentitySchema.safeParse(body).success) throw new BadRequestException('Identity confirmation required');
    return this.handle(() => this.service().review(workshop, req.session.userId!, request, true));
  }

  @Post(':requestId/decisions')
  @Header('Cache-Control', 'no-store')
  async decide(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('requestId', ParseUUIDPipe) request: string, @Body() body: unknown) {
    this.requireOrigin(req);
    const parsed = privacyDecisionSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid privacy decision');
    return this.handle(() => this.service().decide(workshop, req.session.userId!, request, parsed.data));
  }

  @Post(':requestId/approvals')
  @Header('Cache-Control', 'no-store')
  async approve(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('requestId', ParseUUIDPipe) request: string, @Body() body: unknown) {
    this.requireOrigin(req);
    const parsed = privacyApprovalSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid privacy approval');
    return this.handle(() => this.service().approve(workshop, req.session.userId!, request, parsed.data));
  }

  @Post(':requestId/conservation')
  @Header('Cache-Control', 'no-store')
  async conserve(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('requestId', ParseUUIDPipe) request: string, @Body() body: unknown) {
    this.requireOrigin(req);
    const parsed = privacyConservationApprovalSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid conservation approval');
    return this.handle(async () => {
      const matches = await this.service().inspectReferences(workshop, req.session.userId!, request);
      return this.service().conserve(workshop, matches.customerId, req.session.userId!, request, parsed.data);
    });
  }

  @Post(':requestId/anonymization')
  @Header('Cache-Control', 'no-store')
  async anonymize(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('requestId', ParseUUIDPipe) request: string, @Body() body: unknown) {
    this.requireOrigin(req);
    const parsed = privacyAnonymizationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid anonymization plan');
    return this.handle(async () => {
      const matches = await this.service().inspectReferences(workshop, req.session.userId!, request);
      return this.service().prepareAnonymization(workshop, matches.customerId, req.session.userId!, request, parsed.data);
    });
  }

  @Post(':requestId/suppression-attempt')
  @Header('Cache-Control', 'no-store')
  async suppress(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('requestId', ParseUUIDPipe) request: string, @Body() body: unknown) {
    this.requireOrigin(req);
    const parsed = privacySuppressionAttemptSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid suppression request');
    return this.handle(() => this.service().attemptSuppression(workshop, req.session.userId!, request, parsed.data));
  }
}

@Controller('workshops/:workshopId/customers/:customerId/privacy-holds')
@UseGuards(SessionGuard)
export class WorkshopPrivacyHoldsController extends PrivacyControllerBase {
  constructor(@Inject(Database) database: Database, @Inject(CONFIGURATION) config: Configuration) { super(database, config); }

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('customerId', ParseUUIDPipe) customer: string, @Query('page') page: unknown, @Query('pageSize') size: unknown) {
    const pagination = parsePage(page, size, 10);
    return this.handle(() => this.service().listHolds(workshop, customer, req.session.userId!, pagination.page, pagination.pageSize));
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  async create(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('customerId', ParseUUIDPipe) customer: string, @Body() body: unknown) {
    this.requireOrigin(req);
    const parsed = privacyHoldSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid privacy hold');
    return this.handle(() => this.service().createHold(workshop, customer, req.session.userId!, parsed.data));
  }

  @Post(':holdId/release')
  @Header('Cache-Control', 'no-store')
  async release(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('customerId', ParseUUIDPipe) customer: string, @Param('holdId', ParseUUIDPipe) hold: string, @Body() body: unknown) {
    this.requireOrigin(req);
    const parsed = privacyHoldReleaseSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid release reason');
    return this.handle(() => this.service().releaseHold(workshop, customer, req.session.userId!, hold, parsed.data.reason));
  }
}

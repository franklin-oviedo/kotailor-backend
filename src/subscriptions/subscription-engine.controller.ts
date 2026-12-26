import {
  BadRequestException, ConflictException, Controller, ForbiddenException, Get, Header, Inject, Param,
  ParseUUIDPipe, Post, Req, UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { SessionGuard } from '../auth/session.guard.js';
import { CONFIGURATION, type Configuration } from '../config.js';
import { Database } from '../database/database.js';
import { postgresTaggedDatabase } from '../database/tagged-database.js';
import {
  SubscriptionEngineError, SubscriptionEngineService, subscriptionManualActivationSchema,
  subscriptionOperationSchema,
} from './subscription-engine.service.js';

@Controller('workshops/:workshopId/subscription')
@UseGuards(SessionGuard)
export class SubscriptionEngineController {
  constructor(@Inject(Database) private readonly database: Database, @Inject(CONFIGURATION) private readonly config: Configuration) {}

  private service() { return new SubscriptionEngineService(postgresTaggedDatabase(this.database.pool)); }

  private requireOrigin(req: Request) {
    if (req.get('origin') !== this.config.frontendOrigin) throw new ForbiddenException('Invalid request origin');
  }

  private async handle<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); } catch (error) {
      if (error instanceof SubscriptionEngineError) {
        if (error.status === 403) throw new ForbiddenException(error.message);
        throw new ConflictException(error.message);
      }
      throw error;
    }
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string) {
    return this.handle(() => this.service().get(workshopId, req.session.userId!));
  }

  @Post('trial')
  @Header('Cache-Control', 'no-store')
  async trial(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string) {
    this.requireOrigin(req);
    const parsed = subscriptionOperationSchema.safeParse(req.body);
    if (!parsed.success) throw new BadRequestException('Invalid subscription operation');
    return this.handle(() => this.service().startTrial(workshopId, req.session.userId!, parsed.data.operationId));
  }

  @Post('activate')
  @Header('Cache-Control', 'no-store')
  async activate(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string) {
    this.requireOrigin(req);
    const parsed = subscriptionManualActivationSchema.safeParse(req.body);
    if (!parsed.success) throw new BadRequestException('Invalid activation');
    return this.handle(() => this.service().activate(workshopId, req.session.userId!, parsed.data));
  }

  @Post('expire')
  @Header('Cache-Control', 'no-store')
  async expire(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string) {
    this.requireOrigin(req);
    const parsed = subscriptionOperationSchema.safeParse(req.body);
    if (!parsed.success) throw new BadRequestException('Invalid subscription operation');
    return this.handle(() => this.service().expire(workshopId, req.session.userId!, parsed.data.operationId));
  }

  @Post('reactivate')
  @Header('Cache-Control', 'no-store')
  async reactivate(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string) {
    this.requireOrigin(req);
    const parsed = subscriptionOperationSchema.safeParse(req.body);
    if (!parsed.success) throw new BadRequestException('Invalid subscription operation');
    return this.handle(() => this.service().reactivate(workshopId, req.session.userId!, parsed.data.operationId));
  }
}

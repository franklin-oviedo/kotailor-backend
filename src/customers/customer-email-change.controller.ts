import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, Inject, Logger, Param,
  ParseUUIDPipe, Post, Req, UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { SessionGuard } from '../auth/session.guard.js';
import { CONFIGURATION, type Configuration } from '../config.js';
import { Database } from '../database/database.js';
import { postgresTaggedDatabase } from '../database/tagged-database.js';
import { readMailConfig, ZohoMail } from '../public-requests/zoho-mail.js';
import { customerEmailChangeSchema } from '../workshops/invitation.schema.js';
import { CustomerEmailChangeError, CustomerEmailChangeService } from './customer-email-change.service.js';
import { deliverCustomerEmailChange } from './customer-email-delivery.js';

@Controller('workshops/:workshopId/customers/:customerId/email-change')
@UseGuards(SessionGuard)
export class CustomerEmailChangeController {
  private readonly logger = new Logger(CustomerEmailChangeController.name);

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(CONFIGURATION) private readonly config: Configuration,
  ) {}

  private service(): CustomerEmailChangeService {
    return new CustomerEmailChangeService(postgresTaggedDatabase(this.database.pool));
  }

  private rethrow(error: unknown): never {
    if (error instanceof CustomerEmailChangeError) {
      if (error.status === 403) throw new ForbiddenException(error.message);
      throw new ConflictException(error.message);
    }
    throw error;
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async status(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('customerId', ParseUUIDPipe) customer: string) {
    try { return await this.service().status(workshop, customer, req.session.userId!); }
    catch (error) { return this.rethrow(error); }
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async request(@Req() req: Request, @Param('workshopId', ParseUUIDPipe) workshop: string,
    @Param('customerId', ParseUUIDPipe) customer: string, @Body() body: unknown) {
    if (req.get('origin') !== this.config.frontendOrigin) throw new ForbiddenException('Invalid request origin');
    const parsed = customerEmailChangeSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid email change');
    const db = postgresTaggedDatabase(this.database.pool);
    const service = new CustomerEmailChangeService(db);
    try {
      const requested = await service.request(workshop, customer, req.session.userId!, parsed.data.newEmail);
      const delivery = await deliverCustomerEmailChange(
        service, () => new ZohoMail(readMailConfig(process.env), db), requested, parsed.data.newEmail,
        this.config.frontendOrigin, (message) => this.logger.warn(message),
      );
      return { status: 'pending', expiresAt: requested.expiresAt, ...delivery };
    } catch (error) { return this.rethrow(error); }
  }
}

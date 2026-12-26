import { Controller, Get, Header, Inject, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Database } from '../database/database.js';
import { postgresTaggedDatabase } from '../database/tagged-database.js';
import { SubscriptionPlansService } from './subscription-plans.service.js';

@Controller('subscription-plans')
export class SubscriptionPlansController {
  private readonly logger = new Logger(SubscriptionPlansController.name);
  constructor(@Inject(Database) private readonly database: Database) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list() {
    try { return await new SubscriptionPlansService(postgresTaggedDatabase(this.database.pool)).list(); }
    catch (error) {
      this.logger.error('Subscription plan catalog failed', error instanceof Error ? error.name : 'UnknownError');
      throw new ServiceUnavailableException('Subscription plans unavailable');
    }
  }
}

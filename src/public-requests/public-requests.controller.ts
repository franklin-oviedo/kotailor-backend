import {
  BadRequestException, Body, Controller, ForbiddenException, Header, HttpStatus, Inject, Logger, Post, Req, Res, ServiceUnavailableException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { CONFIGURATION, type Configuration } from '../config.js';
import { Database } from '../database/database.js';
import { postgresTaggedDatabase } from '../database/tagged-database.js';
import { publicRequestSchema } from './schema.js';
import { describeMailFailure, readMailConfig, ZohoMail } from './zoho-mail.js';

@Controller('public/requests')
export class PublicRequestsController {
  private readonly logger = new Logger(PublicRequestsController.name);

  constructor(
    @Inject(CONFIGURATION) private readonly config: Configuration,
    @Inject(Database) private readonly database: Database,
  ) {}

  @Post()
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async submit(@Req() request: Request, @Res({ passthrough: true }) response: Response, @Body() body: unknown) {
    if (request.get('origin') !== this.config.frontendOrigin) throw new ForbiddenException('Invalid request origin');
    const parsed = publicRequestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid request');
    const database = postgresTaggedDatabase(this.database.pool);
    try {
      const { confirmationSent } = await new ZohoMail(readMailConfig(process.env), database).send(parsed.data);
      if (!confirmationSent) {
        this.logger.warn('Public request confirmation delivery could not be verified');
        response.status(HttpStatus.ACCEPTED);
      }
      return { sent: true, confirmationSent };
    } catch (error) {
      this.logger.error(`Public request delivery failed: ${describeMailFailure(error)}`);
      throw new ServiceUnavailableException('Unable to confirm request delivery');
    }
  }
}

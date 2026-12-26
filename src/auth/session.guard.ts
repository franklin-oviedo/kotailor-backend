import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
  ConflictException,
} from '@nestjs/common';
import type { Request } from 'express';
import { IdentityRepository } from './identity.repository.js';
import { AuthDestination } from './auth.types.js';
import { isPrivacyReviewWrite } from '../subscriptions/subscription-write-policy.js';

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(@Inject(IdentityRepository) private readonly identities: IdentityRepository) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    if (
      !request.session.userId ||
      !request.session.authenticatedUntil ||
      request.session.authenticatedUntil <= Date.now()
    ) {
      throw new UnauthorizedException('Sign in with Google to continue');
    }
    const authorized = request.session.authDestination === AuthDestination.ClientPortal
      ? await this.identities.hasCustomerAccess(request.session.userId, request.session.pendingInvitation)
        && await this.identities.isPortalSessionCurrent(request.session.userId, request.session.authenticatedUntil)
      : await this.identities.hasWorkshopAccess(request.session.userId, request.session.pendingInvitation);
    if (!authorized) {
      await new Promise<void>((resolve, reject) =>
        request.session.destroy((error) => error ? reject(error) : resolve()),
      );
      throw new UnauthorizedException('no_workshop');
    }
    const workshopId = request.params?.workshopId as string | undefined;
    const subscriptionControl = request.path?.includes('/subscription/');
    if (workshopId && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) && !subscriptionControl
      && !isPrivacyReviewWrite(request.method, request.path)) {
      const writable = await this.identities.isWorkshopWritable(workshopId);
      if (!writable) throw new ConflictException('Subscription is expired or read-only');
    }
    return true;
  }
}

import { describeMailFailure, type ZohoMail } from '../public-requests/zoho-mail.js';
import { CustomerEmailChangeService, type DeliveryStatus } from './customer-email-change.service.js';

type Request = {
  id: string;
  token: string;
  previousEmail: string | null;
  workshopName: string;
};

export async function deliverCustomerEmailChange(
  service: CustomerEmailChangeService,
  createMail: () => ZohoMail,
  request: Request,
  newEmail: string,
  frontendOrigin: string,
  logFailure: (message: string) => void,
): Promise<{ verificationDelivery: DeliveryStatus; previousNotification: DeliveryStatus }> {
  let verificationDelivery: DeliveryStatus = 'not_confirmed';
  try {
    await createMail().sendCustomerEmailVerification(
      newEmail, request.workshopName, `${frontendOrigin}/invitacion#${request.token}`,
    );
    verificationDelivery = 'accepted';
  } catch (error) {
    logFailure(`Customer email verification delivery could not be confirmed: ${describeMailFailure(error)}`);
  }
  await service.recordDelivery(request.id, 'verification', verificationDelivery);

  let previousNotification: DeliveryStatus = request.previousEmail ? 'not_confirmed' : 'not_required';
  if (request.previousEmail) {
    try {
      await createMail().sendCustomerEmailChangeNotice(request.previousEmail, request.workshopName);
      previousNotification = 'accepted';
    } catch (error) {
      logFailure(`Previous email notification could not be confirmed: ${describeMailFailure(error)}`);
    }
    await service.recordDelivery(request.id, 'previous', previousNotification);
  }
  return { verificationDelivery, previousNotification };
}

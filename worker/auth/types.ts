export const SESSION_COOKIE = 'kotailor.sid';
export const SESSION_DURATION_MS = 8 * 60 * 60 * 1000;
export const OAUTH_DURATION_MS = 5 * 60 * 1000;

export type Destination = 'workshop' | 'client_portal';
export type OAuthFlow = { state: string; nonce: string; verifier: string; expiresAt: number };
export type Identity = { subject: string; email: string; name: string };
export type User = { id: string; email: string; name: string };
export type Membership = { id: string; name: string; role: string };
export type SessionData = {
  cookie?: Record<string, unknown>;
  oauth?: OAuthFlow;
  authDestination?: Destination;
  pendingInvitation?: string;
  userId?: string;
  authenticatedUntil?: number;
};

export interface AuthStore {
  getSession(sid: string): Promise<SessionData | undefined>;
  consumeOAuth(sid: string): Promise<SessionData | undefined>;
  replaceSession(oldSid: string | undefined, sid: string, data: SessionData, expiresAt: number, requireOld: boolean): Promise<boolean>;
  destroySession(sid: string): Promise<void>;
  signIn(identity: Identity): Promise<User>;
  findUser(id: string): Promise<User | undefined>;
  memberships(id: string): Promise<Membership[]>;
  isPlatformAdministrator(id: string): Promise<boolean>;
  canCreateWorkshop(id: string): Promise<boolean>;
  hasWorkshopAccess(id: string, pendingInvitation: string | undefined): Promise<boolean>;
  hasCustomerAccess(id: string, pendingInvitation: string | undefined): Promise<boolean>;
  close(): Promise<void>;
}

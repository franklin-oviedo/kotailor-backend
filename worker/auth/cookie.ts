import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export function newSessionId(): string {
  return randomBytes(24).toString('base64url');
}

export function signSessionId(sid: string, secret: string): string {
  return `s:${sid}.${createHmac('sha256', secret).update(sid).digest('base64').replace(/=+$/, '')}`;
}

export function readSessionId(cookie: string | undefined, secret: string): string | undefined {
  if (!cookie?.startsWith('s:')) return undefined;
  const separator = cookie.lastIndexOf('.');
  if (separator <= 2) return undefined;
  const sid = cookie.slice(2, separator);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sid)) return undefined;
  const expected = Buffer.from(signSessionId(sid, secret));
  const supplied = Buffer.from(cookie);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied) ? sid : undefined;
}

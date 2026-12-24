/**
 * The token on the link to the webapp's "This isn't my account" page
 * (`/lti/report`): an HMAC of the launch session the link was made for
 * (`ConfinedSessionInfo.launchId`, the same for a launch session and its
 * frame copy), under the auth secret and a label of its own. Only a page
 * this deployment served to that session carries it, so the page refuses to
 * open from a link anyone else could build or frame. It is no credential:
 * the page still needs that session, and acting still needs its own post.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

import { AUTH_SECRET } from '../secret.ts';

const LABEL = 'lti-report:';

const mac = (launchId: string) =>
  createHmac('sha256', AUTH_SECRET).update(`${LABEL}${launchId}`).digest();

/** The report link's token for the launch session `launchId`. */
export function reportToken(launchId: string): string {
  return mac(launchId).toString('base64url');
}

/** Whether `token` is the report link's token for the launch session `launchId`. */
export function reportTokenValid(launchId: string, token: string | null | undefined): boolean {
  if (!token || token.length > 64 || !/^[A-Za-z0-9_-]+$/.test(token)) return false;
  const given = Buffer.from(token, 'base64url');
  const expected = mac(launchId);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

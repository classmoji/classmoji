/**
 * LTI Deep Linking: an instructor in the LMS picks Classmoji pages and quizzes
 * of the class their course is linked to, and the LMS gets them back as
 * resource links.
 *
 *  - `deepLinkTarget`: where a verified deep linking request may lead. Its
 *    install proven, approved and enabled; its course linked to a class
 *    (approved, not disabled, through that install); its return URL on the
 *    host the install pinned (`returnUrlPinned`). Anything else leads nowhere.
 *  - `deepLinkItems`: what the picker lists (the class's pages, and its quiz
 *    assignments where quizzes show), drafts marked. Only the class's OWNER
 *    and TEACHER reach the picker, and both may see drafts.
 *  - `resolvePicks`: the picked ids, looked up in that class only.
 *  - `signDeepLinkResponse`: the `LtiDeepLinkingResponse` JWT, signed with
 *    the tool key, for the request's own platform and deployment.
 *
 * A picked item is an `ltiResourceLink` whose launch URL is the tool's one
 * launch URL and whose custom values name the item (`page_id`, `quiz_id`),
 * which a later launch resolves in the launch's own class (`resolveItem`).
 */

import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import getPrisma from '@classmoji/database';
import { platformStamp } from './lti.service.ts';
import { signingKey } from './ltiAgs.ts';
import { hostOf, type DeepLinkClaims } from './ltiClaims.ts';
import { findPlatformById, installsFor } from './ltiLaunch.service.ts';
import { quizzesVisible } from './entitlement.service.ts';

type Db = ReturnType<typeof getPrisma>;

/** The most items one response carries (a request that accepts several). */
export const DEEP_LINK_MAX_ITEMS = 20;

/** How long a response JWT is good for. */
const RESPONSE_TTL_S = 5 * 60;

const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
const LTI_DL = 'https://purl.imsglobal.org/spec/lti-dl/claim/';

/** A verified deep linking request and where it leads, as the picker's state keeps it. */
export interface DeepLinkState extends Record<string, unknown> {
  claims: DeepLinkClaims;
  linkId: string;
  classroomId: string;
  /**
   * A request made inside the LMS page's frame: the frame's own state, which
   * takes the picks back from the new tab (`DeepLinkPicks`) and posts them.
   */
  frameStateId?: string;
}

/** The picks the new tab records for a frame's state (`deep-link-picks`, keyed by its id). */
export interface DeepLinkPicks extends Record<string, unknown> {
  pageIds: string[];
  quizIds: string[];
  /** Who picked them: the response's audit row is theirs. */
  userId: string;
  role: 'OWNER' | 'TEACHER';
}

/**
 * Whether a deep linking request's return URL is on the host its install
 * pinned: the proof launch's signed return URL host, the install's API
 * origin's host, or (multi-tenant) the request's tenant.
 */
export function returnUrlPinned(
  returnUrl: string,
  install: { api_origin: string | null; proof_launch: unknown },
  tenant: string | null
): boolean {
  const host = hostOf(returnUrl);
  if (!host) return false;
  const proof = install.proof_launch as { host?: unknown } | null;
  const pinned = [
    typeof proof?.host === 'string' ? proof.host.toLowerCase() : null,
    hostOf(install.api_origin),
    tenant?.toLowerCase() ?? null,
  ];
  return pinned.includes(host);
}

/** Where a verified deep linking request leads (its course link and class), or null. */
export async function deepLinkTarget(
  claims: DeepLinkClaims,
  db: Db = getPrisma()
): Promise<{ linkId: string; classroomId: string } | null> {
  const platform = await findPlatformById(claims.platformId, db);
  if (!platform || platform.disabled_at || !platform.replay_checked_at) return null;
  if (platformStamp(platform) !== claims.platformStamp) return null;
  const { proven } = await installsFor(claims, db);
  if (!proven || proven.disabled_at || !proven.approved_at) return null;
  if (platform.multi_tenant && proven.tenant !== claims.tenant) return null;
  if (!returnUrlPinned(claims.returnUrl, proven, claims.tenant)) return null;
  const link = await db.ltiCourseLink.findFirst({
    where: {
      platform_id: platform.id,
      install_id: proven.id,
      tenant: proven.tenant ?? '',
      course_key: claims.courseKey,
      approved_at: { not: null },
      disabled_at: null,
    },
    select: { id: true, classroom_id: true },
  });
  return link ? { linkId: link.id, classroomId: link.classroom_id } : null;
}

export interface DeepLinkItem {
  id: string;
  title: string;
  draft: boolean;
}

/**
 * What the picker lists for a class: its pages and, where quizzes show, its
 * quiz assignments (by quiz id), drafts and unpublished ones marked `draft`
 * (a learner's launch of one opens the class home until it is published).
 */
export async function deepLinkItems(
  classroomId: string,
  db: Db = getPrisma()
): Promise<{ pages: DeepLinkItem[]; quizzes: DeepLinkItem[] }> {
  const [pages, showQuizzes] = await Promise.all([
    db.page.findMany({
      where: { classroom_id: classroomId },
      select: { id: true, title: true, is_draft: true },
      orderBy: { title: 'asc' },
      take: 500,
    }),
    quizzesVisible(classroomId),
  ]);
  const quizzes = showQuizzes
    ? await db.assignment.findMany({
        where: { type: 'QUIZ', quiz_id: { not: null }, module: { classroom_id: classroomId } },
        select: { quiz_id: true, title: true, is_published: true },
        orderBy: { title: 'asc' },
        take: 500,
      })
    : [];
  return {
    pages: pages.map(p => ({ id: p.id, title: p.title, draft: p.is_draft })),
    quizzes: quizzes.map(q => ({ id: q.quiz_id!, title: q.title, draft: !q.is_published })),
  };
}

export type PickRefusal = 'none_picked' | 'too_many' | 'unknown_item';

/** The picked ids, each found in the class (`deepLinkItems`), in the order given. */
export async function resolvePicks(
  classroomId: string,
  picks: { pageIds: readonly string[]; quizIds: readonly string[] },
  acceptMultiple: boolean,
  db: Db = getPrisma()
): Promise<{ pages: DeepLinkItem[]; quizzes: DeepLinkItem[] } | { refused: PickRefusal }> {
  const pageIds = [...new Set(picks.pageIds)];
  const quizIds = [...new Set(picks.quizIds)];
  const count = pageIds.length + quizIds.length;
  if (count === 0) return { refused: 'none_picked' };
  if (count > (acceptMultiple ? DEEP_LINK_MAX_ITEMS : 1)) return { refused: 'too_many' };
  const listed = await deepLinkItems(classroomId, db);
  const pick = (ids: string[], from: DeepLinkItem[]) =>
    ids.map(id => from.find(item => item.id === id) ?? null);
  const pages = pick(pageIds, listed.pages);
  const quizzes = pick(quizIds, listed.quizzes);
  if (pages.includes(null) || quizzes.includes(null)) return { refused: 'unknown_item' };
  return { pages: pages as DeepLinkItem[], quizzes: quizzes as DeepLinkItem[] };
}

/** The content items for resolved picks: resource links to the tool's launch URL. */
export function contentItems(
  picked: { pages: DeepLinkItem[]; quizzes: DeepLinkItem[] },
  targetLinkUrl: string
) {
  return [
    ...picked.pages.map(page => ({
      type: 'ltiResourceLink',
      title: page.title.slice(0, 200),
      url: targetLinkUrl,
      custom: { page_id: page.id },
    })),
    ...picked.quizzes.map(quiz => ({
      type: 'ltiResourceLink',
      title: quiz.title.slice(0, 200),
      url: targetLinkUrl,
      custom: { quiz_id: quiz.id },
    })),
  ];
}

const b64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/**
 * The `LtiDeepLinkingResponse` JWT for `claims`, signed with the current tool
 * key: issued by the request's client to its platform's issuer, for its
 * deployment, echoing its `data`. Null when no tool key can sign or the
 * platform changed since the request.
 */
export async function signDeepLinkResponse(
  {
    claims,
    items,
    now = new Date(),
  }: {
    claims: DeepLinkClaims;
    items: ReturnType<typeof contentItems>;
    now?: Date;
  },
  db: Db = getPrisma()
): Promise<string | null> {
  const platform = await findPlatformById(claims.platformId, db);
  if (!platform || platform.disabled_at || platformStamp(platform) !== claims.platformStamp) {
    return null;
  }
  const key = await signingKey(now, db);
  if (!key) return null;
  const iat = Math.floor(now.getTime() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: key.kid };
  const payload: Record<string, unknown> = {
    iss: claims.clientId,
    aud: platform.issuer,
    iat,
    exp: iat + RESPONSE_TTL_S,
    nonce: randomUUID(),
    jti: randomUUID(),
    [`${LTI}deployment_id`]: claims.deploymentId,
    [`${LTI}message_type`]: 'LtiDeepLinkingResponse',
    [`${LTI}version`]: '1.3.0',
    [`${LTI_DL}content_items`]: items,
  };
  if (claims.data !== null) payload[`${LTI_DL}data`] = claims.data;
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const privateKey = createPrivateKey({ key: key.jwk as never, format: 'jwk' });
  return `${input}.${b64url(sign('RSA-SHA256', Buffer.from(input), privateKey))}`;
}

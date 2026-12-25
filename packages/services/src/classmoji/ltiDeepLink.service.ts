/**
 * LTI Deep Linking: an instructor in the LMS picks Classmoji pages, slide decks,
 * quizzes and file upload assignments of the class their course is linked to,
 * and the LMS gets them back as resource links.
 *
 *  - `deepLinkTarget`: where a verified deep linking request may lead. Its
 *    platform enabled and checked and its install proven, approved and
 *    enabled (else `not_approved`, or `not_proven` for an enabled install
 *    whose registrant has not yet opened Classmoji from the LMS); the
 *    platform unchanged since the request was verified (else `changed`); its
 *    tenant the install's and its return URL on the host the install pinned
 *    (`returnUrlPinned`; else `wrong_address`); its course linked to a class
 *    (approved, not disabled, through that install; else `no_link`). Each
 *    refusal has its own notice (`DEEP_LINK_TARGET_NOTICES`).
 *  - `deepLinkItems`: what the picker lists (the class's pages, slides and file
 *    upload assignments, and its quiz assignments where quizzes show), drafts
 *    marked. Only the class's OWNER and TEACHER reach the picker, and both may
 *    see drafts.
 *  - `resolvePicks`: the picked ids, looked up in that class only.
 *  - `signDeepLinkResponse`: the `LtiDeepLinkingResponse` JWT, signed with
 *    the tool key, for the request's own platform and deployment.
 *
 * A picked item is an `ltiResourceLink` whose launch URL is the tool's one
 * launch URL and whose custom values name the item by slug, as the class
 * import keeps it, so a copied LMS course bound to a copied class next term
 * still opens it: `page` (a page's slug), `deck` (a slide's slug) and
 * `assignment` (a quiz or file upload assignment's slug). An item whose slug
 * cannot name it (a page with none; an assignment whose slug is missing or
 * shared with another assignment of the class) is named by id instead
 * (`page_id`, `quiz_id`, or a file upload assignment's id as `assignment`),
 * which resolves only in that class. A later launch resolves them
 * in the launch's own class (`resolveItem`).
 */

import { randomUUID } from 'node:crypto';
import getPrisma from '@classmoji/database';
import { platformStamp } from './lti.service.ts';
import { signingKey, signWithToolKey } from './ltiAgs.ts';
import { hostOf, type DeepLinkClaims } from './ltiClaims.ts';
import { findPlatformById, installsFor } from './ltiLaunch.service.ts';
import { quizzesVisible } from './entitlement.service.ts';
import type { LtiNoticeReason } from '@classmoji/utils/lti-notices';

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
  /** Whose request it is, as the browser's ticket cookies say it (`ticketPerson`). */
  person: string;
  /**
   * A request made inside the LMS page's frame: the frame's own state, which
   * takes the picks back from the new tab (`DeepLinkPicks`) and posts them.
   */
  frameStateId?: string;
}

/** The picks the new tab records for a frame's state (`deep-link-picks`, keyed by its id). */
export interface DeepLinkPicks extends Record<string, unknown> {
  pageIds: string[];
  deckIds: string[];
  quizIds: string[];
  handInIds: string[];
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

/** Why a verified deep linking request leads nowhere (`deepLinkTarget`). */
export type DeepLinkTargetRefusal =
  | 'not_approved'
  | 'not_proven'
  | 'changed'
  | 'wrong_address'
  | 'no_link';

/** What the instructor is told for each refusal of `deepLinkTarget`. */
export const DEEP_LINK_TARGET_NOTICES: Record<DeepLinkTargetRefusal, LtiNoticeReason> = {
  not_approved: 'deep_link_not_approved',
  not_proven: 'deep_link_not_proven',
  changed: 'deep_link_refused',
  wrong_address: 'deep_link_wrong_address',
  no_link: 'deep_link_not_set_up',
};

/** Where a verified deep linking request leads (its course link and class), or why not. */
export async function deepLinkTarget(
  claims: DeepLinkClaims,
  db: Db = getPrisma()
): Promise<{ linkId: string; classroomId: string } | { refused: DeepLinkTargetRefusal }> {
  const platform = await findPlatformById(claims.platformId, db);
  if (!platform || platform.disabled_at) {
    return { refused: 'not_approved' };
  }
  if (platformStamp(platform) !== claims.platformStamp) return { refused: 'changed' };
  const { proven, pending } = await installsFor(claims, db);
  if (!proven && pending.some(install => !install.disabled_at)) return { refused: 'not_proven' };
  if (!proven || proven.disabled_at || !proven.approved_at) return { refused: 'not_approved' };
  if (platform.multi_tenant && proven.tenant !== claims.tenant) {
    return { refused: 'wrong_address' };
  }
  if (!returnUrlPinned(claims.returnUrl, proven, claims.tenant)) {
    return { refused: 'wrong_address' };
  }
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
  return link ? { linkId: link.id, classroomId: link.classroom_id } : { refused: 'no_link' };
}

export interface DeepLinkItem {
  id: string;
  title: string;
  draft: boolean;
  /** The resource link's custom values that name it (see the module note). */
  custom: Record<string, string>;
}

/** The most items each of the picker's lists shows (the first by title). */
export const DEEP_LINK_LIST_MAX = 500;

/** The picker's lists. */
export interface DeepLinkItems {
  pages: DeepLinkItem[];
  decks: DeepLinkItem[];
  quizzes: DeepLinkItem[];
  /** File upload assignments. */
  handIns: DeepLinkItem[];
}

/** The picker's lists as it shows them. */
export interface DeepLinkList extends DeepLinkItems {
  /** The lists the class has more items for than `DEEP_LINK_LIST_MAX`. */
  capped: (keyof DeepLinkItems)[];
}

/** The picked ids, by kind. */
export interface DeepLinkPickIds {
  pageIds: readonly string[];
  deckIds: readonly string[];
  quizIds: readonly string[];
  handInIds: readonly string[];
}

/**
 * What the picker lists for a class: its pages, its slides, its file upload
 * assignments and, where quizzes show, its quiz assignments (by quiz id),
 * drafts and unpublished ones marked `draft` (a learner's launch of one opens the class home until it is
 * published). Each list holds the first `DEEP_LINK_LIST_MAX` by title, and
 * `capped` names a list the class has more for.
 */
export async function deepLinkItems(
  classroomId: string,
  db: Db = getPrisma()
): Promise<DeepLinkList> {
  const [allPages, allDecks, allHandIns, showQuizzes] = await Promise.all([
    db.page.findMany({
      where: { classroom_id: classroomId },
      select: { id: true, title: true, slug: true, is_draft: true },
      orderBy: { title: 'asc' },
      take: DEEP_LINK_LIST_MAX + 1,
    }),
    db.slide.findMany({
      where: { classroom_id: classroomId },
      select: { id: true, title: true, slug: true, is_draft: true },
      orderBy: { title: 'asc' },
      take: DEEP_LINK_LIST_MAX + 1,
    }),
    db.assignment.findMany({
      where: { type: 'SUBMISSION', module: { classroom_id: classroomId } },
      select: { id: true, title: true, slug: true, is_published: true },
      orderBy: { title: 'asc' },
      take: DEEP_LINK_LIST_MAX + 1,
    }),
    quizzesVisible(classroomId),
  ]);
  const allQuizzes = showQuizzes
    ? await db.assignment.findMany({
        where: {
          type: 'QUIZ',
          quiz_id: { not: null },
          module: { classroom_id: classroomId },
        },
        select: { quiz_id: true, title: true, slug: true, is_published: true },
        orderBy: { title: 'asc' },
        take: DEEP_LINK_LIST_MAX + 1,
      })
    : [];
  const capped = (
    [
      ['pages', allPages],
      ['decks', allDecks],
      ['quizzes', allQuizzes],
      ['handIns', allHandIns],
    ] as const
  ).flatMap(([key, rows]) => (rows.length > DEEP_LINK_LIST_MAX ? [key] : []));
  const pages = allPages.slice(0, DEEP_LINK_LIST_MAX);
  const decks = allDecks.slice(0, DEEP_LINK_LIST_MAX);
  const quizzes = allQuizzes.slice(0, DEEP_LINK_LIST_MAX);
  const handIns = allHandIns.slice(0, DEEP_LINK_LIST_MAX);
  // An assignment's slug names it only when no other assignment of the class
  // has it (`resolveItem` takes exactly one match).
  const slugs = [...quizzes, ...handIns].flatMap(a => (a.slug ? [a.slug] : []));
  const sharing = slugs.length
    ? await db.assignment.findMany({
        where: {
          slug: { in: slugs },
          module: { classroom_id: classroomId },
        },
        select: { slug: true },
      })
    : [];
  const uses = new Map<string, number>();
  for (const row of sharing) if (row.slug) uses.set(row.slug, (uses.get(row.slug) ?? 0) + 1);
  return {
    pages: pages.map(p => ({
      id: p.id,
      title: p.title,
      draft: p.is_draft,
      custom: (p.slug ? { page: p.slug } : { page_id: p.id }) as Record<string, string>,
    })),
    decks: decks.map(d => ({
      id: d.id,
      title: d.title,
      draft: d.is_draft,
      custom: { deck: d.slug },
    })),
    quizzes: quizzes.map(q => ({
      id: q.quiz_id!,
      title: q.title,
      draft: !q.is_published,
      custom: (q.slug && uses.get(q.slug) === 1
        ? { assignment: q.slug }
        : { quiz_id: q.quiz_id! }) as Record<string, string>,
    })),
    handIns: handIns.map(a => ({
      id: a.id,
      title: a.title,
      draft: !a.is_published,
      custom: { assignment: a.slug && uses.get(a.slug) === 1 ? a.slug : a.id },
    })),
    capped,
  };
}

export type PickRefusal = 'none_picked' | 'too_many' | 'unknown_item';

/** The picked ids, each found in the class (`deepLinkItems`), in the order given. */
export async function resolvePicks(
  classroomId: string,
  picks: DeepLinkPickIds,
  acceptMultiple: boolean,
  db: Db = getPrisma()
): Promise<DeepLinkItems | { refused: PickRefusal }> {
  const pageIds = [...new Set(picks.pageIds)];
  const deckIds = [...new Set(picks.deckIds)];
  const quizIds = [...new Set(picks.quizIds)];
  const handInIds = [...new Set(picks.handInIds)];
  const count = pageIds.length + deckIds.length + quizIds.length + handInIds.length;
  if (count === 0) return { refused: 'none_picked' };
  if (count > (acceptMultiple ? DEEP_LINK_MAX_ITEMS : 1)) return { refused: 'too_many' };
  const listed = await deepLinkItems(classroomId, db);
  const pick = (ids: string[], from: DeepLinkItem[]) =>
    ids.map(id => from.find(item => item.id === id) ?? null);
  const pages = pick(pageIds, listed.pages);
  const decks = pick(deckIds, listed.decks);
  const quizzes = pick(quizIds, listed.quizzes);
  const handIns = pick(handInIds, listed.handIns);
  if ([...pages, ...decks, ...quizzes, ...handIns].includes(null))
    return { refused: 'unknown_item' };
  return {
    pages: pages as DeepLinkItem[],
    decks: decks as DeepLinkItem[],
    quizzes: quizzes as DeepLinkItem[],
    handIns: handIns as DeepLinkItem[],
  };
}

/** The content items for resolved picks: resource links to the tool's launch URL. */
export function contentItems(picked: DeepLinkItems, targetLinkUrl: string) {
  return [...picked.pages, ...picked.decks, ...picked.quizzes, ...picked.handIns].map(item => ({
    type: 'ltiResourceLink',
    title: item.title.slice(0, 200),
    url: targetLinkUrl,
    custom: item.custom,
  }));
}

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
  return signWithToolKey(payload, key);
}

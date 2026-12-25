import { sitePageSegment } from '@classmoji/utils';

import { ClassmojiService, prisma } from '~/utils/db.server.ts';
import type { SitePageRow } from './pageRender.server.ts';
import { siteReadRole, type SiteViewer } from './tenant.server.ts';

/**
 * How a class site finds one of its pages: `site/page.tsx` (`/{pageSlug}`) and
 * `site/pagePath.tsx` (`/{classroomSlug}/pages/{pageId}`, the web app's address
 * for a page) both decide "no such page" here, and both then answer it with
 * `siteNoPage`. Both also decide here whether the visitor may read the page
 * (`mayReadOnSite`).
 */

/**
 * Can this address segment be looked up? Postgres takes no text with a NUL in
 * it (`%00` decodes to one) and fails the query, so such a segment names no
 * page, unread. The root does the same for a classroom's slug
 * (`classroomIdForSlug`).
 */
const canNamePage = (segment: string): boolean => !segment.includes('\0');

/**
 * The page `/{slugOrId}` serves on this classroom's site, or null when that
 * address answers `siteNoPage`: no such page, or a draft. A draft is a 404 for
 * everyone, its author included (see `isPageVisibleOnSite`).
 *
 * A page this returns may still be refused to the visitor (members-only: a
 * sign-in redirect or a 403); that is the page route's next decision
 * (`mayReadOnSite`), not a 404.
 *
 * Slug first, then id (`getPageBySlugForSite`).
 */
export async function findSitePage(
  classroomId: string,
  slugOrId: string
): Promise<SitePageRow | null> {
  if (!canNamePage(slugOrId)) return null;

  const page = (await ClassmojiService.site.getPageBySlugForSite(
    classroomId,
    slugOrId
  )) as SitePageRow | null;
  return page && !page.is_draft ? page : null;
}

/**
 * May this viewer read this page on the site? The site's one rule
 * (`isPageVisibleOnSite`) for the role that decides reading (`siteReadRole`:
 * an accepted role, else a pending membership's).
 */
export function mayReadOnSite(
  page: { is_draft: boolean; is_public: boolean },
  viewer: Pick<SiteViewer, 'role' | 'pendingRole'>
): boolean {
  return ClassmojiService.site.isPageVisibleOnSite(page, siteReadRole(viewer));
}

/**
 * The site address of page `pageId` of this classroom for this viewer, encoded
 * for a `Location` header (`sitePageSegment`):
 *
 *  - `/{slug}` when the viewer may read the page (`mayReadOnSite`) and the slug
 *    is a page address: not one of the site's own paths (answered by a static
 *    route, never by the page) and not id-shaped;
 *  - `/{id}` otherwise, and for a page with no slug. A visitor who may not read
 *    the page is sent to its id address, not its slug; the page route answers
 *    sign-in or 403 there as it does at the slug.
 *
 * Either address serves this page by `findSitePage`'s slug-first lookup: the
 * slug is unique in the classroom, and no page holds an id-shaped slug, so no
 * slug shadows the id.
 *
 * Null when there is no such page here, so the caller answers what an unknown
 * address answers (`siteNoPage`). The id is read together with the classroom
 * id (a page of another classroom is no page here) and without drafts, so a
 * draft stops at the same one read as an unknown id.
 */
export async function sitePageAddress(
  classroomId: string,
  pageId: string,
  viewer: Pick<SiteViewer, 'role' | 'pendingRole'>
): Promise<string | null> {
  if (!canNamePage(pageId)) return null;

  const row = await prisma.page.findFirst({
    where: { id: pageId, classroom_id: classroomId, is_draft: false },
    select: { id: true, slug: true, is_draft: true, is_public: true },
  });
  if (!row) return null;

  const segment = sitePageSegment(row, mayReadOnSite(row, viewer));
  return `/${encodeURIComponent(segment)}`;
}

import { isReservedPageSlug } from '@classmoji/utils';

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
 * for a `Location` header:
 *
 *  - `/{slug}` when the viewer may read the page (`mayReadOnSite`) and the slug
 *    is not one of the site's own paths (`RESERVED_PAGE_SLUGS`, answered by a
 *    static route, never by the page);
 *  - `/{id}` otherwise, and for a page with no slug. A visitor who may not read
 *    the page is sent to its id address, not its slug; the page route answers
 *    sign-in or 403 there as it does at the slug.
 *
 * Null when the chosen address would answer `siteNoPage` or would serve a
 * different page, so the caller answers exactly what that address answers.
 *
 * The id is read together with the classroom id (a page of another classroom
 * is no page here) and without drafts, so a draft stops at the same one read
 * as an unknown id.
 */
export async function sitePageAddress(
  classroomId: string,
  pageId: string,
  viewer: Pick<SiteViewer, 'role' | 'pendingRole'>
): Promise<string | null> {
  const row = await prisma.page.findFirst({
    where: { id: pageId, classroom_id: classroomId, is_draft: false },
    select: { id: true, slug: true, is_draft: true, is_public: true },
  });
  if (!row) return null;

  // Static segments match in any case, so the reserved test does too.
  const segment =
    row.slug && mayReadOnSite(row, viewer) && !isReservedPageSlug(row.slug.toLowerCase())
      ? row.slug
      : row.id;

  // What `/{segment}` serves, by the page route's own lookup and rule. Only
  // this page: an author-chosen slug equal to this page's id would make its
  // id address another page's.
  const served = await findSitePage(classroomId, segment);
  if (!served || served.id !== row.id) return null;

  return `/${encodeURIComponent(segment)}`;
}

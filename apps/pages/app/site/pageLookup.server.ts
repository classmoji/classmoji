import { ClassmojiService, prisma } from '~/utils/db.server.ts';
import type { SitePageRow } from './pageRender.server.ts';
import { sitePageSegment } from './tenant.server.ts';

/**
 * How a class site finds one of its pages: `site/page.tsx` (`/{pageSlug}`) and
 * `site/pagePath.tsx` (`/{classroomSlug}/pages/{pageId}`, the web app's address
 * for a page) both decide "no such page" here, and both then answer it with
 * `siteNoPage`.
 */

/**
 * The page `/{slugOrId}` serves on this classroom's site, or null when that
 * address answers `siteNoPage`: no such page, or a draft. A draft is a 404 for
 * everyone, its author included (see `isPageVisibleOnSite`).
 *
 * A page this returns may still be refused to the visitor (members-only: a
 * sign-in redirect or a 403); that is the page route's next decision, not a 404.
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
 * The site address of page `pageId` of this classroom (`/{slug}`, or `/{id}`
 * for a page with no slug; see `sitePagePath`), encoded for a `Location`
 * header. Null when that address would answer `siteNoPage`, or when it would
 * serve a different page, so the caller answers exactly what the address it
 * points at answers.
 *
 * The id is read together with the classroom id: a page of another classroom
 * is no page here.
 */
export async function sitePageAddress(classroomId: string, pageId: string): Promise<string | null> {
  const row = await prisma.page.findFirst({
    where: { id: pageId, classroom_id: classroomId },
    select: { id: true, slug: true },
  });
  if (!row) return null;

  // What `/{segment}` serves, by the page route's own lookup and rule. Only
  // this page: an author-chosen slug equal to this page's id would make its
  // id address another page's.
  const segment = sitePageSegment(row);
  const served = await findSitePage(classroomId, segment);
  if (!served || served.id !== row.id) return null;

  return `/${encodeURIComponent(segment)}`;
}

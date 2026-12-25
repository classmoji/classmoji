import { redirect } from 'react-router';
import type { HeadersFunction, LoaderFunctionArgs } from 'react-router';

import { routeSiteHeaders, siteHeaders } from './headers.server.ts';
import { siteNoPage } from './noPage.server.ts';
import { sitePageAddress } from './pageLookup.server.ts';
import { resolveSiteContext } from './tenant.server.ts';

/**
 * `/{classroomSlug}/pages/{pageId}` on a class site: the web app's address for
 * a page, sent on to the page's address on this site.
 *
 * A page can hold a link written the web app's way without a host. On a class
 * site it resolves against the site's host, where pages live at their slug, so
 * it used to land on the site's not-found. (The pages app answers the same
 * address on its own host with `alias/pagePath.ts`.)
 *
 * It redirects only when the address names THIS site's classroom (the one the
 * host resolved to, never one taken from the path) and the page is one of that
 * classroom's and not a draft. Where to (`sitePageAddress`):
 *
 *  - `/{pageSlug}` when this visitor may read the page on the site (the page
 *    route's own rule, `mayReadOnSite`) and the slug is a page address: not one
 *    of the site's own paths (`/schedule` and the like answer before any page),
 *    not id-shaped, and one the site looks up (`isSlugOrId`);
 *  - `/{pageId}` otherwise. A visitor who may not read the page is sent to its
 *    id address, not its slug; the page route there asks them to sign in, or
 *    answers 403, as it does for anyone who types that address. A custom
 *    domain has no session, so a members-only page always goes to its id there.
 *
 * Either address serves this same page. Everything else gets the site's 404
 * (`siteNoPage`), so this address tells a visitor nothing the address it
 * points at would not: not whether a draft or another classroom's page exists,
 * nor any slug the site does not show them.
 *
 * The answer depends on the viewer, so it is never shared-cacheable
 * (`no-store`, `private, no-store` with a session).
 *
 * Inside the site layout, with a component, like `site/app.tsx`: the 404 has to
 * be rendered by the layout's ErrorBoundary as the branded not-found, and a
 * resource route would send the thrown Response back as a bare text body.
 *
 * No audit row: nothing changes, and no one else's data is read.
 */
export const loader = async (args: LoaderFunctionArgs) => {
  const { request, params, url } = args;
  const { site, viewer } = await resolveSiteContext(args);

  // Both params are in the route's path, so both are always present. They are
  // only compared and looked up; the redirect is built from the page row.
  if (params.classroomSlug !== site.classroom.slug) throw siteNoPage(request);

  const address = await sitePageAddress(site.classroom_id, params.pageId ?? '', viewer);
  if (!address) throw siteNoPage(request);

  // A path on this host, the query carried (`?embed=true`, a preview flag).
  throw redirect(`${address}${url.search}`, {
    status: 302,
    headers: siteHeaders({ request, cacheable: false, noindex: true }),
  });
};

export const headers: HeadersFunction = args => routeSiteHeaders(args);

/**
 * Never rendered (the loader always throws), but it must exist: a leaf with no
 * component is a resource route, whose thrown 404 would skip the layout's
 * branded not-found. See `site/not-found.tsx`.
 */
const SitePagePath = () => null;

export default SitePagePath;

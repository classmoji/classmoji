import { redirect } from 'react-router';
import type { HeadersFunction, LoaderFunctionArgs } from 'react-router';

import { routeSiteHeaders, siteHeaders } from './headers.server.ts';
import { siteNoPage } from './noPage.server.ts';
import { sitePageAddress } from './pageLookup.server.ts';
import { resolveSiteContext } from './tenant.server.ts';

/**
 * `/{classroomSlug}/pages/{pageId}` on a class site: the web app's address for
 * a page, sent on to the page's address on this site, `/{pageSlug}`.
 *
 * A page can hold a link written the web app's way without a host. On a class
 * site it resolves against the site's host, where pages live at their slug, so
 * it used to land on the site's not-found. (The pages app answers the same
 * address on its own host with `alias/pagePath.ts`.)
 *
 * It redirects only when the address names THIS site's classroom (the one the
 * host resolved to, never one taken from the path), the page is one of that
 * classroom's, and the slug address would not answer "no such page" itself
 * (`sitePageAddress`, by the page route's own lookup and rule). Everything else
 * gets that same 404 (`siteNoPage`), so this address tells a visitor nothing
 * the slug address would not: not whether a draft or another classroom's page
 * exists, nor any slug the site does not serve. A members-only page is
 * redirected: the page route then asks the visitor to sign in, or answers 403,
 * exactly as it does for its slug.
 *
 * Inside the site layout, with a component, like `site/app.tsx`: the 404 has to
 * be rendered by the layout's ErrorBoundary as the branded not-found, and a
 * resource route would send the thrown Response back as a bare text body.
 *
 * No audit row: nothing changes, and no one else's data is read.
 */
export const loader = async (args: LoaderFunctionArgs) => {
  const { request, params, url } = args;
  const { site } = await resolveSiteContext(args);

  // Both params are in the route's path, so both are always present. They are
  // only compared and looked up; the redirect is built from the page row.
  if (params.classroomSlug !== site.classroom.slug) throw siteNoPage(request);

  const address = await sitePageAddress(site.classroom_id, params.pageId ?? '');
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

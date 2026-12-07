import { siteHeaders } from './headers.server.ts';

/**
 * The site's one "no such page" 404, thrown by `site/page.tsx` (a slug that
 * names no page), `site/pagePath.tsx` (the web app's address for a page the
 * site does not serve) and `site/not-found.tsx` (every other address). One
 * builder, so a visitor cannot tell the three apart: same status, same body,
 * same headers. The body, `no-page`, is the `error.data` the layout's
 * ErrorBoundary renders as the branded not-found.
 *
 * `no-page`, not `missing`: the layout resolved this site before any leaf
 * loader ran, so the visitor is on a course website that exists and is switched
 * on; the address is what is wrong. `missing` is reserved for a hostname that
 * resolves to no site at all, which is a different sentence to read.
 *
 * Kept apart from `pageLookup.server.ts` so the not-found route loads no
 * database code.
 */
export function siteNoPage(request: Request): Response {
  return new Response('no-page', {
    status: 404,
    headers: siteHeaders({ request, cacheable: false, noindex: true }),
  });
}

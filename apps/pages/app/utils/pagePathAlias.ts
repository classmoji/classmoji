/**
 * The web app's address for a page, read by this app.
 *
 * The web app addresses a page as `/{classroomSlug}/pages/{pageId}` (its route
 * redirects here); this app addresses the same page as
 * `/{classroomSlug}/{pageId}`. A link written the web app's way without a host
 * (`/cs52/pages/<id>`, as pages hold them) is only right on the web app: opened
 * from a page in this app it resolves against this host, which had no such
 * route. `alias/pagePath.ts` answers it with a redirect to the path this
 * function builds.
 *
 * The result goes into a `Location` header, and the params arrive DECODED: a
 * slug sent as `%2Fevil.example` is `/evil.example` here, and spliced raw it
 * would make `//evil.example/…`, another site. So each segment is encoded and
 * the result is always a two-segment path on this host.
 *
 * `search` is the request's own query (`?embed=true`, a preview flag) as React
 * Router hands it over: empty, or starting with `?`. It can change nothing
 * before the path.
 */
export function pagePathAliasTarget(classroomSlug: string, pageId: string, search = ''): string {
  return `/${encodeURIComponent(classroomSlug)}/${encodeURIComponent(pageId)}${search}`;
}

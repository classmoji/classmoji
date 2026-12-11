/**
 * `?from=<section>` on a link into a page reachable from more than one nav
 * section — the per-assignment admin page (Modules, the flat Assignments
 * list, Grading, Repositories, Calendar), and any other multi-entry-point
 * page that adopts this convention. `<section>` is a nav item's own link
 * segment in `~/constants/routes.ts`, no leading slash (`modules`,
 * `assignments`, `grading`, `repos`, `calendar`, …).
 *
 * One mechanism, read two places, so they can never disagree about where the
 * page was reached from: `CommonLayout`'s sidebar reads it to decide which
 * nav item lights up (instead of guessing from the URL, which only ever
 * matches the page's own section); the page's own breadcrumb reads it to
 * build its back link and label. A page that gets no `from` (a bookmark, a
 * notification, a stale tab) falls back to whatever that page's own default
 * already was.
 */
import { routes } from '~/constants';

const NAV_FROM_PARAM = 'from';

/** `path` with `?from=<section>` (or `&from=` if it already has a query). */
export const withNavFrom = (path: string, section: string): string =>
  `${path}${path.includes('?') ? '&' : '?'}${NAV_FROM_PARAM}=${section}`;

/**
 * `href` with its `from` set to `section`, replacing whatever value it
 * already carries (or adding one if it had none) — for a row a shared
 * service built for one nav section (the Assignments tab's own rows, reused
 * on the dashboard's "Up next"/"Recent grades") and shown from a different
 * entry point, where the baked-in tag would be wrong.
 */
export const retagNavFrom = (href: string, section: string): string => {
  const url = new URL(href, 'http://internal');
  url.searchParams.set(NAV_FROM_PARAM, section);
  return `${url.pathname}${url.search}`;
};

/** The nav item (`~/constants/routes.ts`) whose link is `/<section>`. */
const navItemForSection = (section: string) =>
  Object.values(routes).find(item => item.link === `/${section}`) ?? null;

/**
 * The nav item `from` names, read from a location's search string — null
 * when unset, or when it names no real nav item (never trust it blindly:
 * only ever set by code in this app, but a stale or hand-edited URL could
 * still carry a stale or bogus value).
 */
export const navFromItem = (search: string) => {
  const section = new URLSearchParams(search).get(NAV_FROM_PARAM);
  if (!section) return null;
  const item = navItemForSection(section);
  return item ? { section, label: item.label, link: item.link } : null;
};

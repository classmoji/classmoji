/**
 * Which origins may frame Classmoji (`frame-ancestors`), one rule for the
 * webapp, the pages app and the slides app.
 *
 * A confined launch session (an LMS learner's) is served inside its LMS page:
 * its responses list its course link's platform origins, plus this
 * deployment's own hosts, since a framed Classmoji page frames another (the
 * webapp's reader frames the pages app, a page may frame a deck) and
 * `frame-ancestors` checks every ancestor. Another classroom's platform is
 * never listed: the origins come from the session's own course link.
 */

/** Coursera's site: the page a Coursera plugin item sits in. */
export const COURSERA_ORIGIN = 'https://www.coursera.org';

/**
 * The host Coursera serves an uploaded plugin's files from: the frame between
 * Coursera's page and Classmoji in a plugin item. Seen on one course; whether
 * every course's plugins are served from this host is not confirmed.
 */
export const COURSERA_PLUGIN_HOST_ORIGIN = 'https://d10o6em2qtnr4q.cloudfront.net';

/** The origins a Coursera plugin item frames Classmoji under. */
export const COURSERA_FRAME_ORIGINS: readonly string[] = [
  COURSERA_ORIGIN,
  COURSERA_PLUGIN_HOST_ORIGIN,
];

/** The origin of a URL, or null (none, unparsable, or an opaque `null` origin). */
export const originOf = (value: string | null | undefined): string | null => {
  if (!value?.trim()) return null;
  try {
    const origin = new URL(value.trim()).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
};

/** An https origin of `value`, or null. */
const httpsOrigin = (value: string | null | undefined): string | null => {
  const origin = originOf(value);
  return origin?.startsWith('https://') ? origin : null;
};

/** A bare host name (a pinned Canvas tenant), or null. */
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/i;

/**
 * The origins a platform's pages frame Classmoji under, by its kind:
 *  - Coursera: its site and its plugin host;
 *  - Canvas: the install's own origin, the API origin its proof pinned
 *    (`install.api_origin`: the pinned tenant's host, or a single-tenant
 *    platform's fixed origin), else the pinned tenant host itself;
 *  - any other kind: none.
 * Only the one install's values are read, so another school's tenant on the
 * same platform is never listed.
 */
export function platformFrameOrigins(
  platform: { kind: string },
  install?: { api_origin?: string | null; tenant?: string | null } | null
): string[] {
  if (platform.kind === 'coursera') return [...COURSERA_FRAME_ORIGINS];
  if (platform.kind !== 'canvas' || !install) return [];
  const pinned = httpsOrigin(install.api_origin);
  if (pinned) return [pinned];
  const tenant = install.tenant?.trim().toLowerCase();
  return tenant && HOST_RE.test(tenant) ? [`https://${tenant}`] : [];
}

/**
 * The origins Classmoji's frame messages go to and are answered from (its
 * window size asked, its frame's height set: `startCanvasFrameFit`,
 * `@classmoji/utils/lti-frame-resize`): Canvas's, the origins it frames
 * Classmoji under (`platformFrameOrigins`). Coursera documents no such
 * message, and any other kind frames nothing.
 */
export function platformFrameResizeOrigins(
  platform: { kind: string },
  install?: { api_origin?: string | null; tenant?: string | null } | null
): string[] {
  return platform.kind === 'canvas' ? platformFrameOrigins(platform, install) : [];
}

/**
 * The `frame-ancestors` sources for a confined session's response: its
 * platform's origins plus this deployment's own hosts (`'self'`, the webapp,
 * pages and slides origins from `env`), which frame each other's readers
 * whether or not the platform frames them.
 */
export function confinedFrameSources(
  platformOrigins: readonly string[],
  env: Record<string, string | undefined> = process.env
): string[] {
  return [...new Set(["'self'", ...ownHostOrigins(env), ...platformOrigins])];
}

/** This deployment's own hosts: the webapp, pages and slides origins from `env`. */
export function ownHostOrigins(env: Record<string, string | undefined> = process.env): string[] {
  return [env.WEBAPP_URL, env.PAGES_URL, env.SLIDES_URL]
    .map(originOf)
    .filter((o): o is string => o !== null);
}

/** `frame-ancestors`' source list for `sources`: `'none'` when there are none. */
export const frameAncestorsSources = (sources: readonly string[]): string[] =>
  sources.length > 0 ? [...sources] : ["'none'"];

/** The `frame-ancestors` directive for `sources`; `'none'` when there are none. */
export function frameAncestorsDirective(sources: readonly string[]): string {
  return `frame-ancestors ${frameAncestorsSources(sources).join(' ')}`;
}

/** Whether a Content-Security-Policy value already names `frame-ancestors`. */
export const hasFrameAncestors = (policy: string | null | undefined): boolean =>
  /(^|;)\s*frame-ancestors(\s|;|$)/i.test(policy ?? '');

/**
 * Adds `frame-ancestors` for `sources` to `headers`' Content-Security-Policy,
 * unless it names one already. With no sources it is `'none'`, with
 * `X-Frame-Options: DENY`.
 */
export function addFrameAncestors(headers: Headers, sources: readonly string[]): void {
  const policy = headers.get('Content-Security-Policy');
  if (hasFrameAncestors(policy)) return;
  const directive = frameAncestorsDirective(sources);
  headers.set('Content-Security-Policy', policy ? `${policy}; ${directive}` : directive);
  if (sources.length === 0 && !headers.has('X-Frame-Options')) {
    headers.set('X-Frame-Options', 'DENY');
  }
}

/**
 * `response` with `frame-ancestors` for `sources` (`addFrameAncestors`),
 * unless its route named one itself. An immutable response
 * (`Response.redirect`) is copied first.
 */
export function withFrameAncestors(response: Response, sources: readonly string[]): Response {
  if (hasFrameAncestors(response.headers.get('Content-Security-Policy'))) return response;
  try {
    addFrameAncestors(response.headers, sources);
    return response;
  } catch {
    const copy = new Response(response.body, response);
    addFrameAncestors(copy.headers, sources);
    return copy;
  }
}

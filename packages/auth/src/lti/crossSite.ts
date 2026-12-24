/**
 * Where a confined launch session counts. Its cookies are `SameSite=None` so
 * Classmoji works framed inside the LMS page, which also sends them on
 * requests other sites start. A request another site starts counts with the
 * session only when it is a GET or HEAD navigation (a page or a frame), what
 * a `SameSite=Lax` cookie would allow plus frames; on any other cross-site
 * request (a form post, a fetch, an image) the session is no session. A
 * same-site request (the webapp, pages and slides hosts) counts as always.
 *
 * Browsers say who started a request in `Sec-Fetch-Site`. Without it, a
 * request that is not a GET or HEAD counts only when it names no `Origin`,
 * or one of this deployment's hosts.
 */

import { originOf } from '@classmoji/utils/lti-frame';
import { COOKIE_DOMAIN } from '../secret.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD']);

/** Whether `origin` is one of this deployment's hosts (its apps, or under the cookie domain). */
export function firstPartyOrigin(
  origin: string,
  requestUrl: string,
  env: Record<string, string | undefined> = process.env
) {
  const own = [requestUrl, env.WEBAPP_URL, env.PAGES_URL, env.SLIDES_URL]
    .map(originOf)
    .filter((o): o is string => o !== null);
  if (own.includes(origin)) return true;
  if (!COOKIE_DOMAIN) return false;
  const host = new URL(origin).hostname;
  const domain = COOKIE_DOMAIN.replace(/^\./, '');
  return new URL(origin).protocol === 'https:' && (host === domain || host.endsWith(`.${domain}`));
}

/** Whether a confined session must read as no session on `request`. */
export function crossSiteRefusesConfined(
  request: Pick<Request, 'method' | 'headers' | 'url'>,
  env: Record<string, string | undefined> = process.env
): boolean {
  const method = request.method.toUpperCase();
  const site = request.headers.get('sec-fetch-site');
  if (site) {
    if (site !== 'cross-site') return false;
    return !(SAFE_METHODS.has(method) && request.headers.get('sec-fetch-mode') === 'navigate');
  }
  if (SAFE_METHODS.has(method)) return false;
  const origin = request.headers.get('origin');
  if (!origin) return false;
  const parsed = originOf(origin);
  return !parsed || !firstPartyOrigin(parsed, request.url, env);
}

/**
 * Whether a POST came from a page of the webapp itself (not another site's
 * form or script): `Sec-Fetch-Site`, when the browser sends it, must be
 * `same-origin`; `Origin`, when present, must be the webapp's (`WEBAPP_URL`)
 * or the request's own; with neither header it is refused. The one check for
 * every LTI post a page of ours makes (the launch's storage post, the new
 * tab's handoff, deep linking's picks and finish, "This isn't my account").
 *
 * `fromFramedPage`: the post is the new tab a page of ours opens from inside
 * another site's frame (the handoff to `/lti/resume`). Safari sends that
 * navigation as `Sec-Fetch-Site: cross-site` with the page's own `Origin`, so
 * there a `cross-site` post counts when its `Origin` is exactly the webapp's
 * (`WEBAPP_URL`'s origin): the browser sets `Origin` to the page that posted,
 * which no other site can name.
 */
export function sameOriginPost(
  request: Pick<Request, 'headers' | 'url'>,
  env: Record<string, string | undefined> = process.env,
  { fromFramedPage = false }: { fromFramedPage?: boolean } = {}
): boolean {
  const site = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  const own = [env.WEBAPP_URL, request.url].map(originOf).filter(o => o !== null);
  if (fromFramedPage && site === 'cross-site') {
    const webapp = originOf(env.WEBAPP_URL);
    return webapp !== null && origin === webapp;
  }
  if (site && site !== 'same-origin') return false;
  if (!origin) return site === 'same-origin';
  return own.includes(origin);
}

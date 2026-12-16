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

import { COOKIE_DOMAIN } from '../secret.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD']);

const originOf = (value: string | null | undefined): string | null => {
  if (!value?.trim()) return null;
  try {
    const origin = new URL(value.trim()).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
};

/** Whether `origin` is one of this deployment's hosts (its apps, or under the cookie domain). */
function firstPartyOrigin(
  origin: string,
  requestUrl: string,
  env: Record<string, string | undefined>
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

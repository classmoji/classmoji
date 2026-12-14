import { expectedOrigins } from '~/utils/originCheck.server';

/** Whether the POST came from a page of this site (not another site's form or script). */
export function fromThisSite(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  const origin = request.headers.get('origin');
  if (!origin) return site === 'same-origin';
  // The configured WEBAPP_URL origin or the request's own (originCheck.server.ts).
  return expectedOrigins(request).has(origin);
}

/**
 * A reader frame the webapp embeds (`embed=true`, a navigation inside a frame)
 * whose request reads no session is sent to the webapp's sign-in
 * (`<WEBAPP_URL>?redirect=…`), which no frame shows: the frame would stay
 * blank. The root middleware answers it with a small page instead, which
 * tells the embedding webapp (`classmoji:page-no-session`, posted to the
 * webapp's origin only, `resolveEmbedParentOrigin`) and links to the page in
 * a new tab. Every other response passes through as it is.
 */
import { createHash } from 'node:crypto';
import type { MiddlewareFunction } from 'react-router';
import { resolveEmbedParentOrigin } from '~/routes/$classroomSlug/embedBridge';

const SCRIPT = `(function () {
  var data = JSON.parse(document.getElementById('no-session').textContent);
  if (data.origin && window.parent !== window) {
    window.parent.postMessage(
      { type: 'classmoji:page-no-session', classroomSlug: data.classroomSlug },
      data.origin
    );
  }
})();`;

const STYLE = `body { margin: 0; font: 14px/1.5 system-ui, sans-serif; color: #1f2328; background: #fff; }
main { padding: 48px 24px; text-align: center; }
p { margin: 0 0 4px; }
a { color: inherit; }
@media (prefers-color-scheme: dark) { body { color: #e6edf3; background: #171717; } }`;

const hash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

const CSP = [
  "default-src 'none'",
  `script-src ${hash(SCRIPT)}`,
  `style-src ${hash(STYLE)}`,
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/**
 * The page opens a new tab, and Safari gives a tab the referrer policy of the
 * page that opened it, for every page later loaded there that sends none of
 * its own (Coursera's pages; Canvas's send their own). Under `no-referrer` or
 * `same-origin` Coursera's launch form there posts with `Origin: null`. This
 * one sends another site our host alone, never the reader's path or query.
 */
export const NO_SESSION_REFERRER_POLICY = 'strict-origin-when-cross-origin';

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);

/** Whether `response` sends the browser to the webapp's sign-in. */
function toSignIn(response: Response, webappUrl: string): boolean {
  if (response.status < 300 || response.status >= 400) return false;
  return (response.headers.get('location') ?? '').startsWith(`${webappUrl}?redirect=`);
}

/** The page a signed-out reader frame gets. */
export function noSessionFramePage(url: URL, webappUrl: string): Response {
  const [, slug = ''] = url.pathname.split('/');
  let classroomSlug = slug;
  try {
    classroomSlug = decodeURIComponent(slug);
  } catch {
    // The raw segment, as the message's classroom check compares it.
  }
  const origin = resolveEmbedParentOrigin({
    isEmbedded: true,
    parentOriginParam: url.searchParams.get('parentOrigin'),
    webappUrl,
  });
  const roleCeiling = url.searchParams.get('roleCeiling');
  const href = `${url.pathname}${
    roleCeiling === 'STUDENT' || roleCeiling === 'ASSISTANT'
      ? `?${new URLSearchParams({ roleCeiling })}`
      : ''
  }`;
  const data = JSON.stringify({ origin, classroomSlug }).replace(/</g, '\\u003c');
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex">
<title>Classmoji</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<p>This page can't open here.</p>
<p><a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">Open this page in a new tab</a></p>
</main>
<script type="application/json" id="no-session">${data}</script>
<script>${SCRIPT}</script>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': CSP,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
      'Referrer-Policy': NO_SESSION_REFERRER_POLICY,
    },
  });
}

/** The root middleware: a signed-out reader frame gets `noSessionFramePage`, not the sign-in redirect. */
export const noSessionFrameMiddleware: MiddlewareFunction<Response> = async (
  { request, url },
  next
) => {
  const response = await next();
  if (request.method !== 'GET') return response;
  if (request.headers.get('sec-fetch-dest') !== 'iframe') return response;
  if (url.searchParams.get('embed') !== 'true') return response;
  const webappUrl = process.env.WEBAPP_URL || 'http://localhost:3000';
  if (!toSignIn(response, webappUrl)) return response;
  const page = noSessionFramePage(url, webappUrl);
  for (const cookie of response.headers.getSetCookie()) page.headers.append('Set-Cookie', cookie);
  return page;
};

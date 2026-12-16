import { redirect } from 'react-router';

import { getAuthSession } from '@classmoji/auth/server';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import { COURSERA_FRAME_ORIGINS, frameAncestorsDirective } from '@classmoji/utils/lti-frame';
import type { Route } from './+types/route';

/**
 * GET /lti/embed?link=<course link id>&page=<slug>|deck=<slug>&item=<url>
 *
 * The page a Classmoji plugin item frames inside Coursera (coursera.org, then
 * the plugin's own frame, then this). A course author makes any page or deck
 * a plugin item or an LTI item, item by item; this page serves the plugin
 * kind and changes nothing for LTI items.
 *
 * No gate of its own, and it reads only a confined launch session
 * (`allowConfined`):
 *  - a launch session of the course link the plugin names (`link`, compared
 *    with the session's own course link, nothing read for it) goes on to the
 *    page or deck its slug names in that session's classroom
 *    (`resolveEmbedItem`), or the class home when none matches;
 *  - anything else (no session, a full session, a launch session of another
 *    course link, a link that does not exist) gets the same card, read from
 *    nothing: "Continue" first, which asks the browser for its storage access
 *    (Safari asks once per site, then a tap each load) and loads the page
 *    again; then "Open Classmoji once", the course's LTI item (`item`, a
 *    `https://www.coursera.org/` URL only) in a new tab, the first-party
 *    visit Safari needs. A refused request leaves the card as it is.
 *
 * Coursera's hashed user id is never read: it comes unsigned. The redirect
 * targets are built from rows found in the session's own classroom, never
 * from the request.
 *
 * Framed by Coursera's origins only (`COURSERA_FRAME_ORIGINS`); never cached
 * or indexed. Writes nothing, so no audit row.
 */

const HEADERS = {
  'Content-Security-Policy': frameAncestorsDirective(COURSERA_FRAME_ORIGINS),
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
};

/** The course's LTI item the card links to: a `https://www.coursera.org/` URL, normalised, or null. */
export function courseraItemUrl(value: string | null): string | null {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.host !== 'www.coursera.org') return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

const param = (url: URL, name: string, max: number): string | null => {
  const value = url.searchParams.get(name)?.trim();
  return value && value.length <= max ? value : null;
};

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);

/**
 * The card's script. Continue's click handler asks for storage access before
 * anything else (Safari grants it only inside the tap's gesture), then loads
 * the page again; a refusal does nothing.
 */
export const CONTINUE_SCRIPT = `(function () {
  var button = document.getElementById('continue');
  if (typeof document.requestStorageAccess !== 'function') {
    button.addEventListener('click', function () { location.reload(); });
    return;
  }
  button.addEventListener('click', function () {
    document.requestStorageAccess().then(function () { location.reload(); }, function () {});
  });
})();`;

const CARD_STYLE = `
  :root { color-scheme: light dark; }
  html, body { margin: 0; }
  body {
    font: 15px/1.5 'Mona Sans', system-ui, -apple-system, sans-serif;
    color: #24292f; background: #fff;
    display: flex; justify-content: center; padding: 32px 16px;
  }
  main { max-width: 360px; text-align: center; }
  button {
    font: inherit; font-weight: 600; padding: 9px 22px; border: 0; border-radius: 8px;
    background: #1f6feb; color: #fff; cursor: pointer;
  }
  button:hover { background: #1a5fd0; }
  button:focus-visible { outline: 2px solid #1f6feb; outline-offset: 2px; }
  p { margin: 12px 0 0; font-size: 13px; color: #57606a; }
  a { color: inherit; text-decoration: underline; }
  @media (prefers-color-scheme: dark) {
    body { color: #e6edf3; background: #0d1117; }
    button { background: #388bfd; }
    button:hover { background: #4d97fd; }
    button:focus-visible { outline-color: #388bfd; }
    p { color: #8b949e; }
  }
`;

/** The card, the same for everyone it is shown to. */
export function embedCard(itemUrl: string | null): string {
  const open = itemUrl
    ? `<a href="${escapeHtml(itemUrl)}" target="_blank" rel="noopener noreferrer">Open Classmoji once</a> to see it here.`
    : 'Open Classmoji once from this course to see it here.';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Classmoji</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<main>
<button id="continue" type="button">Continue</button>
<p>${open}</p>
</main>
<script>${CONTINUE_SCRIPT}</script>
</body>
</html>`;
}

export const loader = async ({ request, url }: Route.LoaderArgs) => {
  const link = param(url, 'link', 64);
  const authData = await getAuthSession(request, { allowConfined: true }).catch(() => null);
  const confined = authData?.confined ?? null;

  if (confined && link && confined.courseLinkId === link) {
    const target = await ltiLaunch.resolveEmbedItem(confined, {
      page: param(url, 'page', 200),
      deck: param(url, 'deck', 200),
    });
    const location =
      'slideId' in target
        ? `${(process.env.SLIDES_URL || 'http://localhost:6500').replace(/\/+$/, '')}/${encodeURIComponent(target.slideId)}`
        : target.path;
    throw redirect(location, { headers: HEADERS });
  }

  return new Response(embedCard(courseraItemUrl(url.searchParams.get('item'))), {
    status: 200,
    headers: { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8' },
  });
};

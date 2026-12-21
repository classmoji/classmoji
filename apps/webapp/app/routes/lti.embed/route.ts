import { redirect } from 'react-router';

import { embedSession } from '@classmoji/auth/server';
import * as ltiLaunch from '@classmoji/services/lti-launch';
import { frameAncestorsDirective } from '@classmoji/utils/lti-frame';
import type { Route } from './+types/route';
import {
  CARD_REFERRER_POLICY,
  FRAME_SOURCES,
  courseraItemUrl,
  embedCard,
  embedTabUrl,
} from './card.server';

/**
 * GET /lti/embed?link=<course link id>&page=<slug>|deck=<slug>&item=<url>
 *
 * The page a Classmoji plugin item frames inside Coursera (coursera.org, then
 * the plugin's own frame, then this). A course author makes any page or deck
 * a plugin item or an LTI item, item by item; this page serves the plugin
 * kind and changes nothing for LTI items.
 *
 * No gate of its own, and it reads only a confined launch session
 * (`embedSession`, `allowConfined`):
 *  - a launch session of the course link the plugin names (`link`, compared
 *    with the session's own course link, nothing read for it) goes on to the
 *    page or deck its slug names in that session's classroom
 *    (`resolveEmbedItem`), or the class home when none matches;
 *  - anything else (no session, a full session, a launch session of another
 *    course link) gets the same card for that link: "Continue" first, which
 *    asks the browser for its storage access (Safari asks once per site,
 *    then a tap each load) and loads the page again; then "Open <class>
 *    once", the course's LTI item (`item`, a `https://www.coursera.org/` URL
 *    only) in a new tab, the first-party visit Safari needs. When the browser
 *    refuses the storage access, the card says it blocked Classmoji there and
 *    offers this item's own address in a new tab (`embedTabUrl`), where the
 *    browser's own launch session opens it; there, top level (`Sec-Fetch-Dest:
 *    document`), the card is "Open <class> once" alone. The class is the
 *    one the link opens (`embedClassName`: an approved, enabled link; its id
 *    is unguessable, and the plugin's frame holds it because the course's
 *    author put it there); a link that names none says "Classmoji". A
 *    refused request leaves the card as it is.
 *
 * Coursera's hashed user id is never read: it comes unsigned. The redirect
 * targets are built from rows found in the session's own classroom, never
 * from the request.
 *
 * In the frame, the first read of that launch session through the
 * first-party cookies (storage access) sets the frame's copy of it, a
 * partitioned session cookie the frames of our hosts inside it read with no
 * storage access of their own; a frame cookie that reads no launch session of
 * the link gives way to that copy in the same response, or is expired
 * (`embedSession`). No audit row, by the maintainers' decision (docs/audit.md):
 * the copy is the same learner's own session for the same classroom and course
 * link, with the same expiry.
 *
 * Framed by Coursera's origins only (`COURSERA_FRAME_ORIGINS`); never cached
 * or indexed.
 */

const HEADERS = {
  'Content-Security-Policy': frameAncestorsDirective(FRAME_SOURCES),
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': CARD_REFERRER_POLICY,
};

const param = (url: URL, name: string, max: number): string | null => {
  const value = url.searchParams.get(name)?.trim();
  return value && value.length <= max ? value : null;
};

export const loader = async ({ request, url }: Route.LoaderArgs) => {
  const link = param(url, 'link', 64);
  const page = param(url, 'page', 200);
  const deck = param(url, 'deck', 200);
  const { confined, setCookies } = await embedSession(request, link);

  if (confined) {
    const location = await ltiLaunch.resolveEmbedItem(confined, { page, deck });
    const headers = new Headers(HEADERS);
    for (const cookie of setCookies) headers.append('Set-Cookie', cookie);
    throw redirect(location, { headers });
  }

  const item = courseraItemUrl(url.searchParams.get('item'));
  const card = embedCard(
    item,
    await ltiLaunch.embedClassName(link).catch(() => null),
    embedTabUrl({ link, page, deck, item }),
    { topLevel: request.headers.get('sec-fetch-dest') === 'document' }
  );
  for (const cookie of setCookies) card.headers.append('Set-Cookie', cookie);
  return card;
};

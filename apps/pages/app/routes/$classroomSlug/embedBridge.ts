/**
 * The embed bridge: how a page rendered inside the webapp's reader tells its
 * host where it just went.
 *
 * The webapp frames this app (`?embed=true`) for the peek drawer and the docked
 * Pages view. Those panels show a header title and an "open on the site" button
 * that must follow the reader as they click through the authored page
 * directory — but the frame is cross-origin, so the only channel is
 * postMessage, and postMessage without a concrete `targetOrigin` broadcasts to
 * whoever happens to be embedding.
 *
 * WHERE THE TARGET ORIGIN COMES FROM — the decision worth reading twice.
 * The embed URL carries `?parentOrigin=`, but that is a CLAIM by whoever built
 * the URL, and anyone can frame this app with any query string they like. So it
 * is treated as an assertion to check, never as the answer: the authority is
 * WEBAPP_URL, this app's own server configuration.
 *
 *   - no WEBAPP_URL configured → the bridge is inert (no messages at all);
 *   - parentOrigin absent      → post to the configured webapp origin;
 *   - parentOrigin matches     → same thing, now corroborated;
 *   - parentOrigin differs     → post NOTHING. Someone is framing us and
 *                                claiming to be an origin we are not deployed
 *                                against; the honest response is silence.
 *
 * The alternative — trusting the param behind a "looks like localhost or our
 * base domain" allowlist — would have to guess at what counts as ours, and
 * every such guess is one hostname registration away from being wrong.
 * document.referrer is worse still: it is empty under common referrer policies
 * and degrades to this app's own origin after any in-frame navigation.
 */
import { parseRoleCeiling } from '../../utils/roleCeiling.ts';

export const PAGE_NAV_MESSAGE = 'classmoji:page-nav';
export const PAGE_ESC_MESSAGE = 'classmoji:page-esc';
export const PAGE_COVER_MESSAGE = 'classmoji:page-cover';
export const PAGE_HEIGHT_MESSAGE = 'classmoji:page-height';
export const PAGE_SCROLL_MESSAGE = 'classmoji:page-scroll';

/**
 * Escape belongs to the host's drawer, but focus is in this framed document,
 * so the keydown never reaches it: `post` forwards the intent (the caller
 * sends `PAGE_ESC_MESSAGE`) rather than acting on it, UNLESS something in
 * this document already handled the Escape (`defaultPrevented`). In the peek
 * drawer a staff user's page is still editable, and BlockNote calls
 * preventDefault on every Escape it consumes (closing a menu, blurring); a
 * dialog here (`useDialogKeys`) keeps its Escape from ever reaching the
 * window, and a combobox closing its list prevents it. Left unchecked, that
 * Escape would close the whole drawer and discard typed edits. Listens on
 * `win` in the bubble phase; returns the cleanup.
 */
export function forwardPageEscape(win: Window, post: () => void): () => void {
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    post();
  };
  win.addEventListener('keydown', onKey);
  return () => win.removeEventListener('keydown', onKey);
}

/**
 * The Lexicon page is on screen (it is no page, so it has no `page-nav`: a
 * host that takes every nav's `pageId` as a page would follow a page that
 * does not exist). A host that knows it titles its header "Lexicon"; any
 * other ignores it.
 */
export const LEXICON_NAV_MESSAGE = 'classmoji:lexicon-nav';

export interface EmbedLexiconNavMessage {
  type: typeof LEXICON_NAV_MESSAGE;
  classroomSlug: string;
  title: string;
}

export function buildLexiconNavMessage({
  classroomSlug,
}: {
  classroomSlug: string;
}): EmbedLexiconNavMessage {
  return { type: LEXICON_NAV_MESSAGE, classroomSlug, title: 'Lexicon' };
}

export interface EmbedNavMessage {
  type: typeof PAGE_NAV_MESSAGE;
  classroomSlug: string;
  pageId: string;
  pageSlug: string | null;
  title: string;
}

/**
 * The page's cover, for a host that draws it itself (the webapp's page editor
 * window puts it behind its own chrome). `url` is the display URL the cover is
 * drawn with, null when the page has none; `position` is its vertical focus,
 * 0 to 100, as the in-page cover uses it.
 */
export interface EmbedCoverMessage {
  type: typeof PAGE_COVER_MESSAGE;
  classroomSlug: string;
  pageId: string;
  url: string | null;
  position: number;
}

export function buildCoverMessage({
  classroomSlug,
  pageId,
  url,
  position,
}: {
  classroomSlug: string;
  pageId: string;
  url: string | null;
  position: number;
}): EmbedCoverMessage {
  return { type: PAGE_COVER_MESSAGE, classroomSlug, pageId, url, position };
}

/**
 * This document's full content height, for a host that sizes its iframe to
 * match instead of giving it a fixed viewport and its own internal scrollbar
 * (the webapp's page editor window, `?autoHeight=true`: the card grows with
 * the page, and the webapp's own window scrolls it — the same as its other
 * large cards). In px, the whole document's height, not just what currently
 * fits on screen.
 */
export interface EmbedHeightMessage {
  type: typeof PAGE_HEIGHT_MESSAGE;
  classroomSlug: string;
  height: number;
}

export function buildHeightMessage({
  classroomSlug,
  height,
}: {
  classroomSlug: string;
  height: number;
}): EmbedHeightMessage {
  return { type: PAGE_HEIGHT_MESSAGE, classroomSlug, height };
}

/**
 * Ask the host to scroll so that `top` — a position in THIS document's own
 * pixel coordinates, the same space `EmbedHeightMessage` and
 * `parseViewportMessage` use — lands near the top of the real browser
 * viewport. Only useful once the host owns scrolling (`autoHeight`): a click
 * that should jump to a spot in the document (a comment thread, a
 * page-outline heading) cannot do it with a plain local `scrollIntoView`
 * there, because that call never reaches across the cross-origin frame
 * boundary into the host's own scroll container (`CommentsHost.tsx`,
 * `PageOutline.tsx`). The host computes the actual landing position from its
 * own real viewport size — `align`/`offset` describe the intent, not a pixel
 * value this document could get wrong by guessing at that size itself.
 */
export interface EmbedScrollMessage {
  type: typeof PAGE_SCROLL_MESSAGE;
  classroomSlug: string;
  top: number;
  /** 'start': `top` lands `offset`px below the viewport's top. 'center': `top` lands centered. */
  align: 'start' | 'center';
  offset: number;
}

export function buildScrollMessage({
  classroomSlug,
  top,
  align,
  offset = 0,
}: {
  classroomSlug: string;
  top: number;
  align: 'start' | 'center';
  offset?: number;
}): EmbedScrollMessage {
  return { type: PAGE_SCROLL_MESSAGE, classroomSlug, top: Math.max(0, top), align, offset };
}

export const PAGE_VIEWPORT_MESSAGE = 'classmoji:page-viewport';

/**
 * Parse a message FROM the host: the slice of this document's (tall,
 * `autoHeight`) box that is currently inside the browser's viewport, in this
 * document's own pixel coordinates. A floating control (the comments
 * launcher, the live-sync pill) uses it to track where the user is actually
 * looking, since `position: fixed` in here is fixed to OUR rendering box —
 * which the host's own scrolling now carries bodily, there being no internal
 * viewport left inside the frame to be fixed within. Clamped to this
 * document's real height: a stale message from a frame this host has since
 * resized away from must not place a control past where the page ends.
 */
export function parseViewportMessage(
  data: unknown,
  classroomSlug: string
): { visibleTop: number; visibleBottom: number } | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  if (raw.type !== PAGE_VIEWPORT_MESSAGE) return null;
  if (raw.classroomSlug !== classroomSlug) return null;
  const top = Number(raw.visibleTop);
  const bottom = Number(raw.visibleBottom);
  if (!Number.isFinite(top) || !Number.isFinite(bottom)) return null;
  const max = typeof document !== 'undefined' ? document.documentElement.scrollHeight : Infinity;
  return {
    visibleTop: Math.min(max, Math.max(0, top)),
    visibleBottom: Math.min(max, Math.max(0, bottom)),
  };
}

/** Origin half of a URL, or null when it is missing/unparseable. */
function originOf(value: string | null | undefined): string | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * The one origin this document may postMessage to, or null to stay silent.
 *
 * Pure: the caller passes the request's `parentOrigin` param and the server's
 * WEBAPP_URL, so the whole decision is testable without a browser.
 */
export function resolveEmbedParentOrigin({
  isEmbedded,
  parentOriginParam,
  webappUrl,
}: {
  isEmbedded: boolean;
  parentOriginParam?: string | null;
  webappUrl?: string | null;
}): string | null {
  if (!isEmbedded) return null;

  const authority = originOf(webappUrl);
  if (!authority) return null;

  const claimed = originOf(parentOriginParam);
  if (claimed && claimed !== authority) return null;

  return authority;
}

/** The nav ping for the page currently on screen. */
export function buildNavMessage({
  classroomSlug,
  page,
}: {
  classroomSlug: string;
  page: { id: string; title?: string | null; slug?: string | null };
}): EmbedNavMessage {
  return {
    type: PAGE_NAV_MESSAGE,
    classroomSlug,
    pageId: page.id,
    pageSlug: page.slug ?? null,
    title: page.title ?? '',
  };
}

/**
 * Build an in-frame href to another page that PRESERVES the embed context.
 *
 * In-frame navigation (a pageLink block click, a NavGrid page anchor) must keep
 * the reader inside the chrome-less embed. The failure this exists to prevent:
 * a bare `/{slug}/{pageId}` commits the pages app's full `PagesLayout` inside
 * the 720px drawer, popping the editor sidebar, before the sticky-embed effect
 * can repair the URL.
 *
 * It forwards ONLY the embed params `embedParams` names from the current
 * search (the frame, its theme and sizing, and the host's role ceiling) —
 * never the whole query string. `preview`/`notice`/`auto_merged` are per-page
 * staff state (the editor's unsaved-preview flow) that must not ride to another
 * page. And `embed` is FORWARDED, not forced: `PageLinkBlock` also renders in
 * the canonical pages app (staff editing at the pages host directly), where the
 * search carries no `embed` and the click must keep the full chrome. Forcing it
 * would dump a canonical editor into chrome-less embed mode.
 */
export function buildEmbeddedPageHref(
  classroomSlug: string,
  pageId: string,
  currentSearch: string
): string {
  const path = `/${encodeURIComponent(classroomSlug)}/${encodeURIComponent(pageId)}`;
  const qs = embedParams(currentSearch).toString();
  return qs ? `${path}?${qs}` : path;
}

/** The embed params `buildEmbeddedPageHref` forwards from the current search, and no others. */
function embedParams(currentSearch: string): URLSearchParams {
  const incoming = new URLSearchParams(currentSearch);
  const params = new URLSearchParams();
  if (incoming.get('embed') === 'true') params.set('embed', 'true');
  const parentOrigin = incoming.get('parentOrigin');
  if (parentOrigin) params.set('parentOrigin', parentOrigin);
  // Only the two real values forward; anything else (an unknown preset, an
  // empty string) falls through to the iframe's prefers-color-scheme default.
  const theme = incoming.get('theme');
  if (theme === 'light' || theme === 'dark') params.set('theme', theme);
  // The host draws the cover (the webapp's editor window): it stays so across
  // in-frame navigation, or the next page would draw its own as well.
  if (incoming.get('coverHost') === 'true') params.set('coverHost', 'true');
  // The host sizes its iframe to this document's content (same editor
  // window): stays so across in-frame navigation too, or the next page would
  // get a fixed-height iframe with its own internal scrollbar back.
  if (incoming.get('autoHeight') === 'true') params.set('autoHeight', 'true');
  // The host's role ceiling (the webapp's `/student` and `/assistant` views):
  // the next page or the Lexicon page clamps its viewer by it too, so a link
  // never leaves the role the host shows. Only a ceiling `parseRoleCeiling`
  // accepts is kept.
  const ceiling = parseRoleCeiling(incoming.get('roleCeiling'));
  if (ceiling) params.set('roleCeiling', ceiling);
  return params;
}

/** The Lexicon page's path segment: `/{classroomSlug}/lexicon`. */
export const LEXICON_SEGMENT = 'lexicon';

const TERM_ANCHOR_PREFIX = 'term-';

/** The id of a term's entry on the Lexicon page (`#term-<id>`). */
export const termAnchorId = (termId: string) => `${TERM_ANCHOR_PREFIX}${termId}`;

/**
 * The term an address's hash names (`#term-<id>`, percent-encoded or not),
 * or null: any other hash, an empty id, or one that is not valid
 * percent-encoding (`#%`), which names nothing.
 */
export function termIdFromHash(hash: string): string | null {
  let raw: string;
  try {
    raw = decodeURIComponent(hash.replace(/^#/, ''));
  } catch {
    return null;
  }
  if (!raw.startsWith(TERM_ANCHOR_PREFIX)) return null;
  return raw.slice(TERM_ANCHOR_PREFIX.length) || null;
}

/**
 * The Lexicon page, optionally at one term's entry, keeping the embed
 * context the way `buildEmbeddedPageHref` does (its rules, its params, the
 * host's `roleCeiling` among them: an owner reading through the webapp's
 * `/student` frame lands on the student's Lexicon, never on the term
 * controls). Used by the page's own links and by the reader card's "Open in
 * lexicon".
 */
export function buildEmbeddedLexiconHref(
  classroomSlug: string,
  currentSearch: string,
  termId?: string | null
): string {
  const path = `/${encodeURIComponent(classroomSlug)}/${LEXICON_SEGMENT}`;
  const qs = embedParams(currentSearch).toString();
  const hash = termId ? `#${encodeURIComponent(termAnchorId(termId))}` : '';
  return `${path}${qs ? `?${qs}` : ''}${hash}`;
}

/**
 * Resolve a NavGrid page anchor to the URL this embedded document should go to.
 *
 * NavGridStatic emits `href="#"` + `data-page-id` and leaves resolution to its
 * consumer (that is the documented export contract — see NavGridBlock). The
 * class-site renderer is one consumer; the embedded reader is the other, and
 * without this the authored hub — the thing the docked Pages view exists to
 * show — would be a grid of dead links.
 *
 * Shares `buildEmbeddedPageHref` with the pageLink block so the two in-frame
 * navigation paths cannot drift on which params survive. The caller passes the
 * live `window.location.search`; the pure default keeps this testable.
 *
 * Returns null when the element is not a page anchor, so ordinary links and
 * external entries are left completely alone.
 */
export function resolveNavGridHref(
  anchor: { getAttribute: (name: string) => string | null } | null,
  classroomSlug: string,
  currentSearch = ''
): string | null {
  if (!anchor) return null;
  if (anchor.getAttribute('data-kind') !== 'page') return null;
  const pageId = anchor.getAttribute('data-page-id');
  if (!pageId) return null;
  return buildEmbeddedPageHref(classroomSlug, pageId, currentSearch);
}

/**
 * Pure link + postMessage logic for the in-app page reader (Option C).
 *
 * Everything in this file is a plain function of its arguments so the three
 * decisions that are easy to get subtly wrong are unit-testable without a
 * browser:
 *   1. where the ↗ button points (class site vs in-app full view);
 *   2. what URL the panel iframes;
 *   3. which window messages the panel is allowed to believe.
 *
 * (3) is the security-relevant one. The panel updates its own header and its
 * ↗ target from messages the embedded document sends, so an unchecked
 * `message` listener would let ANY page in ANY frame retitle the drawer and
 * repoint its outbound link.
 */
import { withNavFrom } from '~/utils/navFrom';

/** The nav ping the embedded pages app sends on every route change. */
export interface PageNavMessage {
  type: 'classmoji:page-nav';
  classroomSlug: string;
  pageId: string;
  pageSlug: string | null;
  title: string;
}

/** The header title while the frame shows the class's Lexicon page. */
export const LEXICON_TITLE = 'Lexicon';

/**
 * The reader's page ref for the class's Lexicon page: `/{class}/lexicon` in
 * the pages app, a route of its own that no page id or slug reaches.
 */
export const LEXICON_PAGE_REF = 'lexicon';

/**
 * The embedded pages app is showing the class's Lexicon page, which is no
 * page: the host names it in its header and hides what belongs to a page (its
 * ↗ link, its status and settings) until the next `page-nav`.
 */
export interface LexiconNavMessage {
  type: 'classmoji:lexicon-nav';
  classroomSlug: string;
  title: string;
}

/** Escape pressed while focus was inside the iframe. */
export interface PageEscMessage {
  type: 'classmoji:page-esc';
}

/**
 * The page's cover, sent when the host asked to draw it (`coverHost`). `url` is
 * null when the page has none. Untrusted like every message: `parseMessage`
 * keeps only an http(s) URL and a position clamped to 0 to 100.
 */
export interface PageCoverMessage {
  type: 'classmoji:page-cover';
  classroomSlug: string;
  pageId: string;
  url: string | null;
  position: number;
}

/**
 * The embedded document's full content height (px), sent when the host asked
 * for it (`autoHeight`) so it can size its iframe to match instead of giving
 * it a fixed viewport and an internal scrollbar.
 */
export interface PageHeightMessage {
  type: 'classmoji:page-height';
  classroomSlug: string;
  height: number;
}

/**
 * Ask this host to scroll so that `top` — a position in the embedded
 * document's own pixel coordinates — lands near the top of the real browser
 * viewport. Sent when the embedded document cannot do it itself: a click
 * that should jump to a spot in a tall, `autoHeight` document (a comment
 * thread, a page-outline heading) calls `scrollIntoView` there, but that
 * never reaches across this cross-origin frame boundary into the host's own
 * scroll container, which is what actually needs to move once the host owns
 * scrolling (apps/pages' `CommentsHost.tsx`, `PageOutline.tsx`).
 */
export interface PageScrollMessage {
  type: 'classmoji:page-scroll';
  classroomSlug: string;
  top: number;
  align: 'start' | 'center';
  offset: number;
  /**
   * Sent by the Lexicon page (its jump to a term), which posts it before
   * its `lexicon-nav`: the reader counts the Lexicon page as shown from this
   * message on, so that nav does not undo the jump. Only such a jump is
   * held for the frame's next height report (`useFrameJump`).
   */
  lexicon: boolean;
}

/**
 * The embedded document read no session (the pages app's answer to a reader
 * frame it would otherwise send to sign-in, which no frame shows): the host
 * offers the page in a new tab instead of waiting for it.
 */
export interface PageNoSessionMessage {
  type: 'classmoji:page-no-session';
  classroomSlug: string;
}

export type PagesMessage =
  | PageNoSessionMessage
  | PageNavMessage
  | LexiconNavMessage
  | PageEscMessage
  | PageCoverMessage
  | PageHeightMessage
  | PageScrollMessage;

/**
 * The slice of the embedded document's (tall, `autoHeight`) box that is
 * currently inside the browser's viewport, in THAT document's own pixel
 * coordinates — sent host → iframe so its floating controls (the comments
 * launcher, the live-sync pill) can track where the user is actually
 * looking. `position: fixed` inside the frame is fixed to the frame's own
 * rendering box, which this window's scrolling now carries bodily (the
 * frame has no internal viewport of its own once it is sized to its content).
 */
export interface PageViewportMessage {
  type: 'classmoji:page-viewport';
  classroomSlug: string;
  visibleTop: number;
  visibleBottom: number;
}

export function buildViewportMessage({
  classroomSlug,
  visibleTop,
  visibleBottom,
}: {
  classroomSlug: string;
  visibleTop: number;
  visibleBottom: number;
}): PageViewportMessage {
  return {
    type: 'classmoji:page-viewport',
    classroomSlug,
    visibleTop: Math.max(0, visibleTop),
    visibleBottom: Math.max(0, visibleBottom),
  };
}

/** The origin half of a configured URL, or null when it is unusable. */
export function originOf(rawUrl: string | null | undefined): string | null {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * The `allow` of a frame that shows a page, and a deck opened from it: the code
 * blocks' Copy buttons, and full screen for an exercise's output. Full screen
 * names both apps, since without a list it covers only the origin of the
 * frame's `src` and stops applying once the frame goes on to another.
 */
export function pageFrameAllow(pagesUrl: string, slidesUrl: string | null): string {
  const origins = [originOf(pagesUrl), originOf(slidesUrl)].filter(origin => origin !== null);
  return ['clipboard-write', ...(origins.length ? [`fullscreen ${origins.join(' ')}`] : [])].join(
    '; '
  );
}

/**
 * The public URL of a page on the class site.
 *
 * Null is the meaningful answer, not a failure: no site, site switched off, or
 * a page that is members-only/draft all land here, and every caller treats that
 * as "there is no site link for this — use the app".
 */
export function sitePageUrl(siteOrigin: string | null, slug: string | null | undefined): string {
  if (!siteOrigin || !slug) return '';
  return `${siteOrigin}/${encodeURIComponent(slug)}`;
}

/**
 * The in-app reader URL for a page, e.g. `/student/cs52/pages/{id}`.
 *
 * `from` (a `~/constants/routes.ts` section, e.g. `'calendar'`) is the nav
 * section this URL is reached from, applied with `withNavFrom` so the page's
 * own breadcrumb (`navFromItem` on the far end) can lead back there instead of
 * falling back to a generic "Pages" crumb — the same convention the
 * assignment/quiz/grading pages already use for a multi-entry-point page.
 * Omit where there is truly nowhere more specific to name.
 */
export function inAppPageUrl(
  rolePath: string,
  classSlug: string,
  pageId: string,
  from?: string | null
): string {
  const prefix = rolePath.startsWith('/') ? rolePath : `/${rolePath}`;
  const url = `${prefix}/${classSlug}/pages/${pageId}`;
  return from ? withNavFrom(url, from) : url;
}

/**
 * The class's Lexicon page in the pages app, e.g. `https://pages…/cs52/lexicon`.
 * `roleCeiling` clamps the viewer as `buildEmbedUrl`'s does: a staff member
 * browsing the student or assistant view gets that role's Lexicon page.
 */
export function lexiconPageUrl(
  pagesUrl: string,
  classSlug: string,
  roleCeiling?: 'ASSISTANT' | 'STUDENT'
): string {
  const base = String(pagesUrl ?? '').replace(/\/+$/, '');
  const url = `${base}/${encodeURIComponent(classSlug)}/lexicon`;
  return roleCeiling ? `${url}?${new URLSearchParams({ roleCeiling })}` : url;
}

/**
 * A page in the pages app, as a tab opens it (no embed params), e.g.
 * `https://pages…/cs52/{id}`. `roleCeiling` clamps the viewer as
 * `buildEmbedUrl`'s does.
 */
export function readerPageUrl({
  pagesUrl,
  classSlug,
  pageRef,
  roleCeiling,
}: {
  pagesUrl: string;
  classSlug: string;
  pageRef: string;
  roleCeiling?: 'ASSISTANT' | 'STUDENT';
}): string {
  const base = String(pagesUrl ?? '').replace(/\/+$/, '');
  const url = `${base}/${encodeURIComponent(classSlug)}/${encodeURIComponent(pageRef)}`;
  return roleCeiling ? `${url}?${new URLSearchParams({ roleCeiling })}` : url;
}

/**
 * How long a reader frame may show its placeholder before the panel adds
 * "Open this page in a new tab" beside it. The reader still replaces the
 * placeholder whenever it loads.
 */
export const READER_FALLBACK_MS = 15_000;

/**
 * Where the ↗ button opens.
 *
 * Site URL when the page is actually servable there, otherwise the in-app full
 * view. Never a dead link: a members-only page reached through the drawer still
 * has somewhere useful to open, it is just inside the app.
 */
export function resolveOpenTarget({
  siteOrigin,
  siteSlugByPageId,
  pageId,
  fallbackUrl,
}: {
  siteOrigin: string | null;
  siteSlugByPageId: Record<string, string>;
  pageId: string | null;
  fallbackUrl: string;
}): { url: string; isSite: boolean } {
  const slug = pageId ? siteSlugByPageId[pageId] : undefined;
  const url = sitePageUrl(siteOrigin, slug);
  return url ? { url, isSite: true } : { url: fallbackUrl, isSite: false };
}

/**
 * The iframe src for the panel.
 *
 * `parentOrigin` is passed so the embedded app can CHECK that its embedder is
 * the origin its own server config says the webapp lives at. It is a claim to
 * be verified, never the authority — see resolveEmbedParentOrigin in apps/pages.
 *
 * `theme` is the webapp's RESOLVED appearance ('light'/'dark', never 'system').
 * The embedded reader otherwise themes itself from prefers-color-scheme alone,
 * which disagrees with the app whenever the user's chosen theme differs from
 * their OS. Passing it (embed only) lets the reader match the surrounding app.
 * Public class-site pages carry no theme and stay OS-driven.
 */
export function buildEmbedUrl({
  pagesUrl,
  classSlug,
  pageRef,
  parentOrigin,
  theme,
  coverHost = false,
  autoHeight = false,
  roleCeiling,
  comments = true,
}: {
  pagesUrl: string;
  classSlug: string;
  pageRef: string;
  parentOrigin?: string | null;
  theme?: 'light' | 'dark' | null;
  /** The host draws the page's cover itself; the frame sends it out instead. */
  coverHost?: boolean;
  /**
   * The host sizes its iframe to this document's content instead of giving it
   * a fixed viewport height and its own internal scrollbar.
   */
  autoHeight?: boolean;
  /**
   * Compute capability as if the viewer's role were no higher than this,
   * regardless of their real session role — never raises capability, only
   * ever lowers it. This is what lets an owner or teacher browsing through
   * `/student/...` or `/assistant/...` (an intentional, documented way to see
   * what that role actually sees) genuinely see that role's page view —
   * without it the pages app decides editing capability from the viewer's
   * real database role alone, which hands an owner their own editor back no
   * matter which prefix embedded the page. Mirrors the MCP's own
   * `X-Classmoji-Role-Ceiling` header (`apps/mcp/src/authz/pure.ts`): same
   * identity, only a lower effective role. Omitted = no ceiling.
   */
  roleCeiling?: 'ASSISTANT' | 'STUDENT';
  /** False drops comments entirely from this embed — no button, no fetch. */
  comments?: boolean;
}): string {
  const base = String(pagesUrl ?? '').replace(/\/+$/, '');
  const params = new URLSearchParams({ embed: 'true' });
  if (parentOrigin) params.set('parentOrigin', parentOrigin);
  if (theme) params.set('theme', theme);
  if (coverHost) params.set('coverHost', 'true');
  if (autoHeight) params.set('autoHeight', 'true');
  if (roleCeiling) params.set('roleCeiling', roleCeiling);
  if (!comments) params.set('comments', 'false');
  return `${base}/${encodeURIComponent(classSlug)}/${encodeURIComponent(pageRef)}?${params}`;
}

/** Structural check — the wire format is untrusted even after the origin matches. */
function parseMessage(data: unknown): PagesMessage | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;

  if (raw.type === 'classmoji:page-esc') return { type: 'classmoji:page-esc' };

  if (raw.type === 'classmoji:page-no-session') {
    if (typeof raw.classroomSlug !== 'string' || !raw.classroomSlug) return null;
    return { type: 'classmoji:page-no-session', classroomSlug: raw.classroomSlug };
  }

  if (raw.type === 'classmoji:page-cover') {
    if (typeof raw.pageId !== 'string' || !raw.pageId) return null;
    if (typeof raw.classroomSlug !== 'string' || !raw.classroomSlug) return null;
    let url: string | null = null;
    if (typeof raw.url === 'string' && raw.url) {
      try {
        const parsed = new URL(raw.url);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
        url = parsed.href;
      } catch {
        return null;
      }
    }
    const position = Number(raw.position);
    return {
      type: 'classmoji:page-cover',
      classroomSlug: raw.classroomSlug,
      pageId: raw.pageId,
      url,
      position: Number.isFinite(position) ? Math.min(100, Math.max(0, position)) : 50,
    };
  }

  if (raw.type === 'classmoji:page-height') {
    if (typeof raw.classroomSlug !== 'string' || !raw.classroomSlug) return null;
    const height = Number(raw.height);
    if (!Number.isFinite(height) || height < 0) return null;
    return {
      type: 'classmoji:page-height',
      classroomSlug: raw.classroomSlug,
      // A bound, not a real limit — just keeps a broken or hostile frame from
      // asking the webapp to render an iframe absurdly tall.
      height: Math.min(height, 20000),
    };
  }

  if (raw.type === 'classmoji:page-scroll') {
    if (typeof raw.classroomSlug !== 'string' || !raw.classroomSlug) return null;
    const top = Number(raw.top);
    if (!Number.isFinite(top) || top < 0) return null;
    const offset = Number(raw.offset);
    return {
      type: 'classmoji:page-scroll',
      classroomSlug: raw.classroomSlug,
      top,
      align: raw.align === 'center' ? 'center' : 'start',
      offset: Number.isFinite(offset) ? offset : 0,
      lexicon: raw.lexicon === true,
    };
  }

  if (raw.type === 'classmoji:lexicon-nav') {
    if (typeof raw.classroomSlug !== 'string' || !raw.classroomSlug) return null;
    return {
      type: 'classmoji:lexicon-nav',
      classroomSlug: raw.classroomSlug,
      title: typeof raw.title === 'string' && raw.title ? raw.title : LEXICON_TITLE,
    };
  }

  if (raw.type !== 'classmoji:page-nav') return null;
  if (typeof raw.pageId !== 'string' || !raw.pageId) return null;
  if (typeof raw.classroomSlug !== 'string' || !raw.classroomSlug) return null;

  return {
    type: 'classmoji:page-nav',
    classroomSlug: raw.classroomSlug,
    pageId: raw.pageId,
    pageSlug: typeof raw.pageSlug === 'string' && raw.pageSlug ? raw.pageSlug : null,
    title: typeof raw.title === 'string' ? raw.title : '',
  };
}

/**
 * Accept a window message only if it came from the pages app, in the frame we
 * put there, for the classroom we are actually looking at.
 *
 * All three checks matter:
 *  - `origin` stops any other site in any other frame from talking to us;
 *  - `source` stops a nested/sibling frame on the SAME origin (the pages app
 *    renders user-authored content) from impersonating the panel's document;
 *  - the classroom check stops a page in class A from retitling a panel that is
 *    showing class B.
 */
export function readPagesMessage(
  event: { origin: string; data: unknown; source?: unknown },
  {
    pagesOrigin,
    frameWindow,
    classSlug,
  }: { pagesOrigin: string | null; frameWindow?: unknown; classSlug?: string }
): PagesMessage | null {
  if (!pagesOrigin || event.origin !== pagesOrigin) return null;
  if (frameWindow && event.source !== frameWindow) return null;

  const message = parseMessage(event.data);
  if (!message) return null;
  if (
    (message.type === 'classmoji:page-nav' ||
      message.type === 'classmoji:page-no-session' ||
      message.type === 'classmoji:lexicon-nav' ||
      message.type === 'classmoji:page-cover' ||
      message.type === 'classmoji:page-height' ||
      message.type === 'classmoji:page-scroll') &&
    classSlug &&
    message.classroomSlug !== classSlug
  ) {
    return null;
  }
  return message;
}

/* ------------------------------------------------------------------ *
 * Peek drawer state
 * ------------------------------------------------------------------ */

export interface PeekState {
  open: boolean;
  /** The page the panel was opened on — the deep-link/fallback anchor. */
  pageId: string | null;
  /** The page the iframe is CURRENTLY showing (moves as hub links are clicked). */
  currentPageId: string | null;
  title: string;
  /** The deck the frame shows, opened from a page there (`deck-nav`); null on a page or the Lexicon. */
  deckTitle: string | null;
  /** The role the frame is clamped to (the Lexicon link's view's); none for a page link. */
  roleCeiling: 'ASSISTANT' | 'STUDENT' | null;
  /** The frame shows the class's Lexicon page (opened on it, or a `lexicon-nav` since). */
  showsLexicon: boolean;
  /**
   * The nav section (`~/constants/routes.ts`) the drawer was opened from —
   * carried into the in-app fallback URL's `from` (`inAppPageUrl`) so "Open
   * full page" leads back to where the reader actually was (the calendar, the
   * dashboard, the modules tree), not a generic Pages crumb. Stays put across
   * an in-drawer `nav`: the session's own entry point doesn't change just
   * because the embedded reader followed a link to a different page.
   */
  from: string | null;
}

export type PeekAction =
  | { type: 'open'; pageId: string; title: string; from?: string | null }
  /** Opened on the class's Lexicon page, clamped to the view's role. */
  | { type: 'open-lexicon'; roleCeiling: 'ASSISTANT' | 'STUDENT' | null }
  | { type: 'close' }
  /** The embedded document navigated itself; follow it in the header + ↗. */
  | { type: 'nav'; pageId: string; title: string }
  /** The embedded document shows the class's Lexicon page: the drawer is named after it. */
  | { type: 'lexicon'; title: string }
  /** The embedded document is a deck opened from a page (its title), or a page again (null). */
  | { type: 'deck'; title: string | null };

export const INITIAL_PEEK_STATE: PeekState = {
  open: false,
  pageId: null,
  currentPageId: null,
  title: '',
  deckTitle: null,
  roleCeiling: null,
  showsLexicon: false,
  from: null,
};

export function peekReducer(state: PeekState, action: PeekAction): PeekState {
  switch (action.type) {
    case 'open':
      return {
        open: true,
        pageId: action.pageId,
        currentPageId: action.pageId,
        title: action.title,
        deckTitle: null,
        roleCeiling: null,
        showsLexicon: false,
        from: action.from ?? null,
      };
    case 'open-lexicon':
      // No page is current: ↗ (a page's link) stays hidden until the frame
      // reports one.
      return {
        open: true,
        pageId: LEXICON_PAGE_REF,
        currentPageId: null,
        title: LEXICON_TITLE,
        deckTitle: null,
        roleCeiling: action.roleCeiling,
        showsLexicon: true,
        // The Lexicon's link names no section it was opened from.
        from: null,
      };
    case 'close':
      // Keep nothing: a reopened drawer must not flash the previous page.
      return INITIAL_PEEK_STATE;
    case 'nav':
      // A nav ping from a closed drawer is stale (it can arrive after the
      // iframe unmounts) and must never reopen it.
      if (!state.open) return state;
      return {
        ...state,
        currentPageId: action.pageId,
        title: action.title || state.title,
        deckTitle: null,
        showsLexicon: false,
      };
    case 'lexicon':
      // Stale from a closed drawer, as a nav is.
      if (!state.open) return state;
      return {
        ...state,
        title: action.title || LEXICON_TITLE,
        deckTitle: null,
        showsLexicon: true,
      };
    case 'deck':
      // Stale from a closed drawer, as a nav is.
      if (!state.open) return state;
      return { ...state, deckTitle: action.title };
    default:
      return state;
  }
}

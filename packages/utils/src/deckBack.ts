/**
 * The deck viewer's back arrow inside the webapp's page reader.
 *
 * A deck opened from a page in the reader's frame (a link the frame keeps,
 * `keepOwnLinksInFrame`) loads in that frame. Its back arrow then asks the
 * reader to show its page again (`DECK_BACK_MESSAGE`, posted to the frame's
 * parent) instead of loading the webapp inside its own frame.
 */

import { originOf } from './ltiFrame.ts';

/** The message the deck viewer posts to the reader that frames it. */
export const DECK_BACK_MESSAGE = 'classmoji:deck-back';

/**
 * The deck viewer's title, posted to the reader that frames it (as
 * `DECK_BACK_MESSAGE` is), so the reader names the deck it shows.
 */
export const DECK_NAV_MESSAGE = 'classmoji:deck-nav';

/** The longest deck title a reader takes from `DECK_NAV_MESSAGE`. */
export const DECK_NAV_TITLE_MAX = 200;

/** The longest deck id a reader takes from `DECK_NAV_MESSAGE` (Ask Moji's viewing id bound). */
export const DECK_NAV_ID_MAX = 128;

/**
 * The query an LMS launch's deck landing carries (`deckLandingUrl`): the deck
 * is the launch's own item, the top of the LMS page's frame, and its viewer
 * shows no back arrow (`isLaunchItemDeck`).
 */
export const DECK_LAUNCH_ITEM_SEARCH = '?lti_item=deck';

/** Whether a deck viewer's address names it the launch's own item (`DECK_LAUNCH_ITEM_SEARCH`). */
export function isLaunchItemDeck(url: URL): boolean {
  return url.searchParams.get('lti_item') === 'deck';
}

/**
 * The query param a link the webapp keeps in the LMS page's frame
 * (`keepOwnLinksInFrame`, the webapp root's `rewrite`) adds to the slides
 * app's address (`withLmsFrameDeckMark`): the deck is then the top of that
 * frame, as a launch's own deck is, and fits it as that deck does
 * (`frameResize`), but keeps its back arrow, the way back to the class.
 */
export const LMS_FRAME_DECK_PARAM = 'lti_frame';

/** Whether a deck viewer's address carries the LMS frame's mark (`LMS_FRAME_DECK_PARAM`). */
export function isLmsFrameDeck(url: URL): boolean {
  return url.searchParams.get(LMS_FRAME_DECK_PARAM) === '1';
}

/**
 * `url` with the LMS frame's mark (`LMS_FRAME_DECK_PARAM`) when it is the
 * slides app's (`slidesUrl`'s origin; none configured, never), else `url`.
 */
export function withLmsFrameDeckMark(url: URL, slidesUrl: string | null | undefined): URL {
  if (originOf(slidesUrl) !== url.origin) return url;
  const marked = new URL(url.href);
  marked.searchParams.set(LMS_FRAME_DECK_PARAM, '1');
  return marked;
}

/**
 * The query param a link the reader's frame keeps in it (`keepOwnLinksInFrame`)
 * adds to the slides app's address when the page it leaves is the reader's
 * (`withDeckInReaderMark`): in a browser that cannot name the frame's parent
 * (no `ancestorOrigins`), the deck viewer then takes its parent to be the
 * webapp (`deckBackParent`).
 */
export const DECK_IN_READER_PARAM = 'cm_reader';

/** Whether a deck viewer's address carries the reader's mark (`DECK_IN_READER_PARAM`). */
export function isInReaderDeck(url: URL): boolean {
  return url.searchParams.get(DECK_IN_READER_PARAM) === '1';
}

/** `url` with the reader's mark (`DECK_IN_READER_PARAM`). */
export function withDeckInReaderMark(url: URL): URL {
  const marked = new URL(url.href);
  marked.searchParams.set(DECK_IN_READER_PARAM, '1');
  return marked;
}

/** `location.ancestorOrigins`, a `DOMStringList`. */
interface OriginList {
  readonly length: number;
  item?(index: number): string | null;
  readonly [index: number]: string | undefined;
}

/**
 * The origin of the page that frames `win`, read from the first entry of
 * `location.ancestorOrigins`: null for a top-level window, undefined when
 * the browser gives no list (Firefox) or it cannot be read.
 */
export function parentFrameOrigin(win: Window): string | null | undefined {
  if (win.self === win.top) return null;
  try {
    const ancestors = (win.location as { ancestorOrigins?: OriginList }).ancestorOrigins;
    if (!ancestors || typeof ancestors.length !== 'number' || ancestors.length === 0) {
      return undefined;
    }
    return (typeof ancestors.item === 'function' ? ancestors.item(0) : ancestors[0]) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The webapp's origin when `win` is framed directly by the webapp
 * (`parentFrameOrigin`), else null. A browser without the list, or a window
 * it cannot read, gives the webapp's origin only for a deck the reader's
 * frame loaded (`inReader`, its address's `DECK_IN_READER_PARAM`), else
 * null: the back arrow then keeps its link. A message posted to that origin
 * reaches no parent of another origin.
 */
export function deckBackParent(
  win: Window,
  webappUrl: string | null | undefined,
  { inReader = false }: { inReader?: boolean } = {}
): string | null {
  const webapp = originOf(webappUrl);
  if (!webapp) return null;
  const parent = parentFrameOrigin(win);
  if (parent === undefined) return inReader ? webapp : null;
  return parent === webapp ? webapp : null;
}

/**
 * Whether `event` is the back arrow of the deck viewer in the reader's own
 * frame (`frameWindow`), on the slides app (`slidesUrl`'s origin; none
 * configured, never). A link slide can take that frame to another site, whose
 * messages are ignored.
 */
export function isDeckBack(
  event: MessageEvent,
  frameWindow: Window | null | undefined,
  slidesUrl: string | null | undefined
): boolean {
  return messageOfType(event, frameWindow, slidesUrl, DECK_BACK_MESSAGE) !== null;
}

/**
 * The deck the deck viewer in the reader's own frame (`frameWindow`), on the
 * slides app (`slidesUrl`'s origin), names (`DECK_NAV_MESSAGE`), or null: its
 * title, cut to `DECK_NAV_TITLE_MAX`, and its id (null unless a non-empty
 * string of at most `DECK_NAV_ID_MAX`). The title is only shown, as text,
 * where the reader names what its frame shows; the id only tells Ask Moji
 * which deck is open, which its server resolves against the classroom.
 */
export function readDeckNav(
  event: MessageEvent,
  frameWindow: Window | null | undefined,
  slidesUrl: string | null | undefined
): { title: string; id: string | null } | null {
  const data = messageOfType(event, frameWindow, slidesUrl, DECK_NAV_MESSAGE);
  if (!data || typeof data.title !== 'string') return null;
  const title = data.title.trim().slice(0, DECK_NAV_TITLE_MAX);
  if (!title) return null;
  const id =
    typeof data.id === 'string' && data.id.length > 0 && data.id.length <= DECK_NAV_ID_MAX
      ? data.id
      : null;
  return { title, id };
}

/** `event.data` when it is a message of `type` from `frameWindow` on `slidesUrl`'s origin, else null. */
function messageOfType(
  event: MessageEvent,
  frameWindow: Window | null | undefined,
  slidesUrl: string | null | undefined,
  type: string
): Record<string, unknown> | null {
  if (!frameWindow || event.source !== frameWindow) return null;
  const slides = originOf(slidesUrl);
  if (!slides || event.origin !== slides) return null;
  const data = event.data as Record<string, unknown> | null;
  return typeof data === 'object' && data !== null && data.type === type ? data : null;
}

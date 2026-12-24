/**
 * Canvas's frame messages (Canvas's "Using window.postMessage in LTI Tools"),
 * which a document Canvas frames posts to the window embedding it:
 *  - `{ subject: 'lti.fetchWindowSize' }`: Canvas answers
 *    `{ subject: 'lti.fetchWindowSize.response', height, width, footer,
 *    assignment_footer, offset: { top, left }, scrollY }`, its window's size,
 *    the heights of its fixed bottom bar and of an assignment's footer
 *    elements (each 0 when there is none), the frame wrapper's offset in its
 *    page and how far its page is scrolled;
 *  - `{ subject: 'lti.frameResize', height }` (an integer, in px): Canvas sets
 *    its frame to that height;
 *  - `{ subject: 'lti.scrollToTop' }`: Canvas scrolls its page to the frame's top.
 * Classmoji fits the frame to Canvas's window (the window's height less the
 * frame's offset and both footers), so the frame fills the screen and
 * Classmoji scrolls inside it. Until it is sent a height, Canvas sizes a
 * full-height tool's frame itself: its window's height less the frame
 * wrapper's offset and its page footer, less its module sequence footer, at
 * least `CANVAS_MIN_FRAME_HEIGHT` (a full-screen tool's frame takes its
 * forced height instead, and a frame whose placement names a height other
 * than 100% starts at that height). A height sent belongs to the frame's
 * wrapper: it outlives the document that sent it, and Canvas sizes that
 * frame no more. Where the room is under `MIN_FRAME_HEIGHT` (a phone turned
 * sideways), Classmoji fits nothing and sends Canvas's own height as it
 * reckons it (`canvasFrameHeight`: the room its window size answer gives, at
 * least `CANVAS_MIN_FRAME_HEIGHT`), and Canvas's page scrolls. Every message
 * goes only to the origin its server trusts for that launch's platform
 * (`platformFrameResizeOrigins`), never to `*`, and an answer is read only
 * from that origin and the parent window.
 */
import { parentFrameOrigin } from './deckBack.ts';

export const FETCH_WINDOW_SIZE_SUBJECT = 'lti.fetchWindowSize';
export const WINDOW_SIZE_RESPONSE_SUBJECT = 'lti.fetchWindowSize.response';
export const FRAME_RESIZE_SUBJECT = 'lti.frameResize';
export const SCROLL_TO_TOP_SUBJECT = 'lti.scrollToTop';

/**
 * The least room under the frame's top, in px, that Classmoji fits the frame
 * to; with less, the frame keeps Canvas's own height.
 */
export const MIN_FRAME_HEIGHT = 480;

/** The shortest frame Canvas sets, in px (its frame resizer's minimum). */
export const CANVAS_MIN_FRAME_HEIGHT = 450;

/** The shortest gap between two window size requests, in ms. */
export const FRAME_FIT_INTERVAL_MS = 150;

/** The `lti.frameResize` message for `height` px, a whole pixel. */
export function frameResizeMessage(height: number) {
  return { subject: FRAME_RESIZE_SUBJECT, height: Math.max(0, Math.round(height)) };
}

/**
 * Where `win` posts: its parent's origin when that is one of `origins` (the
 * first of `location.ancestorOrigins`), else null. A browser without the list
 * posts to the one trusted origin when there is exactly one (the browser
 * drops a message whose target is not the parent's origin). A top-level
 * window posts nothing.
 */
export function frameResizeTarget(win: Window, origins: readonly string[]): string | null {
  if (origins.length === 0) return null;
  const parent = parentFrameOrigin(win);
  if (parent === undefined) return origins.length === 1 ? (origins[0] ?? null) : null;
  return parent !== null && origins.includes(parent) ? parent : null;
}

/** What Classmoji reads of Canvas's window size answer. */
export interface CanvasWindowSize {
  height: number;
  /** The fixed bottom bar and the assignment footer together (`footer` + `assignment_footer`). */
  footer: number;
  /** The frame wrapper's top in Canvas's page; null when the answer gives none. */
  offsetTop: number | null;
  /** How far Canvas's page is scrolled; null when the answer gives none. */
  scrollY: number | null;
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * Canvas's window size answer in `event`, or null: only from `target` (the
 * trusted origin the request went to) and from `parent` (the window
 * embedding this one), with the subject and a finite `height`. Each footer
 * counts 0 when absent and refuses the answer when it is not a finite
 * number; an offset or scroll position that is missing or not finite reads
 * null.
 */
export function readWindowSize(
  event: MessageEvent,
  target: string,
  parent: unknown
): CanvasWindowSize | null {
  if (event.origin !== target || event.source !== parent) return null;
  const data = event.data as Record<string, unknown> | null;
  if (typeof data !== 'object' || data === null) return null;
  if (data.subject !== WINDOW_SIZE_RESPONSE_SUBJECT) return null;
  const footer = data.footer ?? 0;
  const assignmentFooter = data.assignment_footer ?? 0;
  if (!finite(data.height) || !finite(footer) || !finite(assignmentFooter)) return null;
  const offset = data.offset as Record<string, unknown> | null | undefined;
  const offsetTop =
    typeof offset === 'object' && offset !== null && finite(offset.top) ? offset.top : null;
  return {
    height: data.height,
    footer: footer + assignmentFooter,
    offsetTop,
    scrollY: finite(data.scrollY) ? data.scrollY : null,
  };
}

/**
 * The room Canvas's window has for the frame: its height below the frame's
 * top (an unknown top counts 0) and above its footers, in whole px.
 */
function frameRoom(size: CanvasWindowSize): number {
  return Math.floor(size.height - (size.offsetTop ?? 0) - size.footer);
}

/**
 * The frame height that fills Canvas's window (`frameRoom`), or null in a
 * window with less room than `MIN_FRAME_HEIGHT`, where Classmoji fits nothing.
 */
export function fitFrameHeight(size: CanvasWindowSize): number | null {
  const room = frameRoom(size);
  return room < MIN_FRAME_HEIGHT ? null : room;
}

/**
 * The height Canvas gives a full-height tool's frame itself in that window,
 * as Classmoji reckons it: the room (`frameRoom`, from its window size
 * answer), at least `CANVAS_MIN_FRAME_HEIGHT`.
 */
export function canvasFrameHeight(size: CanvasWindowSize): number {
  return Math.max(CANVAS_MIN_FRAME_HEIGHT, frameRoom(size));
}

/** Whether Canvas's page is scrolled past the frame's top; false when either is unknown. */
export function scrolledPastFrame(size: CanvasWindowSize): boolean {
  return size.scrollY !== null && size.offsetTop !== null && size.scrollY > size.offsetTop;
}

export interface CanvasFrameFit {
  /** An in-app navigation: fit again, and bring the frame's top into view if Canvas is scrolled past it. */
  navigated(): void;
  stop(): void;
}

/**
 * Fits the frame to Canvas's window: asks its size now, again when this
 * window resizes (at most once per `interval`, the last always asked), and
 * on `navigated()`, and sets the frame's height on the first answer and
 * whenever it changes. In a window too short to fit (`fitFrameHeight` null)
 * it sends Canvas's own height (`canvasFrameHeight`): a height sent to
 * Canvas belongs to the frame's wrapper and outlives the document that sent
 * it (a fit from an earlier document of this frame, before the window turned
 * short), and Canvas stops sizing a frame once sent a height. It sends
 * `lti.scrollToTop` after `navigated()` when Canvas's page is scrolled past
 * the frame's top (`scrolledPastFrame`), on the first answer that follows.
 */
export function startCanvasFrameFit(
  win: Window,
  target: string,
  { interval = FRAME_FIT_INTERVAL_MS }: { interval?: number } = {}
): CanvasFrameFit {
  // The height last sent; -1 before the first answer.
  let height = -1;
  let scrollCheck = false;
  let lastAsk = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const post = (message: object) => win.parent.postMessage(message, target);
  const ask = () => {
    timer = null;
    lastAsk = Date.now();
    post({ subject: FETCH_WINDOW_SIZE_SUBJECT });
  };
  const askSoon = () => {
    if (timer !== null) return;
    timer = setTimeout(ask, Math.max(0, lastAsk + interval - Date.now()));
  };
  const onMessage = (event: MessageEvent) => {
    const size = readWindowSize(event, target, win.parent);
    if (!size) return;
    const next = fitFrameHeight(size) ?? canvasFrameHeight(size);
    if (next !== height) {
      height = next;
      post(frameResizeMessage(next));
    }
    if (scrollCheck && scrolledPastFrame(size)) post({ subject: SCROLL_TO_TOP_SUBJECT });
    scrollCheck = false;
  };
  win.addEventListener('message', onMessage);
  win.addEventListener('resize', askSoon);
  ask();
  return {
    navigated() {
      scrollCheck = true;
      askSoon();
    },
    stop() {
      win.removeEventListener('message', onMessage);
      win.removeEventListener('resize', askSoon);
      if (timer !== null) clearTimeout(timer);
    },
  };
}

/**
 * Canvas's frame messages: Classmoji asks Canvas's window size
 * (`lti.fetchWindowSize`), sets the frame's height to fill the window below
 * the frame's top (`lti.frameResize`) where that room is at least
 * `MIN_FRAME_HEIGHT`, leaves a shorter window's frame to Canvas (setting
 * Canvas's own height back after a fit) and, after an in-app navigation,
 * scrolls Canvas back to the frame's top (`lti.scrollToTop`). Every message goes to the trusted origin only, and an
 * answer is read only from that origin and the parent window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CANVAS_MIN_FRAME_HEIGHT,
  FETCH_WINDOW_SIZE_SUBJECT,
  FRAME_RESIZE_SUBJECT,
  MIN_FRAME_HEIGHT,
  SCROLL_TO_TOP_SUBJECT,
  WINDOW_SIZE_RESPONSE_SUBJECT,
  canvasFrameHeight,
  fitFrameHeight,
  frameResizeMessage,
  frameResizeTarget,
  readWindowSize,
  startCanvasFrameFit,
} from '../ltiFrameResize.ts';

const CANVAS = 'https://school-a.instructure.com';
const APP = 'https://app.classmoji.test';

function fakeWindow(ancestors: string[] | 'absent' | 'top', post = vi.fn()) {
  const location: Record<string, unknown> = {};
  if (Array.isArray(ancestors)) {
    const list: Record<number, string> & { length: number } = { length: ancestors.length };
    ancestors.forEach((origin, i) => (list[i] = origin));
    location.ancestorOrigins = list;
  }
  const win = { location, parent: { postMessage: post } } as Record<string, unknown>;
  win.self = win;
  win.top = ancestors === 'top' ? win : {};
  return { win: win as unknown as Window, post };
}

const answer = (over: Record<string, unknown> = {}) => ({
  subject: WINDOW_SIZE_RESPONSE_SUBJECT,
  height: 900,
  width: 1200,
  footer: 60,
  assignment_footer: 0,
  offset: { top: 140, left: 260 },
  scrollY: 0,
  ...over,
});

describe('frameResizeMessage', () => {
  it('is Canvas’s message, with a whole-pixel height', () => {
    expect(frameResizeMessage(812.4)).toEqual({ subject: 'lti.frameResize', height: 812 });
    expect(FRAME_RESIZE_SUBJECT).toBe('lti.frameResize');
    expect(frameResizeMessage(-4).height).toBe(0);
  });
});

describe('frameResizeTarget', () => {
  // MUTATION: answer the first trusted origin whatever the parent → this fails.
  it('is the parent’s origin only when the server trusts it', () => {
    expect(frameResizeTarget(fakeWindow([CANVAS]).win, [CANVAS])).toBe(CANVAS);
    expect(frameResizeTarget(fakeWindow([APP, CANVAS]).win, [CANVAS])).toBeNull();
    expect(frameResizeTarget(fakeWindow(['https://evil.test']).win, [CANVAS])).toBeNull();
    expect(frameResizeTarget(fakeWindow([CANVAS]).win, [])).toBeNull();
  });

  // MUTATION: post from a top-level window → this fails.
  it('is null for a top-level window; without the list, the one trusted origin only', () => {
    expect(frameResizeTarget(fakeWindow('top').win, [CANVAS])).toBeNull();
    expect(frameResizeTarget(fakeWindow('absent').win, [CANVAS])).toBe(CANVAS);
    expect(frameResizeTarget(fakeWindow('absent').win, [CANVAS, APP])).toBeNull();
  });
});

describe('readWindowSize', () => {
  const parent = {};
  const event = (data: unknown, origin = CANVAS, source: unknown = parent) =>
    ({ data, origin, source }) as unknown as MessageEvent;

  it('reads Canvas’s answer', () => {
    expect(readWindowSize(event(answer()), CANVAS, parent)).toEqual({
      height: 900,
      footer: 60,
      offsetTop: 140,
      scrollY: 0,
    });
    // A Canvas with no fixed bottom bar leaves `footer` out.
    expect(readWindowSize(event(answer({ footer: undefined })), CANVAS, parent)?.footer).toBe(0);
  });

  // MUTATION: leave the assignment footer out → this fails.
  it('counts the assignment footer with the fixed bottom bar', () => {
    const read = (extra: Record<string, unknown>) =>
      readWindowSize(event(answer(extra)), CANVAS, parent)?.footer;
    expect(read({ assignment_footer: 48 })).toBe(108);
    expect(read({ assignment_footer: undefined })).toBe(60);
    expect(readWindowSize(event(answer({ assignment_footer: NaN })), CANVAS, parent)).toBeNull();
  });

  // MUTATION: refuse an answer with no offset or scroll position → this fails.
  it('reads a missing or broken offset or scroll position as unknown', () => {
    const read = (extra: Record<string, unknown>) =>
      readWindowSize(event(answer(extra)), CANVAS, parent);
    expect(read({ scrollY: null })).toMatchObject({ height: 900, offsetTop: 140, scrollY: null });
    expect(read({ scrollY: undefined })?.scrollY).toBeNull();
    expect(read({ offset: null })).toMatchObject({ height: 900, offsetTop: null, scrollY: 0 });
    expect(read({ offset: { top: 'x' } })?.offsetTop).toBeNull();
  });

  // MUTATION: drop the origin check → this fails.
  it('ignores an answer from another origin', () => {
    expect(readWindowSize(event(answer(), 'https://evil.test'), CANVAS, parent)).toBeNull();
  });

  // MUTATION: drop the source check → this fails.
  it('ignores an answer from a window other than the parent', () => {
    expect(readWindowSize(event(answer(), CANVAS, {}), CANVAS, parent)).toBeNull();
  });

  // MUTATION: drop the number checks → this fails.
  it('ignores another subject, and numbers that are not finite', () => {
    expect(readWindowSize(event(answer({ subject: 'lti.other' })), CANVAS, parent)).toBeNull();
    expect(readWindowSize(event(answer({ height: '900' })), CANVAS, parent)).toBeNull();
    expect(readWindowSize(event(answer({ height: Infinity })), CANVAS, parent)).toBeNull();
    expect(readWindowSize(event(answer({ footer: NaN })), CANVAS, parent)).toBeNull();
    expect(readWindowSize(event(answer({ footer: '60' })), CANVAS, parent)).toBeNull();
    expect(readWindowSize(event(null), CANVAS, parent)).toBeNull();
  });
});

describe('fitFrameHeight', () => {
  it('fills Canvas’s window below the frame’s top, above the footers', () => {
    expect(fitFrameHeight({ height: 900, footer: 60, offsetTop: 140, scrollY: 0 })).toBe(700);
    expect(fitFrameHeight({ height: 900.6, footer: 0, offsetTop: 100.2, scrollY: 0 })).toBe(800);
  });

  // MUTATION: give no fit without an offset → this fails.
  it('counts an unknown frame top as 0', () => {
    expect(fitFrameHeight({ height: 900, footer: 60, offsetTop: null, scrollY: null })).toBe(840);
  });

  // MUTATION: fit a window with less room than the floor (or floor the fit
  // instead) → a phone turned sideways gets a frame taller than Canvas's own;
  // this fails.
  it('is null in a window with less room than the floor', () => {
    expect(MIN_FRAME_HEIGHT).toBe(480);
    expect(fitFrameHeight({ height: 680, footer: 60, offsetTop: 140, scrollY: 0 })).toBe(480);
    expect(fitFrameHeight({ height: 679, footer: 60, offsetTop: 140, scrollY: 0 })).toBeNull();
    // A phone turned sideways: 292 px of window under a 135 px offset.
    expect(fitFrameHeight({ height: 292, footer: 66, offsetTop: 135, scrollY: 0 })).toBeNull();
  });
});

describe('canvasFrameHeight', () => {
  // MUTATION: drop Canvas's minimum, or use Classmoji's floor → this fails.
  it('is the room Canvas gives the frame itself, at least its minimum', () => {
    expect(CANVAS_MIN_FRAME_HEIGHT).toBe(450);
    expect(canvasFrameHeight({ height: 292, footer: 66, offsetTop: 135, scrollY: 0 })).toBe(450);
    expect(canvasFrameHeight({ height: 670, footer: 60, offsetTop: 140, scrollY: 0 })).toBe(470);
  });
});

describe('startCanvasFrameFit', () => {
  type Listener = (event: unknown) => void;
  let listeners: Record<string, Listener[]>;
  let post: ReturnType<typeof vi.fn>;
  let parent: { postMessage: ReturnType<typeof vi.fn> };
  let win: Window;

  const fire = (type: string, event: unknown = {}) =>
    (listeners[type] ?? []).forEach(listener => listener(event));
  const reply = (data: unknown, origin = CANVAS, source: unknown = parent) =>
    fire('message', { data, origin, source });
  const subjects = () =>
    post.mock.calls.map(([message]) => (message as { subject: string }).subject);

  beforeEach(() => {
    vi.useFakeTimers();
    listeners = {};
    post = vi.fn();
    parent = { postMessage: post };
    win = {
      parent,
      addEventListener: (type: string, listener: Listener) =>
        (listeners[type] ??= []).push(listener),
      removeEventListener: (type: string, listener: Listener) => {
        listeners[type] = (listeners[type] ?? []).filter(l => l !== listener);
      },
    } as unknown as Window;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // MUTATION: post to '*' → this fails.
  it('asks Canvas’s window size at once, at the trusted origin only', () => {
    const fit = startCanvasFrameFit(win, CANVAS);
    expect(post).toHaveBeenCalledWith({ subject: FETCH_WINDOW_SIZE_SUBJECT }, CANVAS);
    expect(post.mock.calls.every(([, origin]) => origin === CANVAS)).toBe(true);
    fit.stop();
  });

  it('sets the frame to fill the window below its top', () => {
    const fit = startCanvasFrameFit(win, CANVAS);
    reply(answer());
    expect(post).toHaveBeenLastCalledWith({ subject: FRAME_RESIZE_SUBJECT, height: 700 }, CANVAS);
    fit.stop();
  });

  // MUTATION: post the height on every answer → this fails.
  it('sets the height only when it changes', () => {
    const fit = startCanvasFrameFit(win, CANVAS);
    reply(answer());
    reply(answer());
    expect(subjects().filter(s => s === FRAME_RESIZE_SUBJECT)).toHaveLength(1);
    reply(answer({ height: 1000 }));
    expect(post).toHaveBeenLastCalledWith({ subject: FRAME_RESIZE_SUBJECT, height: 800 }, CANVAS);
    fit.stop();
  });

  // MUTATION: drop readWindowSize's origin or source check → this fails.
  it('ignores an answer from another origin or window', () => {
    const fit = startCanvasFrameFit(win, CANVAS);
    reply(answer(), 'https://evil.test');
    reply(answer(), CANVAS, {});
    expect(subjects()).toEqual([FETCH_WINDOW_SIZE_SUBJECT]);
    fit.stop();
  });

  // MUTATION: ask on every resize event → this fails.
  it('asks again when the window resizes, at most once per interval', () => {
    const fit = startCanvasFrameFit(win, CANVAS, { interval: 150 });
    fire('resize');
    fire('resize');
    fire('resize');
    expect(subjects()).toEqual([FETCH_WINDOW_SIZE_SUBJECT]);
    vi.advanceTimersByTime(150);
    expect(subjects()).toEqual([FETCH_WINDOW_SIZE_SUBJECT, FETCH_WINDOW_SIZE_SUBJECT]);
    vi.advanceTimersByTime(1000);
    expect(subjects()).toHaveLength(2);
    fit.stop();
  });

  // MUTATION: scroll to the top on every answer, or whatever scrollY is → this fails.
  it('after a navigation, scrolls Canvas to the frame’s top only when scrolled past it', () => {
    const fit = startCanvasFrameFit(win, CANVAS, { interval: 0 });
    reply(answer());
    // An answer that did not follow a navigation never scrolls.
    reply(answer({ scrollY: 400 }));
    expect(subjects()).not.toContain(SCROLL_TO_TOP_SUBJECT);

    fit.navigated();
    vi.advanceTimersByTime(0);
    expect(subjects().at(-1)).toBe(FETCH_WINDOW_SIZE_SUBJECT);
    reply(answer({ scrollY: 100 }));
    expect(subjects()).not.toContain(SCROLL_TO_TOP_SUBJECT);

    fit.navigated();
    vi.advanceTimersByTime(0);
    reply(answer({ scrollY: 400 }));
    expect(post).toHaveBeenLastCalledWith({ subject: SCROLL_TO_TOP_SUBJECT }, CANVAS);
    // Once per navigation.
    reply(answer({ scrollY: 400 }));
    expect(subjects().filter(s => s === SCROLL_TO_TOP_SUBJECT)).toHaveLength(1);
    fit.stop();
  });

  // MUTATION: decide the scroll with an unknown offset or scroll position → this fails.
  it('still fits, but never scrolls, when the answer gives no offset or scroll position', () => {
    const fit = startCanvasFrameFit(win, CANVAS, { interval: 0 });
    fit.navigated();
    vi.advanceTimersByTime(0);
    reply(answer({ offset: undefined, scrollY: 400 }));
    expect(post).toHaveBeenCalledWith({ subject: FRAME_RESIZE_SUBJECT, height: 840 }, CANVAS);
    fit.navigated();
    vi.advanceTimersByTime(0);
    reply(answer({ scrollY: undefined }));
    expect(subjects()).not.toContain(SCROLL_TO_TOP_SUBJECT);
    fit.stop();
  });

  const sideways = (over: Record<string, unknown> = {}) =>
    answer({
      height: 292,
      footer: 0,
      assignment_footer: 66,
      offset: { top: 135, left: 0 },
      ...over,
    });
  const upright = (over: Record<string, unknown> = {}) => sideways({ height: 804, ...over });
  const heights = () =>
    post.mock.calls
      .filter(([message]) => (message as { subject: string }).subject === FRAME_RESIZE_SUBJECT)
      .map(([message]) => (message as { height: number }).height);

  // A height sent to Canvas belongs to the frame's wrapper and outlives the
  // document that sent it: a fit upright from an earlier document, then this
  // one starting sideways, would leave the frame at the upright height.
  // MUTATION: send nothing at a start in a short window, or send the floor
  // (480) → this fails.
  it('starting in a window too short to fit, sends Canvas’s own height at once, then only when it changes', () => {
    const fit = startCanvasFrameFit(win, CANVAS, { interval: 0 });
    reply(sideways());
    expect(heights()).toEqual([450]);
    reply(sideways({ height: 402 }));
    expect(heights()).toEqual([450]);
    // A short window with more room than Canvas's minimum: that room.
    reply(sideways({ height: 670 }));
    expect(heights()).toEqual([450, 469]);
    expect(subjects()).not.toContain(SCROLL_TO_TOP_SUBJECT);
    fit.stop();
  });

  // MUTATION: send nothing once short after a fit (the frame keeps the
  // upright height), or send the floor → this fails.
  it('sets Canvas’s own height back when the window turns short after a fit', () => {
    const fit = startCanvasFrameFit(win, CANVAS, { interval: 0 });
    reply(upright());
    expect(heights()).toEqual([603]);
    reply(sideways());
    expect(heights()).toEqual([603, 450]);
    // Only when it changes.
    reply(sideways({ height: 402 }));
    expect(heights()).toEqual([603, 450]);
    // No scroll: Canvas's page scrolls as the person moves it.
    expect(subjects()).not.toContain(SCROLL_TO_TOP_SUBJECT);
    fit.stop();
  });

  // MUTATION: keep Canvas's height once upright again (or skip a fit equal to
  // the one sent before the short window) → this fails.
  it('fits again when the window is upright again', () => {
    const fit = startCanvasFrameFit(win, CANVAS, { interval: 0 });
    reply(upright());
    reply(sideways());
    reply(upright());
    expect(heights()).toEqual([603, 450, 603]);
    fit.stop();
  });

  // MUTATION: leave the listeners on at stop → this fails.
  it('stops listening and asking', () => {
    const fit = startCanvasFrameFit(win, CANVAS);
    fire('resize');
    fit.stop();
    vi.advanceTimersByTime(1000);
    reply(answer());
    fire('resize');
    vi.advanceTimersByTime(1000);
    expect(subjects()).toEqual([FETCH_WINDOW_SIZE_SUBJECT]);
  });
});

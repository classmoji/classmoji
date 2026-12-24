/**
 * The deck viewer's back arrow inside the webapp's page reader: it asks the
 * reader for its page back only when its own parent is the webapp, and the
 * reader believes the request only from its own frame.
 */

import { describe, expect, it } from 'vitest';
import {
  DECK_BACK_MESSAGE,
  DECK_LAUNCH_ITEM_SEARCH,
  DECK_NAV_MESSAGE,
  DECK_NAV_TITLE_MAX,
  deckBackParent,
  isDeckBack,
  isLaunchItemDeck,
  readDeckNav,
  DECK_NAV_ID_MAX,
  DECK_IN_READER_PARAM,
  isInReaderDeck,
  withDeckInReaderMark,
  LMS_FRAME_DECK_PARAM,
  isLmsFrameDeck,
  withLmsFrameDeckMark,
} from '../deckBack.ts';

const APP = 'https://app.classmoji.test';
const PAGES = 'https://pages.classmoji.test';
const CANVAS = 'https://school.instructure.com';

const originList = (origins: string[]) => {
  const list: Record<number, string> & { length: number; item(i: number): string | null } = {
    length: origins.length,
    item: (i: number) => origins[i] ?? null,
  };
  origins.forEach((origin, i) => (list[i] = origin));
  return list;
};

function fakeWindow({
  framed = true,
  ancestors,
}: {
  framed?: boolean;
  ancestors?: string[] | 'absent' | 'throws';
}): Window {
  const location: Record<string, unknown> = { origin: 'https://slides.classmoji.test' };
  if (ancestors === 'throws') {
    Object.defineProperty(location, 'ancestorOrigins', {
      get() {
        throw new Error('denied');
      },
    });
  } else if (ancestors !== 'absent' && ancestors) {
    location.ancestorOrigins = originList(ancestors);
  }
  const win = { location } as Record<string, unknown>;
  win.self = win;
  win.top = framed ? {} : win;
  return win as unknown as Window;
}

describe('deckBackParent', () => {
  it('names the webapp when the webapp is the frame’s parent, under an LMS page too', () => {
    expect(deckBackParent(fakeWindow({ ancestors: [APP] }), `${APP}/`)).toBe(APP);
    expect(deckBackParent(fakeWindow({ ancestors: [APP, CANVAS] }), APP)).toBe(APP);
  });

  it('is null when the parent is another page (the LMS, or the webapp only further up)', () => {
    expect(deckBackParent(fakeWindow({ ancestors: [CANVAS] }), APP)).toBeNull();
    expect(deckBackParent(fakeWindow({ ancestors: [PAGES, APP] }), APP)).toBeNull();
  });

  it('is null for a top-level window, an unread or missing list, or no webapp URL', () => {
    expect(deckBackParent(fakeWindow({ framed: false, ancestors: [APP] }), APP)).toBeNull();
    expect(deckBackParent(fakeWindow({ ancestors: 'absent' }), APP)).toBeNull();
    expect(deckBackParent(fakeWindow({ ancestors: [] }), APP)).toBeNull();
    expect(deckBackParent(fakeWindow({ ancestors: 'throws' }), APP)).toBeNull();
    expect(deckBackParent(fakeWindow({ ancestors: [APP] }), null)).toBeNull();
    expect(deckBackParent(fakeWindow({ ancestors: [APP] }), 'not a url')).toBeNull();
  });

  // MUTATION: ignore the reader's mark, or trust it over a list that names
  // another parent → this fails.
  it('names the webapp for a reader-marked deck only when the browser gives no list', () => {
    const inReader = { inReader: true };
    expect(deckBackParent(fakeWindow({ ancestors: 'absent' }), APP, inReader)).toBe(APP);
    expect(deckBackParent(fakeWindow({ ancestors: [] }), APP, inReader)).toBe(APP);
    expect(deckBackParent(fakeWindow({ ancestors: 'throws' }), APP, inReader)).toBe(APP);
    expect(deckBackParent(fakeWindow({ ancestors: [CANVAS] }), APP, inReader)).toBeNull();
    expect(
      deckBackParent(fakeWindow({ framed: false, ancestors: 'absent' }), APP, inReader)
    ).toBeNull();
    expect(deckBackParent(fakeWindow({ ancestors: 'absent' }), null, inReader)).toBeNull();
  });
});

describe('the reader’s mark on a kept deck link', () => {
  it('is one query param, added once and read back', () => {
    expect(DECK_IN_READER_PARAM).toBe('cm_reader');
    const marked = withDeckInReaderMark(new URL('https://slides.classmoji.test/d1?x=1#/2'));
    expect(marked.href).toBe('https://slides.classmoji.test/d1?x=1&cm_reader=1#/2');
    expect(withDeckInReaderMark(marked).href).toBe(marked.href);
    expect(isInReaderDeck(marked)).toBe(true);
    expect(isInReaderDeck(new URL('https://slides.classmoji.test/d1?cm_reader=0'))).toBe(false);
    expect(isInReaderDeck(new URL('https://slides.classmoji.test/d1'))).toBe(false);
  });
});

const SLIDES_URL = 'https://slides.classmoji.test/';
const SLIDES = 'https://slides.classmoji.test';

describe('isDeckBack', () => {
  const frame = {} as Window;
  const event = (source: unknown, data: unknown, origin = SLIDES) =>
    ({ source, data, origin }) as MessageEvent;

  it('takes the back message from the reader’s own frame, on the slides app', () => {
    expect(isDeckBack(event(frame, { type: DECK_BACK_MESSAGE }), frame, SLIDES_URL)).toBe(true);
    expect(DECK_BACK_MESSAGE).toBe('classmoji:deck-back');
  });

  it('refuses another window, no frame, or another message', () => {
    expect(isDeckBack(event({}, { type: DECK_BACK_MESSAGE }), frame, SLIDES_URL)).toBe(false);
    expect(isDeckBack(event(frame, { type: DECK_BACK_MESSAGE }), null, SLIDES_URL)).toBe(false);
    expect(isDeckBack(event(frame, { type: 'classmoji:page-nav' }), frame, SLIDES_URL)).toBe(false);
    expect(isDeckBack(event(frame, DECK_BACK_MESSAGE), frame, SLIDES_URL)).toBe(false);
    expect(isDeckBack(event(frame, null), frame, SLIDES_URL)).toBe(false);
  });

  // MUTATION: drop the origin check → this fails.
  it('refuses a message from another origin in that frame (a link slide’s site), or with no slides app', () => {
    const back = { type: DECK_BACK_MESSAGE };
    expect(isDeckBack(event(frame, back, 'https://evil.test'), frame, SLIDES_URL)).toBe(false);
    expect(isDeckBack(event(frame, back, 'https://app.classmoji.test'), frame, SLIDES_URL)).toBe(
      false
    );
    expect(isDeckBack(event(frame, back), frame, null)).toBe(false);
    expect(isDeckBack(event(frame, back), frame, 'not a url')).toBe(false);
    // An opaque slides URL names no origin: a sandboxed frame's `null` origin never matches it.
    expect(isDeckBack(event(frame, back, 'null'), frame, 'data:text/html,x')).toBe(false);
  });
});

describe('readDeckNav', () => {
  const frame = {} as Window;
  const event = (source: unknown, data: unknown, origin = SLIDES) =>
    ({ source, data, origin }) as MessageEvent;

  it('reads the deck title from the reader’s own frame, trimmed and cut', () => {
    expect(
      readDeckNav(event(frame, { type: DECK_NAV_MESSAGE, title: ' Week 1 ' }), frame, SLIDES_URL)
    ).toEqual({ title: 'Week 1', id: null });
    const long = 'x'.repeat(DECK_NAV_TITLE_MAX + 50);
    expect(
      readDeckNav(event(frame, { type: DECK_NAV_MESSAGE, title: long }), frame, SLIDES_URL)?.title
    ).toBe('x'.repeat(DECK_NAV_TITLE_MAX));
    expect(DECK_NAV_MESSAGE).toBe('classmoji:deck-nav');
  });

  it('refuses another window, no frame, another message, or no title', () => {
    const nav = { type: DECK_NAV_MESSAGE, title: 'Week 1' };
    const read = (e: MessageEvent, w: Window | null = frame) => readDeckNav(e, w, SLIDES_URL);
    expect(read(event({}, nav))).toBeNull();
    expect(read(event(frame, nav), null)).toBeNull();
    expect(read(event(frame, { ...nav, type: DECK_BACK_MESSAGE }))).toBeNull();
    expect(read(event(frame, { type: DECK_NAV_MESSAGE, title: '  ' }))).toBeNull();
    expect(read(event(frame, { type: DECK_NAV_MESSAGE, title: 7 }))).toBeNull();
    expect(read(event(frame, null))).toBeNull();
  });

  // MUTATION: keep any id, or drop the one sent → this fails.
  it('carries the deck id when it is a non-empty string within the bound', () => {
    const read = (id: unknown) =>
      readDeckNav(event(frame, { type: DECK_NAV_MESSAGE, title: 'Week 1', id }), frame, SLIDES_URL);
    expect(read('deck-1')).toEqual({ title: 'Week 1', id: 'deck-1' });
    expect(read('d'.repeat(DECK_NAV_ID_MAX))?.id).toBe('d'.repeat(DECK_NAV_ID_MAX));
    expect(read('d'.repeat(DECK_NAV_ID_MAX + 1))).toEqual({ title: 'Week 1', id: null });
    expect(read('')).toEqual({ title: 'Week 1', id: null });
    expect(read(7)).toEqual({ title: 'Week 1', id: null });
  });

  // MUTATION: drop the origin check → this fails.
  it('refuses a title from another origin in that frame, or with no slides app', () => {
    const nav = { type: DECK_NAV_MESSAGE, title: 'Week 1' };
    expect(readDeckNav(event(frame, nav, 'https://evil.test'), frame, SLIDES_URL)).toBeNull();
    expect(readDeckNav(event(frame, nav), frame, null)).toBeNull();
  });
});

describe('isLaunchItemDeck', () => {
  it('is true only for the marker an LMS launch’s deck landing carries', () => {
    const deck = 'https://slides.classmoji.test/deck-1';
    expect(isLaunchItemDeck(new URL(`${deck}${DECK_LAUNCH_ITEM_SEARCH}`))).toBe(true);
    expect(isLaunchItemDeck(new URL(deck))).toBe(false);
    expect(isLaunchItemDeck(new URL(`${deck}?lti_item=page`))).toBe(false);
    expect(isLaunchItemDeck(new URL(`${deck}?mode=present`))).toBe(false);
  });
});

describe('the LMS frame’s mark on a deck the webapp keeps in that frame', () => {
  const SLIDES = 'https://slides.classmoji.test';
  // MUTATION: mark every kept link (or none) → a page or quiz carries the
  // deck's mark, or the deck gets no fit; this fails.
  it('marks a link to the slides app only, keeping its own params', () => {
    const marked = withLmsFrameDeckMark(new URL(`${SLIDES}/deck-1?mode=view#/2`), SLIDES);
    expect(marked.searchParams.get(LMS_FRAME_DECK_PARAM)).toBe('1');
    expect(marked.searchParams.get('mode')).toBe('view');
    expect(marked.hash).toBe('#/2');
    expect(isLmsFrameDeck(marked)).toBe(true);
    for (const url of [`${APP}/student/c/quizzes`, `${PAGES}/c/p1`, `${CANVAS}/courses/1`]) {
      expect(withLmsFrameDeckMark(new URL(url), SLIDES).href).toBe(new URL(url).href);
    }
  });

  it('marks nothing with no slides app, and is not the launch’s own item', () => {
    const deck = new URL(`${SLIDES}/deck-1`);
    expect(withLmsFrameDeckMark(deck, null).href).toBe(deck.href);
    expect(withLmsFrameDeckMark(deck, 'not a url').href).toBe(deck.href);
    const marked = withLmsFrameDeckMark(deck, `${SLIDES}/`);
    expect(isLaunchItemDeck(marked)).toBe(false);
    expect(isLmsFrameDeck(new URL(`${SLIDES}/deck-1?lti_frame=0`))).toBe(false);
  });
});

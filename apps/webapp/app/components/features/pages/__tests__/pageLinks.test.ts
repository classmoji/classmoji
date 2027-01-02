import { describe, expect, it } from 'vitest';
import {
  INITIAL_PEEK_STATE,
  LEXICON_TITLE,
  buildEmbedUrl,
  inAppPageUrl,
  lexiconPageUrl,
  originOf,
  pageFrameAllow,
  peekReducer,
  readPagesMessage,
  readerPageUrl,
  resolveOpenTarget,
  sitePageUrl,
} from '../pageLinks';

/**
 * Unit tests for the in-app page reader's pure logic.
 *
 * Three things are worth pinning down here, and none of them need a browser:
 *  - the ↗ target, because "site link vs in-app link" is a visibility decision
 *    and getting it wrong points students at a 404 (or worse, advertises that a
 *    members-only page exists on the public web);
 *  - the message guard, which is the trust boundary between the webapp and an
 *    iframe full of user-authored content;
 *  - the drawer reducer, whose only real subtlety is that a late nav ping must
 *    not resurrect a closed drawer.
 */

const PAGES_URL = 'http://localhost:7140';
const PAGES_ORIGIN = 'http://localhost:7140';

describe('originOf', () => {
  it('extracts the origin and drops path/query', () => {
    expect(originOf('http://localhost:7140/cs52/abc?embed=true')).toBe('http://localhost:7140');
    expect(originOf('https://pages.classmoji.io')).toBe('https://pages.classmoji.io');
  });

  it('returns null for unusable configuration rather than throwing', () => {
    expect(originOf('')).toBeNull();
    expect(originOf(undefined)).toBeNull();
    expect(originOf('not a url')).toBeNull();
  });
});

describe('pageFrameAllow', () => {
  // A bare `fullscreen` stops applying once the frame leaves its `src`'s origin.
  it('names the pages and slides origins for full screen', () => {
    expect(pageFrameAllow('https://pages.test/x', 'https://slides.test/')).toBe(
      'clipboard-write; fullscreen https://pages.test https://slides.test'
    );
  });

  it('leaves out an origin that is not configured, never leaving full screen without one', () => {
    expect(pageFrameAllow('https://pages.test', null)).toBe(
      'clipboard-write; fullscreen https://pages.test'
    );
    expect(pageFrameAllow('', null)).toBe('clipboard-write');
  });
});

describe('sitePageUrl', () => {
  it('builds a site URL from an origin and a slug', () => {
    expect(sitePageUrl('https://cs52.classmoji.io', 'syllabus')).toBe(
      'https://cs52.classmoji.io/syllabus'
    );
  });

  it('is empty when there is no site or no slug — the two "no public URL" cases', () => {
    expect(sitePageUrl(null, 'syllabus')).toBe('');
    expect(sitePageUrl('https://cs52.classmoji.io', null)).toBe('');
    expect(sitePageUrl('https://cs52.classmoji.io', undefined)).toBe('');
  });

  it('encodes the slug segment', () => {
    expect(sitePageUrl('https://cs52.classmoji.io', 'a b/c')).toBe(
      'https://cs52.classmoji.io/a%20b%2Fc'
    );
  });
});

describe('resolveOpenTarget', () => {
  const siteOrigin = 'https://cs52.classmoji.io';
  const siteSlugByPageId = { public1: 'syllabus' };
  const fallbackUrl = '/student/cs52/pages/members1';

  it('prefers the class site for a page that is actually served there', () => {
    expect(
      resolveOpenTarget({ siteOrigin, siteSlugByPageId, pageId: 'public1', fallbackUrl })
    ).toEqual({ url: 'https://cs52.classmoji.io/syllabus', isSite: true });
  });

  it('falls back in-app for a members-only page (absent from the site map)', () => {
    expect(
      resolveOpenTarget({ siteOrigin, siteSlugByPageId, pageId: 'members1', fallbackUrl })
    ).toEqual({ url: fallbackUrl, isSite: false });
  });

  it('falls back in-app when the class has no live site at all', () => {
    expect(
      resolveOpenTarget({
        siteOrigin: null,
        siteSlugByPageId: {},
        pageId: 'public1',
        fallbackUrl,
      })
    ).toEqual({ url: fallbackUrl, isSite: false });
  });

  it('falls back when no page is known yet', () => {
    expect(resolveOpenTarget({ siteOrigin, siteSlugByPageId, pageId: null, fallbackUrl })).toEqual({
      url: fallbackUrl,
      isSite: false,
    });
  });
});

describe('inAppPageUrl', () => {
  it('builds the reader URL for each role prefix', () => {
    expect(inAppPageUrl('/student', 'cs52', 'p1')).toBe('/student/cs52/pages/p1');
    expect(inAppPageUrl('assistant', 'cs52', 'p1')).toBe('/assistant/cs52/pages/p1');
  });

  it("carries a `from` nav section, so the reader's own breadcrumb can lead back to it", () => {
    expect(inAppPageUrl('/student', 'cs52', 'p1', 'calendar')).toBe(
      '/student/cs52/pages/p1?from=calendar'
    );
  });

  it('omits `from` when unset or null — the caller has nowhere more specific to name', () => {
    expect(inAppPageUrl('/student', 'cs52', 'p1', null)).toBe('/student/cs52/pages/p1');
    expect(inAppPageUrl('/student', 'cs52', 'p1', undefined)).toBe('/student/cs52/pages/p1');
  });
});

describe('lexiconPageUrl', () => {
  it("is the class's Lexicon page on the pages host, whatever the trailing slash", () => {
    expect(lexiconPageUrl(PAGES_URL, 'cs52')).toBe(`${PAGES_ORIGIN}/cs52/lexicon`);
    expect(lexiconPageUrl(`${PAGES_URL}/`, 'cs 52')).toBe(`${PAGES_ORIGIN}/cs%2052/lexicon`);
  });

  it("carries the view's role ceiling, as the docked reader does", () => {
    expect(lexiconPageUrl(PAGES_URL, 'cs52', 'STUDENT')).toBe(
      `${PAGES_ORIGIN}/cs52/lexicon?roleCeiling=STUDENT`
    );
    expect(lexiconPageUrl(PAGES_URL, 'cs52', 'ASSISTANT')).toBe(
      `${PAGES_ORIGIN}/cs52/lexicon?roleCeiling=ASSISTANT`
    );
    expect(lexiconPageUrl(PAGES_URL, 'cs52', undefined)).toBe(`${PAGES_ORIGIN}/cs52/lexicon`);
  });
});

describe('buildEmbedUrl', () => {
  it('embeds with the parent origin so the frame can verify its embedder', () => {
    expect(
      buildEmbedUrl({
        pagesUrl: PAGES_URL,
        classSlug: 'cs52',
        pageRef: 'p1',
        parentOrigin: 'http://localhost:3040',
      })
    ).toBe('http://localhost:7140/cs52/p1?embed=true&parentOrigin=http%3A%2F%2Flocalhost%3A3040');
  });

  it('omits parentOrigin when unknown and tolerates a trailing slash', () => {
    expect(
      buildEmbedUrl({ pagesUrl: 'http://localhost:7140/', classSlug: 'cs52', pageRef: 'p1' })
    ).toBe('http://localhost:7140/cs52/p1?embed=true');
  });

  it('carries the resolved theme so the reader matches the app, not the OS', () => {
    expect(
      buildEmbedUrl({
        pagesUrl: PAGES_URL,
        classSlug: 'cs52',
        pageRef: 'p1',
        parentOrigin: 'http://localhost:3040',
        theme: 'dark',
      })
    ).toBe(
      'http://localhost:7140/cs52/p1?embed=true&parentOrigin=http%3A%2F%2Flocalhost%3A3040&theme=dark'
    );
  });

  it('omits the theme param when none is given — the reader falls back to OS', () => {
    expect(
      buildEmbedUrl({ pagesUrl: PAGES_URL, classSlug: 'cs52', pageRef: 'p1', theme: null })
    ).toBe('http://localhost:7140/cs52/p1?embed=true');
  });
});

describe('readPagesMessage', () => {
  const frameWindow = { name: 'frame' };
  const nav = {
    type: 'classmoji:page-nav',
    classroomSlug: 'cs52',
    pageId: 'p2',
    pageSlug: 'lab-1',
    title: 'Lab 1',
  };
  const ctx = { pagesOrigin: PAGES_ORIGIN, frameWindow, classSlug: 'cs52' };

  it('accepts a well-formed nav ping from the pages origin and our own frame', () => {
    expect(readPagesMessage({ origin: PAGES_ORIGIN, data: nav, source: frameWindow }, ctx)).toEqual(
      nav
    );
  });

  it('accepts the escape ping', () => {
    expect(
      readPagesMessage(
        { origin: PAGES_ORIGIN, data: { type: 'classmoji:page-esc' }, source: frameWindow },
        ctx
      )
    ).toEqual({ type: 'classmoji:page-esc' });
  });

  it('rejects any other origin — the whole point of the guard', () => {
    expect(
      readPagesMessage({ origin: 'https://evil.example', data: nav, source: frameWindow }, ctx)
    ).toBeNull();
  });

  it('rejects a same-origin message from a different window (nested/sibling frame)', () => {
    expect(
      readPagesMessage({ origin: PAGES_ORIGIN, data: nav, source: { name: 'other' } }, ctx)
    ).toBeNull();
  });

  it('rejects a ping for a different classroom', () => {
    expect(
      readPagesMessage(
        { origin: PAGES_ORIGIN, data: { ...nav, classroomSlug: 'other' }, source: frameWindow },
        ctx
      )
    ).toBeNull();
  });

  it('rejects malformed payloads and unknown types', () => {
    for (const data of [null, 'nav', { type: 'classmoji:page-nav' }, { type: 'other' }, {}]) {
      expect(readPagesMessage({ origin: PAGES_ORIGIN, data, source: frameWindow }, ctx)).toBeNull();
    }
  });

  it('is inert when the pages origin is unknown', () => {
    expect(
      readPagesMessage(
        { origin: PAGES_ORIGIN, data: nav, source: frameWindow },
        { ...ctx, pagesOrigin: null }
      )
    ).toBeNull();
  });

  it('normalises a missing slug/title rather than trusting the shape', () => {
    expect(
      readPagesMessage(
        {
          origin: PAGES_ORIGIN,
          data: { type: 'classmoji:page-nav', classroomSlug: 'cs52', pageId: 'p2' },
          source: frameWindow,
        },
        ctx
      )
    ).toEqual({
      type: 'classmoji:page-nav',
      classroomSlug: 'cs52',
      pageId: 'p2',
      pageSlug: null,
      title: '',
    });
  });
});

describe('the Lexicon nav message', () => {
  const frameWindow = { name: 'frame' };
  const ctx = { pagesOrigin: PAGES_ORIGIN, frameWindow, classSlug: 'cs52' };
  const lexiconNav = { type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 'Lexicon' };

  it('accepts it from the pages origin, our own frame and this classroom', () => {
    expect(
      readPagesMessage({ origin: PAGES_ORIGIN, data: lexiconNav, source: frameWindow }, ctx)
    ).toEqual(lexiconNav);
  });

  it('refuses it from another origin, another window or another classroom', () => {
    expect(
      readPagesMessage(
        { origin: 'https://evil.example', data: lexiconNav, source: frameWindow },
        ctx
      )
    ).toBeNull();
    expect(
      readPagesMessage({ origin: PAGES_ORIGIN, data: lexiconNav, source: { name: 'other' } }, ctx)
    ).toBeNull();
    expect(
      readPagesMessage(
        {
          origin: PAGES_ORIGIN,
          data: { ...lexiconNav, classroomSlug: 'other' },
          source: frameWindow,
        },
        ctx
      )
    ).toBeNull();
  });

  it('needs a classroom, and names the Lexicon when it sends no title', () => {
    expect(
      readPagesMessage(
        { origin: PAGES_ORIGIN, data: { type: 'classmoji:lexicon-nav' }, source: frameWindow },
        ctx
      )
    ).toBeNull();
    expect(
      readPagesMessage(
        {
          origin: PAGES_ORIGIN,
          data: { type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: 7 },
          source: frameWindow,
        },
        ctx
      )
    ).toEqual({ type: 'classmoji:lexicon-nav', classroomSlug: 'cs52', title: LEXICON_TITLE });
  });
});

describe('peekReducer', () => {
  it('opens on a page and tracks it as both anchor and current', () => {
    const state = peekReducer(INITIAL_PEEK_STATE, {
      type: 'open',
      pageId: 'p1',
      title: 'Lab 1',
    });
    expect(state).toEqual({
      open: true,
      pageId: 'p1',
      currentPageId: 'p1',
      title: 'Lab 1',
      deckTitle: null,
      roleCeiling: null,
      showsLexicon: false,
      from: null,
    });
  });

  it('carries the nav section it was opened from, for the in-app fallback URL', () => {
    const state = peekReducer(INITIAL_PEEK_STATE, {
      type: 'open',
      pageId: 'p1',
      title: 'Lab 1',
      from: 'calendar',
    });
    expect(state.from).toBe('calendar');
  });

  it('follows in-frame navigation without moving the iframe anchor', () => {
    const opened = peekReducer(INITIAL_PEEK_STATE, {
      type: 'open',
      pageId: 'p1',
      title: 'Lab 1',
    });
    const navigated = peekReducer(opened, { type: 'nav', pageId: 'p2', title: 'Resources' });
    expect(navigated).toEqual({
      open: true,
      pageId: 'p1',
      currentPageId: 'p2',
      title: 'Resources',
      deckTitle: null,
      roleCeiling: null,
      showsLexicon: false,
      from: null,
    });
  });

  it("keeps the drawer's own `from` across an in-frame nav to a different page", () => {
    const opened = peekReducer(INITIAL_PEEK_STATE, {
      type: 'open',
      pageId: 'p1',
      title: 'Lab 1',
      from: 'modules',
    });
    const navigated = peekReducer(opened, { type: 'nav', pageId: 'p2', title: 'Resources' });
    expect(navigated.from).toBe('modules');
  });

  // MUTATION: open the Lexicon as the current page → ↗ would point at a page
  // view of "lexicon", and this fails.
  it('opens on the Lexicon page with no current page, clamped to the view', () => {
    const state = peekReducer(INITIAL_PEEK_STATE, { type: 'open-lexicon', roleCeiling: 'STUDENT' });
    expect(state).toEqual({
      open: true,
      pageId: 'lexicon',
      currentPageId: null,
      title: 'Lexicon',
      deckTitle: null,
      roleCeiling: 'STUDENT',
      showsLexicon: true,
      from: null,
    });
    // A page opened next carries no ceiling of its own.
    expect(
      peekReducer(state, { type: 'open', pageId: 'p1', title: 'Lab 1' }).roleCeiling
    ).toBeNull();
  });

  // MUTATION: keep the deck's title past a page or the Lexicon → this fails.
  it('names the drawer after a deck while the frame shows it, until a page or the Lexicon', () => {
    const opened = peekReducer(INITIAL_PEEK_STATE, { type: 'open', pageId: 'p1', title: 'Lab 1' });
    const onDeck = peekReducer(opened, { type: 'deck', title: 'Week 1' });
    expect(onDeck).toEqual({ ...opened, deckTitle: 'Week 1' });
    expect(peekReducer(onDeck, { type: 'deck', title: null })).toEqual(opened);
    expect(peekReducer(onDeck, { type: 'nav', pageId: 'p2', title: 'R' }).deckTitle).toBeNull();
    expect(peekReducer(onDeck, { type: 'lexicon', title: 'Lexicon' }).deckTitle).toBeNull();
    expect(peekReducer(INITIAL_PEEK_STATE, { type: 'deck', title: 'Week 1' })).toBe(
      INITIAL_PEEK_STATE
    );
  });

  it('names the drawer after the Lexicon while the frame shows it, and a page again after', () => {
    const opened = peekReducer(INITIAL_PEEK_STATE, {
      type: 'open',
      pageId: 'p1',
      title: 'Lab 1',
    });
    const onLexicon = peekReducer(opened, { type: 'lexicon', title: 'Lexicon' });
    expect(onLexicon).toEqual({ ...opened, title: 'Lexicon', showsLexicon: true });
    expect(peekReducer(opened, { type: 'lexicon', title: '' }).title).toBe('Lexicon');
    expect(peekReducer(onLexicon, { type: 'nav', pageId: 'p2', title: 'Resources' }).title).toBe(
      'Resources'
    );
    // MUTATION: keep showsLexicon past a page → the close button would still
    // name the Lexicon, and this fails.
    expect(
      peekReducer(onLexicon, { type: 'nav', pageId: 'p2', title: 'Resources' }).showsLexicon
    ).toBe(false);
    // Stale from a closed drawer: never reopens it.
    expect(peekReducer(INITIAL_PEEK_STATE, { type: 'lexicon', title: 'Lexicon' })).toBe(
      INITIAL_PEEK_STATE
    );
  });

  it('keeps the previous title when a nav ping carries none', () => {
    const opened = peekReducer(INITIAL_PEEK_STATE, {
      type: 'open',
      pageId: 'p1',
      title: 'Lab 1',
    });
    expect(peekReducer(opened, { type: 'nav', pageId: 'p2', title: '' }).title).toBe('Lab 1');
  });

  it('closes to a clean slate so a reopen never flashes the last page', () => {
    const opened = peekReducer(INITIAL_PEEK_STATE, {
      type: 'open',
      pageId: 'p1',
      title: 'Lab 1',
    });
    expect(peekReducer(opened, { type: 'close' })).toEqual(INITIAL_PEEK_STATE);
  });

  it('ignores a nav ping that arrives after close — a late unmount must not reopen', () => {
    expect(
      peekReducer(INITIAL_PEEK_STATE, { type: 'nav', pageId: 'p2', title: 'Resources' })
    ).toEqual(INITIAL_PEEK_STATE);
  });
});

describe('the cover message (a host that draws the cover itself)', () => {
  const frameWindow = { name: 'frame' };
  const ctx = { pagesOrigin: PAGES_ORIGIN, frameWindow, classSlug: 'cs52' };
  const cover = (over: Record<string, unknown> = {}) => ({
    type: 'classmoji:page-cover',
    classroomSlug: 'cs52',
    pageId: 'p1',
    url: 'https://cdn.example.com/cover.png?sig=abc',
    position: 30,
    ...over,
  });
  const read = (data: unknown, c = ctx) =>
    readPagesMessage({ origin: PAGES_ORIGIN, data, source: frameWindow }, c);

  it('accepts a cover from our frame, with its image and position', () => {
    expect(read(cover())).toEqual(cover());
  });

  it('accepts "no cover" (null url)', () => {
    expect(read(cover({ url: null }))).toMatchObject({ url: null });
  });

  it('keeps only http(s) urls: anything else is refused, not drawn', () => {
    for (const url of [
      'javascript:alert(1)',
      'data:image/svg+xml,<svg/>',
      'file:///etc/passwd',
      'not a url',
    ]) {
      expect(read(cover({ url }))).toBeNull();
    }
  });

  it('clamps the position to 0..100 and defaults a bad one to 50', () => {
    expect(read(cover({ position: 400 }))).toMatchObject({ position: 100 });
    expect(read(cover({ position: -5 }))).toMatchObject({ position: 0 });
    expect(read(cover({ position: 'x' }))).toMatchObject({ position: 50 });
  });

  it("refuses another classroom's cover, another origin and another window", () => {
    expect(read(cover({ classroomSlug: 'cs99' }))).toBeNull();
    expect(
      readPagesMessage({ origin: 'https://evil.test', data: cover(), source: frameWindow }, ctx)
    ).toBeNull();
    expect(readPagesMessage({ origin: PAGES_ORIGIN, data: cover(), source: {} }, ctx)).toBeNull();
  });

  it('is asked for with coverHost, and only then', () => {
    expect(
      buildEmbedUrl({ pagesUrl: PAGES_URL, classSlug: 'cs52', pageRef: 'p1', coverHost: true })
    ).toBe('http://localhost:7140/cs52/p1?embed=true&coverHost=true');
    expect(buildEmbedUrl({ pagesUrl: PAGES_URL, classSlug: 'cs52', pageRef: 'p1' })).not.toContain(
      'coverHost'
    );
  });
});

describe('the no-session message and the new-tab address', () => {
  const frameWindow = { name: 'frame' };
  const ctx = { pagesOrigin: PAGES_ORIGIN, frameWindow, classSlug: 'cs52' };
  const noSession = { type: 'classmoji:page-no-session', classroomSlug: 'cs52' };

  it('accepts it from the pages origin, our own frame and this classroom only', () => {
    expect(
      readPagesMessage({ origin: PAGES_ORIGIN, data: noSession, source: frameWindow }, ctx)
    ).toEqual(noSession);
    for (const event of [
      { origin: 'https://evil.example', data: noSession, source: frameWindow },
      { origin: PAGES_ORIGIN, data: noSession, source: { name: 'other' } },
      { origin: PAGES_ORIGIN, data: { ...noSession, classroomSlug: 'cs99' }, source: frameWindow },
      { origin: PAGES_ORIGIN, data: { type: 'classmoji:page-no-session' }, source: frameWindow },
    ]) {
      expect(readPagesMessage(event, ctx)).toBeNull();
    }
  });

  it('readerPageUrl is the page itself, with no embed params, clamped by the role ceiling', () => {
    expect(readerPageUrl({ pagesUrl: `${PAGES_URL}/`, classSlug: 'cs 52', pageRef: 'p1' })).toBe(
      `${PAGES_ORIGIN}/cs%2052/p1`
    );
    expect(
      readerPageUrl({
        pagesUrl: PAGES_URL,
        classSlug: 'cs52',
        pageRef: 'p1',
        roleCeiling: 'ASSISTANT',
      })
    ).toBe(`${PAGES_ORIGIN}/cs52/p1?roleCeiling=ASSISTANT`);
  });
});

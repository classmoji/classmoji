/**
 * Unit tests for the embed bridge (app/routes/$classroomSlug/embedBridge.ts).
 *
 * These run in the Playwright runner WITHOUT a browser or the dev stack — the
 * module under test is pure. It carries one security boundary: the origin this
 * document is allowed to postMessage to when the webapp frames it.
 *
 * The rule being pinned down is that `?parentOrigin=` is an ASSERTION by
 * whoever built the embed URL, and WEBAPP_URL is the authority. A mismatch is
 * not "prefer the server value" — it is silence, because a mismatch means
 * something we are not deployed against is framing us.
 */

import { expect, test } from '@playwright/test';
// @ts-expect-error -- jsdom ships no type declarations; only the constructor is used.
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import {
  LEXICON_NAV_MESSAGE,
  PAGE_COVER_MESSAGE,
  PAGE_NAV_MESSAGE,
  buildCoverMessage,
  buildEmbeddedLexiconHref,
  buildEmbeddedPageHref,
  buildLexiconNavMessage,
  buildNavMessage,
  termAnchorId,
  termIdFromHash,
  embedParentOriginFor,
  bridgeParentOrigin,
  bridgeTarget,
  buildScrollMessage,
  keptLinkWithEmbedParams,
  useBridgeParentOrigin,
  resolveEmbedParentOrigin,
  resolveNavGridHref,
} from '../../app/routes/$classroomSlug/embedBridge.ts';
import { loadLexiconPage } from '../../app/routes/$classroomSlug.lexicon/lexiconPage.server.ts';
import { applyRoleCeiling } from '../../app/utils/roleCeiling.ts';

const WEBAPP = 'http://localhost:3040';

test.describe('resolveEmbedParentOrigin', () => {
  test('is inert when the document is not embedded', () => {
    expect(
      resolveEmbedParentOrigin({
        isEmbedded: false,
        parentOriginParam: WEBAPP,
        webappUrl: WEBAPP,
      })
    ).toBeNull();
  });

  test('is inert when WEBAPP_URL is unset or unparseable — no authority, no messages', () => {
    expect(
      resolveEmbedParentOrigin({
        isEmbedded: true,
        parentOriginParam: WEBAPP,
        webappUrl: '',
      })
    ).toBeNull();
    expect(
      resolveEmbedParentOrigin({
        isEmbedded: true,
        parentOriginParam: WEBAPP,
        webappUrl: 'not a url',
      })
    ).toBeNull();
    expect(resolveEmbedParentOrigin({ isEmbedded: true, parentOriginParam: WEBAPP })).toBeNull();
  });

  test('uses the configured webapp origin when the URL makes no claim', () => {
    expect(resolveEmbedParentOrigin({ isEmbedded: true, webappUrl: WEBAPP })).toBe(WEBAPP);
    expect(
      resolveEmbedParentOrigin({
        isEmbedded: true,
        parentOriginParam: null,
        webappUrl: WEBAPP,
      })
    ).toBe(WEBAPP);
  });

  test('accepts a corroborating claim, including one carrying a path', () => {
    expect(
      resolveEmbedParentOrigin({
        isEmbedded: true,
        parentOriginParam: WEBAPP,
        webappUrl: `${WEBAPP}/`,
      })
    ).toBe(WEBAPP);
    expect(
      resolveEmbedParentOrigin({
        isEmbedded: true,
        parentOriginParam: `${WEBAPP}/student/cs52`,
        webappUrl: WEBAPP,
      })
    ).toBe(WEBAPP);
  });

  test('stays silent when the embedder claims an origin we are not deployed against', () => {
    for (const claim of [
      'https://evil.example',
      'http://localhost:3041',
      'https://localhost:3040',
      'http://127.0.0.1:3040',
    ]) {
      expect(
        resolveEmbedParentOrigin({
          isEmbedded: true,
          parentOriginParam: claim,
          webappUrl: WEBAPP,
        }),
        `claim ${claim} must not be trusted`
      ).toBeNull();
    }
  });

  // An opaque scheme parses but yields the origin "null" (the string), which is
  // not our authority — so it lands in the mismatch branch and we stay silent.
  // Pinned deliberately: a present-but-nonsense claim is a wrong claim, and the
  // conservative reading is the one that cannot leak.
  test('treats a present-but-nonsense claim as a mismatch, not as absence', () => {
    for (const claim of ['javascript:alert(1)', 'data:text/html,x', 'about:blank']) {
      expect(
        resolveEmbedParentOrigin({
          isEmbedded: true,
          parentOriginParam: claim,
          webappUrl: WEBAPP,
        }),
        `claim ${claim} must not be trusted`
      ).toBeNull();
    }
  });

  // Whereas a claim that is not a URL at all is indistinguishable from noise
  // and falls through to "no claim made".
  test('falls through to the configured origin when the claim is not a URL', () => {
    expect(
      resolveEmbedParentOrigin({
        isEmbedded: true,
        parentOriginParam: 'not a url',
        webappUrl: WEBAPP,
      })
    ).toBe(WEBAPP);
  });
});

// The browser side of the bridge: a page an LMS frames directly (a Canvas
// page item) posts nothing, so the browser logs no refused target origin.
test.describe('bridgeParentOrigin', () => {
  const CANVAS = 'https://school.instructure.com';
  const frameWith = (ancestors: string[] | 'absent' | 'throws' | 'top'): Window => {
    const location: Record<string, unknown> = {};
    if (ancestors === 'throws') {
      Object.defineProperty(location, 'ancestorOrigins', {
        get() {
          throw new Error('denied');
        },
      });
    } else if (Array.isArray(ancestors)) {
      const list: Record<number, string> & { length: number } = { length: ancestors.length };
      ancestors.forEach((origin, i) => (list[i] = origin));
      location.ancestorOrigins = list;
    }
    const win = { location } as Record<string, unknown>;
    win.self = win;
    win.top = ancestors === 'top' ? win : {};
    return win as unknown as Window;
  };

  // MUTATION: return `origin` whatever the parent → the Canvas frame posts; this fails.
  test('posts only when the parent is the webapp, under an LMS page too', () => {
    expect(bridgeParentOrigin(frameWith([WEBAPP]), WEBAPP, false)).toBe(WEBAPP);
    expect(bridgeParentOrigin(frameWith([WEBAPP, CANVAS]), WEBAPP, false)).toBe(WEBAPP);
    expect(bridgeParentOrigin(frameWith([CANVAS]), WEBAPP, true)).toBeNull();
    expect(bridgeParentOrigin(frameWith([CANVAS, WEBAPP]), WEBAPP, true)).toBeNull();
    expect(bridgeParentOrigin(frameWith('top'), WEBAPP, true)).toBeNull();
    expect(bridgeParentOrigin(frameWith([WEBAPP]), null, true)).toBeNull();
  });

  // MUTATION: drop the embed-param fallback → a Firefox reader never posts; this fails.
  test('without the list, posts only for a load that asked for the bridge', () => {
    for (const ancestors of ['absent', 'throws', []] as const) {
      expect(bridgeParentOrigin(frameWith(ancestors as never), WEBAPP, true)).toBe(WEBAPP);
      expect(bridgeParentOrigin(frameWith(ancestors as never), WEBAPP, false)).toBeNull();
    }
  });
});

// A link the LMS frame keeps in it (keepOwnLinksInFrame) to this app carries
// the reader's embed params, so a browser without `ancestorOrigins` (Firefox)
// keeps the next page's bridge.
test.describe('keptLinkWithEmbedParams', () => {
  const PAGES = 'http://localhost:7100';
  const READER = {
    origin: PAGES,
    search: `?embed=true&parentOrigin=${WEBAPP}&theme=dark&roleCeiling=STUDENT&preview=1`,
  };

  // MUTATION: leave the kept link bare → the next page has no ?embed=true; this fails.
  test('a link to this app carries the reader’s embed params, and no others', () => {
    const kept = keptLinkWithEmbedParams(new URL(`${PAGES}/cs52/p-2`), READER);
    expect(kept.searchParams.get('embed')).toBe('true');
    expect(kept.searchParams.get('parentOrigin')).toBe(WEBAPP);
    expect(kept.searchParams.get('theme')).toBe('dark');
    expect(kept.searchParams.get('roleCeiling')).toBe('STUDENT');
    expect(kept.searchParams.has('preview')).toBe(false);
    expect(`${kept.origin}${kept.pathname}`).toBe(`${PAGES}/cs52/p-2`);
  });

  // MUTATION: drop the host-drawn cover or the content-sized frame from the
  // params a kept link carries → this fails.
  test('a link from the editor window keeps its cover host and its sizing', () => {
    const kept = keptLinkWithEmbedParams(new URL(`${PAGES}/cs52/p-2`), {
      origin: PAGES,
      search: `?embed=true&coverHost=true&autoHeight=true`,
    });
    expect(kept.searchParams.get('coverHost')).toBe('true');
    expect(kept.searchParams.get('autoHeight')).toBe('true');
    const plain = keptLinkWithEmbedParams(new URL(`${PAGES}/cs52/p-2`), {
      origin: PAGES,
      search: `?embed=true&coverHost=1&autoHeight=yes`,
    });
    expect(plain.searchParams.has('coverHost')).toBe(false);
    expect(plain.searchParams.has('autoHeight')).toBe(false);
  });

  // MUTATION: mark every kept link to the slides app, or a link to another
  // host, or none → this fails.
  test('a link to the slides app from the reader’s page carries the reader’s mark', () => {
    const SLIDES = 'http://localhost:6500';
    const deck = new URL(`${SLIDES}/d-1?x=1#/2`);
    const kept = keptLinkWithEmbedParams(deck, READER, SLIDES);
    expect(kept.href).toBe(`${SLIDES}/d-1?x=1&cm_reader=1#/2`);
    // Not the reader's page, no slides app known, or another host: as it is.
    expect(keptLinkWithEmbedParams(deck, { origin: PAGES, search: '' }, SLIDES).href).toBe(
      deck.href
    );
    expect(keptLinkWithEmbedParams(deck, READER).href).toBe(deck.href);
    const elsewhere = new URL(`${WEBAPP}/student/cs52/modules`);
    expect(keptLinkWithEmbedParams(elsewhere, READER, SLIDES).href).toBe(elsewhere.href);
  });

  test('keeps what the link names itself, and its hash', () => {
    const kept = keptLinkWithEmbedParams(
      new URL(`${PAGES}/cs52/lexicon?theme=light#term-1`),
      READER
    );
    expect(kept.searchParams.get('theme')).toBe('light');
    expect(kept.searchParams.get('embed')).toBe('true');
    expect(kept.hash).toBe('#term-1');
  });

  // MUTATION: add the params to any host → a link to the webapp or slides carries them; this fails.
  test('leaves a link to another host, or from a document that is not embedded, as it is', () => {
    const elsewhere = new URL(`${WEBAPP}/student/cs52/modules`);
    expect(keptLinkWithEmbedParams(elsewhere, READER).href).toBe(elsewhere.href);
    const bare = new URL(`${PAGES}/cs52/p-2`);
    expect(keptLinkWithEmbedParams(bare, { origin: PAGES, search: '' }).href).toBe(bare.href);
  });

  test('the pages root hands it to the LMS frame’s kept links', async () => {
    const { readFileSync } = await import('fs');
    const root = readFileSync(new URL('../../app/root.tsx', import.meta.url), 'utf8');
    expect(root).toMatch(
      /keepOwnLinksInFrame\(window, keepKey\.split\(' '\), \{\s*rewrite: url => keptLinkWithEmbedParams\(url, window\.location, keptSlidesOrigin\),\s*\}\)/
    );
  });
});

// A page link the reader's frame keeps (keepOwnLinksInFrame) loads the next
// page into that frame as a new document with no embed params: that load
// still tells the reader where it went, so its header follows.
test.describe('embedParentOriginFor', () => {
  const PAGE = new URL('http://localhost:7100/cs52/p-welcome');
  const dest = (value?: string) =>
    new Headers(value === undefined ? {} : { 'sec-fetch-dest': value });

  // MUTATION: drop the Sec-Fetch-Dest branch → null for the framed load; this fails.
  test('a document loaded into a frame without ?embed=true gets the webapp origin', () => {
    expect(
      embedParentOriginFor({
        isEmbedded: false,
        url: PAGE,
        headers: dest('iframe'),
        webappUrl: WEBAPP,
      })
    ).toBe(WEBAPP);
  });

  test('a top-level document, a data request or a missing header without ?embed=true gets none', () => {
    for (const headers of [dest('document'), dest('empty'), dest()]) {
      expect(
        embedParentOriginFor({ isEmbedded: false, url: PAGE, headers, webappUrl: WEBAPP })
      ).toBeNull();
    }
  });

  test('?embed=true keeps the rule it has, whatever the header says', () => {
    expect(
      embedParentOriginFor({ isEmbedded: true, url: PAGE, headers: dest(), webappUrl: WEBAPP })
    ).toBe(WEBAPP);
  });

  // MUTATION: pass the framed load no parentOrigin claim → the mismatch posts; this fails.
  test('a framed load still answers a mismatched parentOrigin claim, or no WEBAPP_URL, with silence', () => {
    const claimed = new URL(
      `${PAGE.href}?parentOrigin=${encodeURIComponent('https://evil.example')}`
    );
    expect(
      embedParentOriginFor({
        isEmbedded: false,
        url: claimed,
        headers: dest('iframe'),
        webappUrl: WEBAPP,
      })
    ).toBeNull();
    expect(
      embedParentOriginFor({
        isEmbedded: false,
        url: PAGE,
        headers: dest('iframe'),
        webappUrl: null,
      })
    ).toBeNull();
  });
});

test.describe('buildScrollMessage', () => {
  // MUTATION: drop the Lexicon page's flag, or send it from a page → this fails.
  test('the Lexicon page’s jump says so; a page’s does not', () => {
    expect(
      buildScrollMessage({ classroomSlug: 'cs52', top: -40, align: 'start', offset: 72 })
    ).toEqual({
      type: 'classmoji:page-scroll',
      classroomSlug: 'cs52',
      top: 0,
      align: 'start',
      offset: 72,
    });
    expect(
      buildScrollMessage({ classroomSlug: 'cs52', top: 900, align: 'start', lexicon: true })
    ).toEqual({
      type: 'classmoji:page-scroll',
      classroomSlug: 'cs52',
      top: 900,
      align: 'start',
      offset: 0,
      lexicon: true,
    });
  });

  test('the Lexicon page sends its jump with the flag', async () => {
    const { readFileSync } = await import('fs');
    const page = readFileSync(
      new URL('../../app/components/lexicon/page/LexiconPage.tsx', import.meta.url),
      'utf8'
    );
    expect(page).toMatch(/offset: JUMP_OFFSET,\s*lexicon: true,\s*\}\)/);
  });
});

test.describe('buildNavMessage', () => {
  test('carries the identity the host header and ↗ need', () => {
    expect(
      buildNavMessage({
        classroomSlug: 'cs52',
        page: { id: 'p1', title: 'Lab 1', slug: 'lab-1' },
      })
    ).toEqual({
      type: PAGE_NAV_MESSAGE,
      classroomSlug: 'cs52',
      pageId: 'p1',
      pageSlug: 'lab-1',
      title: 'Lab 1',
    });
  });

  test('normalises a slug-less or title-less page', () => {
    expect(buildNavMessage({ classroomSlug: 'cs52', page: { id: 'p1' } })).toEqual({
      type: PAGE_NAV_MESSAGE,
      classroomSlug: 'cs52',
      pageId: 'p1',
      pageSlug: null,
      title: '',
    });
  });
});

test.describe('buildEmbeddedPageHref', () => {
  test('forwards only embed, parentOrigin and theme from the current search', () => {
    expect(
      buildEmbeddedPageHref(
        'cs52',
        'p1',
        'embed=true&parentOrigin=http%3A%2F%2Flocalhost%3A3040&theme=dark'
      )
    ).toBe('/cs52/p1?embed=true&parentOrigin=http%3A%2F%2Flocalhost%3A3040&theme=dark');
  });

  test('drops per-page staff state — preview/notice/auto_merged must not ride along', () => {
    expect(
      buildEmbeddedPageHref('cs52', 'p1', 'embed=true&preview=abc&notice=saved&auto_merged=1')
    ).toBe('/cs52/p1?embed=true');
  });

  test('a bare (canonical-editor) search yields a bare href — never chrome-less embed', () => {
    // `embed` is forwarded, not forced: a click in the canonical pages app has
    // no `embed` in its URL and must keep its full chrome.
    expect(buildEmbeddedPageHref('cs52', 'p1', '')).toBe('/cs52/p1');
    expect(buildEmbeddedPageHref('cs52', 'p1', 'preview=abc')).toBe('/cs52/p1');
  });

  test('only the two real theme values forward; anything else falls through to OS', () => {
    expect(buildEmbeddedPageHref('cs52', 'p1', 'embed=true&theme=light')).toBe(
      '/cs52/p1?embed=true&theme=light'
    );
    expect(buildEmbeddedPageHref('cs52', 'p1', 'embed=true&theme=purple')).toBe(
      '/cs52/p1?embed=true'
    );
    expect(buildEmbeddedPageHref('cs52', 'p1', 'embed=true&theme=')).toBe('/cs52/p1?embed=true');
  });

  test('encodes both segments', () => {
    expect(buildEmbeddedPageHref('x y', 'a/b', 'embed=true')).toBe('/x%20y/a%2Fb?embed=true');
  });

  test("keeps the host's role ceiling, so a link never leaves the role the host shows", () => {
    expect(buildEmbeddedPageHref('cs52', 'p1', 'embed=true&roleCeiling=STUDENT')).toBe(
      '/cs52/p1?embed=true&roleCeiling=STUDENT'
    );
    expect(buildEmbeddedPageHref('cs52', 'p1', 'embed=true&roleCeiling=ASSISTANT')).toBe(
      '/cs52/p1?embed=true&roleCeiling=ASSISTANT'
    );
  });

  test('drops a role ceiling parseRoleCeiling refuses', () => {
    for (const bad of ['OWNER', 'TEACHER', 'student', '']) {
      expect(buildEmbeddedPageHref('cs52', 'p1', `embed=true&roleCeiling=${bad}`), bad).toBe(
        '/cs52/p1?embed=true'
      );
    }
  });
});

test.describe('resolveNavGridHref', () => {
  const anchor = (attrs: Record<string, string>) => ({
    getAttribute: (name: string) => attrs[name] ?? null,
  });

  test('resolves a page entry to an embedded page URL', () => {
    expect(
      resolveNavGridHref(
        anchor({ 'data-kind': 'page', 'data-page-id': 'p1' }),
        'cs52',
        'embed=true'
      )
    ).toBe('/cs52/p1?embed=true');
  });

  test('leaves external entries and ordinary links alone', () => {
    expect(resolveNavGridHref(anchor({ 'data-kind': 'external' }), 'cs52')).toBeNull();
    expect(resolveNavGridHref(anchor({ 'data-kind': 'page' }), 'cs52')).toBeNull();
    expect(resolveNavGridHref(null, 'cs52')).toBeNull();
  });

  test('encodes both segments', () => {
    expect(
      resolveNavGridHref(
        anchor({ 'data-kind': 'page', 'data-page-id': 'a/b' }),
        'x y',
        'embed=true'
      )
    ).toBe('/x%20y/a%2Fb?embed=true');
  });
});

test.describe('the cover message and coverHost', () => {
  test('buildCoverMessage carries the page, its cover url and position', () => {
    expect(
      buildCoverMessage({
        classroomSlug: 'cs1',
        pageId: 'p1',
        url: 'https://x/c.png',
        position: 30,
      })
    ).toEqual({
      type: PAGE_COVER_MESSAGE,
      classroomSlug: 'cs1',
      pageId: 'p1',
      url: 'https://x/c.png',
      position: 30,
    });
    expect(
      buildCoverMessage({
        classroomSlug: 'cs1',
        pageId: 'p1',
        url: null,
        position: 50,
      }).url
    ).toBeNull();
  });

  test('an in-frame link keeps coverHost, and never invents it', () => {
    expect(
      buildEmbeddedPageHref(
        'cs1',
        'p2',
        '?embed=true&parentOrigin=http%3A%2F%2Fa.test&coverHost=true'
      )
    ).toBe('/cs1/p2?embed=true&parentOrigin=http%3A%2F%2Fa.test&coverHost=true');
    expect(buildEmbeddedPageHref('cs1', 'p2', '?embed=true')).toBe('/cs1/p2?embed=true');
    expect(buildEmbeddedPageHref('cs1', 'p2', '?coverHost=1')).toBe('/cs1/p2');
  });
});

test.describe('the Lexicon page in the frame', () => {
  test('a term anchor and its hash read back as the same id', () => {
    const id = '0b6d7a52-3c1e-4d8f-9a2b-6f1e2d3c4b5a';
    expect(termIdFromHash(`#${termAnchorId(id)}`)).toBe(id);
    expect(termIdFromHash(`#${encodeURIComponent(termAnchorId(id))}`)).toBe(id);
    expect(termIdFromHash(termAnchorId(id))).toBe(id);
    // The href the page's links build reads back too.
    const href = buildEmbeddedLexiconHref('cs52', 'embed=true', id);
    expect(termIdFromHash(href.slice(href.indexOf('#')))).toBe(id);
  });

  test('a hash that names no term is null, never an error', () => {
    for (const hash of [
      '',
      '#',
      '#term-',
      '#top',
      '#terms-abc',
      '#%',
      '#term-%E0%A4',
      '#%E0%A4%A',
    ]) {
      expect(() => termIdFromHash(hash), hash).not.toThrow();
      expect(termIdFromHash(hash), hash).toBeNull();
    }
  });

  test('its nav message is its own type, so a host never takes it for a page', () => {
    const message = buildLexiconNavMessage({ classroomSlug: 'cs52' });
    expect(message).toEqual({
      type: LEXICON_NAV_MESSAGE,
      classroomSlug: 'cs52',
      title: 'Lexicon',
    });
    expect(message.type).not.toBe(PAGE_NAV_MESSAGE);
    expect(message).not.toHaveProperty('pageId');
  });

  test('its links keep the embed params the page links keep, plus the host’s role ceiling', () => {
    const search =
      'embed=true&parentOrigin=http%3A%2F%2Flocalhost%3A3040&theme=dark&autoHeight=true&preview=x&roleCeiling=STUDENT';
    expect(buildEmbeddedLexiconHref('cs52', search)).toBe(
      '/cs52/lexicon?embed=true&parentOrigin=http%3A%2F%2Flocalhost%3A3040&theme=dark&autoHeight=true&roleCeiling=STUDENT'
    );
    expect(buildEmbeddedLexiconHref('cs52', 'embed=true&roleCeiling=ASSISTANT', 'abc')).toBe(
      '/cs52/lexicon?embed=true&roleCeiling=ASSISTANT#term-abc'
    );
    // Only a ceiling the loader reads is kept.
    for (const bad of ['OWNER', 'TEACHER', 'student', '']) {
      expect(buildEmbeddedLexiconHref('cs52', `embed=true&roleCeiling=${bad}`), bad).toBe(
        '/cs52/lexicon?embed=true'
      );
    }
    expect(buildEmbeddedLexiconHref('cs52', '')).toBe('/cs52/lexicon');
  });

  test('an owner reading through the /student frame lands on the student’s Lexicon', async () => {
    const href = buildEmbeddedLexiconHref(
      'cs52',
      'embed=true&parentOrigin=http%3A%2F%2Flocalhost%3A3040&roleCeiling=STUDENT',
      'abc'
    );
    const url = new URL(href, 'http://pages.classmoji.test');
    const data = await loadLexiconPage(
      { request: new Request(url), url, classroomSlug: 'cs52' },
      {
        getSession: async () => ({
          userId: 'owner',
          impersonated: false,
          impersonatedBy: null,
          confined: null,
        }),
        findClassroom: async slug => ({ id: 'cx', slug, name: 'CS 52', status: 'ACTIVE' }),
        // The service's rule over an accepted OWNER row, clamped as it clamps.
        lexiconViewer: async ({ roleCeiling }) => {
          const role = applyRoleCeiling('OWNER', roleCeiling);
          const staff = role !== 'STUDENT';
          return {
            role,
            acceptedRole: role,
            canRead: true,
            canWrite: staff,
            canKnow: true,
            seesDrafts: staff,
          };
        },
        listTerms: async () => [],
        listModules: async () => [{ id: 'm1', title: 'Week 1' }],
        recordMemberOrNonMemberRefusal: async () => {},
        recordView: async () => {},
      }
    );
    expect(data.access).toMatchObject({ staff: false, canDefine: false, canKnow: true });
    expect(data.formModules).toEqual([]);
  });

  test('a term link lands on that term’s entry', () => {
    expect(termAnchorId('abc')).toBe('term-abc');
    expect(buildEmbeddedLexiconHref('cs52', 'embed=true', 'abc')).toBe(
      '/cs52/lexicon?embed=true#term-abc'
    );
    expect(buildEmbeddedLexiconHref('x y', '', 'a/b')).toBe('/x%20y/lexicon#term-a%2Fb');
  });
});

// The pages layout's bridge origin (`useBridgeParentOrigin`), mounted: the
// server and the first browser render hand the components the loader's
// origin, so the two render the same; once mounted, the bridge keeps an
// origin only when the frame's parent is the webapp, and holds it across a
// bare pass.
test.describe('useBridgeParentOrigin', () => {
  const CANVAS = 'https://school.instructure.com';
  const frameWith = (ancestors: string[] | 'absent'): Window => {
    const location: Record<string, unknown> = {};
    if (Array.isArray(ancestors)) {
      const list: Record<number, string> & { length: number } = { length: ancestors.length };
      ancestors.forEach((origin, i) => (list[i] = origin));
      location.ancestorOrigins = list;
    }
    const win = { location } as Record<string, unknown>;
    win.self = win;
    win.top = {};
    return win as unknown as Window;
  };
  type Seen = { handed: string | null; kept: string | null };
  const last: { ref: { current: string | null } | null } = { ref: null };
  /** The last render's handed origin, with the origin the bridge keeps now. */
  const now = (seen: Seen[]): Seen => ({
    handed: seen.at(-1)?.handed ?? null,
    kept: last.ref?.current ?? null,
  });
  const Probe = (props: {
    origin: string | null;
    embedded: boolean;
    win: Window;
    seen: Seen[];
  }) => {
    const { parentOriginRef, handedOrigin } = useBridgeParentOrigin(
      props.origin,
      props.embedded,
      props.win
    );
    props.seen.push({ handed: handedOrigin, kept: null });
    // The kept origin, read after the effects ran (`last`).
    last.ref = parentOriginRef;
    return createElement('i', { 'data-handed': handedOrigin ?? '' });
  };

  const g = globalThis as Record<string, unknown>;
  const saved: Record<string, unknown> = {};
  let dom: { window: Window & typeof globalThis };
  test.beforeAll(() => {
    dom = new JSDOM('<!DOCTYPE html><body></body>');
    for (const key of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT']) saved[key] = g[key];
    g.window = dom.window;
    g.document = dom.window.document;
    g.IS_REACT_ACT_ENVIRONMENT = true;
  });
  test.afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete g[key];
      else g[key] = value;
    }
  });
  const mount = () => {
    const container = dom.window.document.createElement('div');
    const root = createRoot(container);
    return {
      render: (props: Parameters<typeof Probe>[0]) =>
        act(() => root.render(createElement(Probe, props))),
      unmount: () => act(() => root.unmount()),
    };
  };

  // MUTATION: hand the components the browser-side origin on the first render
  // → the server and the browser render differently; this fails.
  test('the server and the first render hand the loader’s origin', () => {
    const seen: Seen[] = [];
    expect(
      renderToString(
        createElement(Probe, { origin: WEBAPP, embedded: true, win: frameWith([CANVAS]), seen })
      )
    ).toContain(`data-handed="${WEBAPP}"`);
    const view = mount();
    const first: Seen[] = [];
    view.render({ origin: WEBAPP, embedded: true, win: frameWith([CANVAS]), seen: first });
    expect(first[0]).toEqual({ handed: WEBAPP, kept: null });
    view.unmount();
  });

  // MUTATION: keep the loader's origin whatever frames the page, or drop it
  // at a bare pass → this fails.
  test('keeps the origin only under the webapp, and holds it across a bare pass', () => {
    const inReader = mount();
    const seen: Seen[] = [];
    inReader.render({ origin: WEBAPP, embedded: true, win: frameWith([WEBAPP, CANVAS]), seen });
    expect(now(seen)).toEqual({ handed: WEBAPP, kept: WEBAPP });
    // A bare in-frame link: the loader resolves no origin.
    inReader.render({ origin: null, embedded: false, win: frameWith([WEBAPP, CANVAS]), seen });
    expect(now(seen)).toEqual({ handed: WEBAPP, kept: WEBAPP });
    inReader.unmount();

    const underLms = mount();
    const lms: Seen[] = [];
    underLms.render({ origin: WEBAPP, embedded: true, win: frameWith([CANVAS]), seen: lms });
    expect(now(lms)).toEqual({ handed: null, kept: null });
    underLms.unmount();

    // Firefox: no list; only a load that asked for the bridge keeps it.
    const unlisted = mount();
    const ff: Seen[] = [];
    unlisted.render({ origin: WEBAPP, embedded: true, win: frameWith('absent'), seen: ff });
    expect(now(ff)).toEqual({ handed: WEBAPP, kept: WEBAPP });
    unlisted.unmount();
  });

  // MUTATION: mark a deck link only from an address with ?embed=true, keep
  // marking once the layout goes, or mark under the LMS → this fails.
  test('a page whose layout keeps the reader’s origin marks its deck links, embed params or not', () => {
    const SLIDES = 'http://localhost:6500';
    const deck = new URL(`${SLIDES}/d-1`);
    const bare = { origin: 'http://localhost:7100', search: '' };
    const marked = () => keptLinkWithEmbedParams(deck, bare, SLIDES).searchParams.has('cm_reader');

    // Firefox: the reader's load kept the origin; a pass then drops ?embed=true.
    const inReader = mount();
    inReader.render({ origin: WEBAPP, embedded: true, win: frameWith('absent'), seen: [] });
    inReader.render({ origin: null, embedded: false, win: frameWith('absent'), seen: [] });
    expect(marked()).toBe(true);
    inReader.unmount();
    expect(marked()).toBe(false);

    const underLms = mount();
    underLms.render({ origin: WEBAPP, embedded: true, win: frameWith([CANVAS]), seen: [] });
    expect(marked()).toBe(false);
    underLms.unmount();
  });

  // MUTATION: post to the handed origin as it is (or drop the embed-param
  // fallback, or the kept origin) → the first commit under an LMS page posts
  // to the webapp's origin, or a Firefox reader after a bare pass posts
  // nothing; this fails.
  test('bridgeTarget: a post at mount goes only to a parent that is that origin, or to the kept one', () => {
    const withSearch = (win: Window, search: string) => {
      (win.location as unknown as { search: string }).search = search;
      return win;
    };
    // Before any layout has kept an origin (the first commit).
    expect(bridgeTarget(WEBAPP, frameWith([CANVAS]))).toBeNull();
    expect(bridgeTarget(WEBAPP, withSearch(frameWith([CANVAS]), '?embed=true'))).toBeNull();
    expect(bridgeTarget(WEBAPP, frameWith([WEBAPP, CANVAS]))).toBe(WEBAPP);
    expect(bridgeTarget(WEBAPP, withSearch(frameWith('absent'), '?embed=true'))).toBe(WEBAPP);
    expect(bridgeTarget(WEBAPP, withSearch(frameWith('absent'), ''))).toBeNull();
    expect(bridgeTarget(null, frameWith([WEBAPP]))).toBeNull();

    // Firefox: the reader's load kept the origin; a bare pass then drops ?embed=true.
    const inReader = mount();
    inReader.render({ origin: WEBAPP, embedded: true, win: frameWith('absent'), seen: [] });
    inReader.render({ origin: null, embedded: false, win: frameWith('absent'), seen: [] });
    expect(bridgeTarget(WEBAPP, withSearch(frameWith('absent'), ''))).toBe(WEBAPP);
    inReader.unmount();
    expect(bridgeTarget(WEBAPP, withSearch(frameWith('absent'), ''))).toBeNull();
  });

  // One place holds the origin: every component that posts to the host asks
  // `bridgeTarget` at post time (the Lexicon page's arrival jump and the
  // hosted cover can post in the layout's first commit, the outline, the
  // comments and the cover drag after it). The layout's own bridge posts to
  // the origin it keeps; the no-session page is a server-written script. The
  // Lexicon page's post is run for real under an LMS page in
  // lexicon-page-ui.spec.ts.
  // MUTATION: post a component's message to a handed origin as it is → this fails.
  test('every component post to the host goes to the origin bridgeTarget gives', async () => {
    const { readFileSync, readdirSync } = await import('fs');
    const { join } = await import('path');
    const { fileURLToPath } = await import('url');
    const appDir = fileURLToPath(new URL('../../app/', import.meta.url));
    const own = new Set([
      join(appDir, 'routes/$classroomSlug/route.tsx'),
      join(appDir, 'utils/noSessionFrame.server.ts'),
    ]);
    const files = (readdirSync(appDir, { recursive: true }) as string[])
      .filter(file => /\.tsx?$/.test(file))
      .map(file => join(appDir, file))
      .filter(file => !own.has(file));
    const posters: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/window\.parent\.postMessage\(/g)) {
        posters.push(file);
        // The call's last argument, up to its closing parenthesis.
        let depth = 1;
        let i = (match.index ?? 0) + match[0].length;
        for (; i < source.length && depth > 0; i++) {
          if (source[i] === '(') depth += 1;
          if (source[i] === ')') depth -= 1;
        }
        const call = source.slice(match.index, i);
        expect(call.trim(), file).toMatch(/,\s*target\s*\)$/);
        const before = source.slice(Math.max(0, (match.index ?? 0) - 400), match.index);
        expect(before, file).toMatch(/const target = [^;]*bridgeTarget\(/);
      }
    }
    const names = [...new Set(posters.map(file => file.slice(appDir.length)))].sort();
    expect(names).toEqual([
      'components/comments/CommentsHost.tsx',
      'components/editor/HeaderImage.tsx',
      'components/lexicon/page/LexiconPage.tsx',
      'components/outline/PageOutline.tsx',
      'routes/$classroomSlug.$pageId/route.tsx',
    ]);
  });

  test('the pages layout takes its origins from it', async () => {
    const { readFileSync } = await import('fs');
    const layout = readFileSync(
      new URL('../../app/routes/$classroomSlug/route.tsx', import.meta.url),
      'utf8'
    );
    expect(layout).toMatch(
      /const \{ parentOriginRef, handedOrigin \} = useBridgeParentOrigin\(embedParentOrigin, isEmbedded\);/
    );
    expect(layout).toMatch(/coverHost: coverHost \? \{ parentOrigin: handedOrigin \} : null,/);
    expect(layout).toMatch(/embedParentOrigin: handedOrigin,/);
  });
});

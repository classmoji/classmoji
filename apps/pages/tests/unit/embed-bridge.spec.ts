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

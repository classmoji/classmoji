/**
 * The class-to-class import's link rewrite: a course's links to its own pages
 * and decks repointed at the target's copies, and nothing else touched.
 *
 * Fixtures mirror the stored shapes (content.json blocks, deck.json slides
 * with HTML strings and raw `attrs`, the generated index.html); every name,
 * slug and id is synthetic.
 */
import { describe, expect, it } from 'vitest';

import {
  importLinkFileKind,
  ownHostsOf,
  remapInternalUrl,
  rewriteImportedLinks,
  termIdsInPageContent,
  type ImportLinkContext,
} from '../contentImportLinks.ts';
import { hasTermStyles, termIdsInBlocks } from '@classmoji/utils';
import { generateDeckHtml } from '../../slides/deckHtml.ts';
import type { DeckJson } from '../../slides/deckTypes.ts';

const PAGE_A = '11111111-1111-4111-8111-111111111111';
const PAGE_B = '22222222-2222-4222-8222-222222222222';
const PAGE_UNCOPIED = '33333333-3333-4333-8333-333333333333';
const DECK_X = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const NEW_A = 'aaaaaaaa-0000-5000-8000-00000000000a';
const NEW_B = 'bbbbbbbb-0000-5000-8000-00000000000b';
const NEW_X = 'cccccccc-0000-5000-8000-00000000000c';

const ctx: ImportLinkContext = {
  sourceSlug: 'source-class',
  targetSlug: 'target-class',
  pages: new Map([
    [PAGE_A, NEW_A],
    [PAGE_B, NEW_B],
  ]),
  slides: new Map([[DECK_X, NEW_X]]),
  ownHosts: ownHostsOf([
    'https://app.classmoji.io',
    'https://pages.classmoji.io/',
    'https://slides.classmoji.io',
    undefined,
    'not a url',
  ]),
};

describe('ownHostsOf', () => {
  it('keeps hosts (with a named port), lower case, and skips unset or bad values', () => {
    expect([
      ...ownHostsOf(['https://App.Classmoji.io/x', 'http://localhost:7100', '', null, '::']),
    ]).toEqual(['app.classmoji.io', 'localhost:7100']);
  });
});

describe('remapInternalUrl: only relative URLs and our own hosts', () => {
  const OUT = 'https://other.example';
  it.each([
    `${OUT}/source-class/pages/${PAGE_A}`,
    `${OUT}/source-class/${PAGE_A}`,
    `${OUT}/student/source-class/pages/${PAGE_A}`,
    `${OUT}/${DECK_X}`,
    `${OUT}/${DECK_X}/present`,
    `${OUT}/x.png?slideId=${DECK_X}`,
    `${OUT}/games/x.html?v=1&amp;slideId=${DECK_X}`,
    `//other.example/source-class/pages/${PAGE_A}`,
    `//other.example/${DECK_X}`,
    // A look-alike: user-info before our host is still another host.
    `https://app.classmoji.io@other.example/source-class/pages/${PAGE_A}`,
    `https://app.classmoji.io.other.example/source-class/pages/${PAGE_A}`,
    // A port the origin does not name is another origin.
    `https://app.classmoji.io:8443/source-class/pages/${PAGE_A}`,
  ])('leaves %s byte for byte', href => {
    expect(remapInternalUrl(href, ctx)).toBeNull();
  });

  it('rewrites our own hosts (any case, protocol-relative too) and relative URLs', () => {
    expect(remapInternalUrl(`https://APP.classmoji.io/source-class/pages/${PAGE_A}`, ctx)).toBe(
      `https://APP.classmoji.io/target-class/pages/${NEW_A}`
    );
    expect(remapInternalUrl(`//slides.classmoji.io/${DECK_X}`, ctx)).toBe(
      `//slides.classmoji.io/${NEW_X}`
    );
    expect(remapInternalUrl(`/source-class/pages/${PAGE_A}`, ctx)).toBe(
      `/target-class/pages/${NEW_A}`
    );
  });

  it('with no own hosts, rewrites relative URLs only', () => {
    const none = { ...ctx, ownHosts: new Set<string>() };
    expect(
      remapInternalUrl(`https://app.classmoji.io/source-class/pages/${PAGE_A}`, none)
    ).toBeNull();
    expect(remapInternalUrl(`/source-class/pages/${PAGE_A}`, none)).toBe(
      `/target-class/pages/${NEW_A}`
    );
  });
});

describe('remapInternalUrl: a spelling a browser reads as another host', () => {
  const OUT = 'other.example';
  // Each of these resolves to other.example in a browser (leading whitespace
  // dropped, tabs and newlines removed, `\` read as `/`, entities decoded in
  // HTML), while a plain split sees a relative URL.
  const spellings = [
    `\nhttps://${OUT}/?slideId=${DECK_X}`,
    ` https://${OUT}/?slideId=${DECK_X}`,
    `ht\ttps://${OUT}/?slideId=${DECK_X}`,
    `\\\\${OUT}/?slideId=${DECK_X}`,
    `\\/${OUT}?slideId=${DECK_X}`,
    `/\\/${OUT}/?slideId=${DECK_X}`,
    `/\t/${OUT}/?slideId=${DECK_X}`,
    `https&colon;&sol;&sol;${OUT}/?slideId=${DECK_X}`,
    `&bsol;&bsol;${OUT}/?slideId=${DECK_X}`,
    `/&bsol;${OUT}/?slideId=${DECK_X}`,
    `&NewLine;https://${OUT}/?slideId=${DECK_X}`,
    `\u0000/${DECK_X}`,
    `/${DECK_X}\\present`,
  ];

  it.each(spellings)('leaves %j as it was', href => {
    expect(remapInternalUrl(href, ctx)).toBeNull();
  });

  it('leaves them alone in slide html, deck attrs and a page embed', () => {
    const html = spellings
      .filter(href => !href.includes('\u0000'))
      .map(href => `<iframe data-src="${href}"></iframe>`)
      .join('');
    const deck = JSON.stringify({
      slides: [
        {
          id: 's1',
          html,
          attrs: { 'data-background-iframe': ` https://${OUT}/?slideId=${DECK_X}` },
        },
      ],
    });
    expect(rewriteImportedLinks('slides/one/deck.json', deck, ctx)).toBeNull();
    expect(rewriteImportedLinks('slides/one/index.html', html, ctx)).toBeNull();
    const page = JSON.stringify({
      blocks: [
        {
          id: 'b1',
          type: 'embed',
          props: { url: `\\\\${OUT}/?slideId=${DECK_X}` },
          children: [],
        },
      ],
    });
    expect(rewriteImportedLinks('pages/one/content.json', page, ctx)).toBeNull();
  });

  it('still rewrites the query of a rooted or query-only relative URL', () => {
    expect(remapInternalUrl(`/content/org/repo/game.html?v=8&amp;slideId=${DECK_X}`, ctx)).toBe(
      `/content/org/repo/game.html?v=8&amp;slideId=${NEW_X}`
    );
    expect(remapInternalUrl(`?slideId=${DECK_X}`, ctx)).toBe(`?slideId=${NEW_X}`);
    expect(remapInternalUrl(`https://slides.classmoji.io/x?slideId=${DECK_X}`, ctx)).toBe(
      `https://slides.classmoji.io/x?slideId=${NEW_X}`
    );
  });
});

describe('remapInternalUrl: an empty slug', () => {
  it.each([
    ['empty target slug', { ...ctx, targetSlug: '' }],
    ['empty source slug', { ...ctx, sourceSlug: '' }],
  ])('%s: no slugged shape is rewritten, deck shapes still are', (_label, c) => {
    expect(remapInternalUrl(`/source-class/pages/${PAGE_A}`, c)).toBeNull();
    expect(remapInternalUrl(`/source-class/${PAGE_A}`, c)).toBeNull();
    expect(remapInternalUrl(`/student/source-class/pages/${PAGE_A}`, c)).toBeNull();
    // With an empty source slug, `//pages/<id>` would be a host, not a page.
    expect(remapInternalUrl(`//pages/${PAGE_A}`, c)).toBeNull();
    expect(remapInternalUrl(`/${DECK_X}/present`, c)).toBe(`/${NEW_X}/present`);
    expect(remapInternalUrl(`/games/x.html?slideId=${DECK_X}`, c)).toBe(
      `/games/x.html?slideId=${NEW_X}`
    );
  });
});

describe('remapInternalUrl', () => {
  const cases: [string, string, string | null][] = [
    // Pages, every covered shape.
    ['webapp page path', `/source-class/pages/${PAGE_A}`, `/target-class/pages/${NEW_A}`],
    ['pages app form', `/source-class/${PAGE_A}`, `/target-class/${NEW_A}`],
    [
      'student prefix',
      `/student/source-class/pages/${PAGE_A}`,
      `/student/target-class/pages/${NEW_A}`,
    ],
    [
      'assistant prefix',
      `/assistant/source-class/pages/${PAGE_B}`,
      `/assistant/target-class/pages/${NEW_B}`,
    ],
    [
      'teacher prefix',
      `/teacher/source-class/pages/${PAGE_A}`,
      `/teacher/target-class/pages/${NEW_A}`,
    ],
    ['admin prefix', `/admin/source-class/pages/${PAGE_A}`, `/admin/target-class/pages/${NEW_A}`],
    [
      'absolute, host kept',
      `https://app.classmoji.io/source-class/pages/${PAGE_A}`,
      `https://app.classmoji.io/target-class/pages/${NEW_A}`,
    ],
    [
      'absolute pages host, pages form',
      `https://pages.classmoji.io/source-class/${PAGE_B}`,
      `https://pages.classmoji.io/target-class/${NEW_B}`,
    ],
    [
      'uppercase uuid',
      `/source-class/pages/${PAGE_A.toUpperCase()}`,
      `/target-class/pages/${NEW_A}`,
    ],
    ['trailing slash kept', `/source-class/pages/${PAGE_A}/`, `/target-class/pages/${NEW_A}/`],
    [
      'query kept',
      `/source-class/pages/${PAGE_A}?from=modules`,
      `/target-class/pages/${NEW_A}?from=modules`,
    ],
    ['hash kept', `/source-class/pages/${PAGE_A}#setup`, `/target-class/pages/${NEW_A}#setup`],
    [
      'query and hash kept',
      `https://app.classmoji.io/student/source-class/pages/${PAGE_A}?from=x#part-2`,
      `https://app.classmoji.io/student/target-class/pages/${NEW_A}?from=x#part-2`,
    ],
    // Decks.
    ['deck root', `/${DECK_X}`, `/${NEW_X}`],
    [
      'deck present',
      `https://slides.classmoji.io/${DECK_X}/present`,
      `https://slides.classmoji.io/${NEW_X}/present`,
    ],
    ['deck speaker', `/${DECK_X}/speaker`, `/${NEW_X}/speaker`],
    ['deck follow', `/${DECK_X}/follow?x=1`, `/${NEW_X}/follow?x=1`],
    ['deck download', `/${DECK_X}/download`, `/${NEW_X}/download`],
    ['deck uppercase + slash', `/${DECK_X.toUpperCase()}/present/`, `/${NEW_X}/present/`],
    [
      'slideId query on a content path',
      `/content/source-org/source-content/slides/deck-one/games/example/index.html?v=8&slideId=${DECK_X}`,
      `/content/source-org/source-content/slides/deck-one/games/example/index.html?v=8&slideId=${NEW_X}`,
    ],
    [
      'slideId query with &amp; (an attribute value)',
      `/content/source-org/source-content/slides/deck-one/games/example/index.html?v=8&amp;slideId=${DECK_X}&amp;f=x`,
      `/content/source-org/source-content/slides/deck-one/games/example/index.html?v=8&amp;slideId=${NEW_X}&amp;f=x`,
    ],
    [
      'slideId first param',
      `/games/x.html?slideId=${DECK_X}#a`,
      `/games/x.html?slideId=${NEW_X}#a`,
    ],

    // Classroom screens: no id, only the slug (#1158).
    [
      'student calendar on the app host',
      'https://app.classmoji.io/student/source-class/calendar',
      'https://app.classmoji.io/student/target-class/calendar',
    ],
    ['teacher dashboard', '/teacher/source-class/dashboard', '/teacher/target-class/dashboard'],
    ['assistant modules', '/assistant/source-class/modules', '/assistant/target-class/modules'],
    ['admin settings', '/admin/source-class/settings', '/admin/target-class/settings'],
    ['classroom home', '/student/source-class', '/student/target-class'],
    [
      'screen with query, hash and trailing slash',
      '/student/source-class/calendar/?view=week#today',
      '/student/target-class/calendar/?view=week#today',
    ],

    // Left alone.
    ['another class', `/other-class/pages/${PAGE_A}`, null],
    ['another class, pages form', `/other-class/${PAGE_A}`, null],
    ['another class, role prefix', `/student/other-class/pages/${PAGE_A}`, null],
    ['id not copied', `/source-class/pages/${PAGE_UNCOPIED}`, null],
    ['deck id not copied', `/${PAGE_UNCOPIED}/present`, null],
    ['page id in a deck shape', `/${PAGE_A}`, null],
    ['deck id in a page shape', `/source-class/pages/${DECK_X}`, null],
    ['unknown role prefix', `/guest/source-class/pages/${PAGE_A}`, null],
    ['unknown deck action', `/${DECK_X}/edit`, null],
    ['class site by slug', 'https://source-site.classmoji.io/example-page', null],
    ['class site form', 'https://course.example/forms/example-form', null],
    ['screen that takes an id', '/student/source-class/quizzes/some-quiz', null],
    ['unknown screen', '/student/source-class/not-a-screen', null],
    ['screen of another class', '/student/other-class/calendar', null],
    ['screen without a role', '/source-class/calendar', null],
    ['screen on an outside host', 'https://other.example/student/source-class/calendar', null],
    ['product root', 'https://classmoji.io/', null],
    ['relative without a leading slash', `source-class/pages/${PAGE_A}`, null],
    ['double slash in path', `/source-class//pages/${PAGE_A}`, null],
    ['other scheme', `mailto:x@example.com?subject=/source-class/pages/${PAGE_A}`, null],
    ['media ref', 'media://eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', null],
    ['slideId not copied', `/games/x.html?slideId=${PAGE_UNCOPIED}`, null],
    ['slideId prefix of a longer value', `/games/x.html?slideId=${DECK_X}0`, null],
    ['otherSlideId param', `/games/x.html?otherslideId=${DECK_X}`, null],
    ['empty', '', null],
  ];

  it.each(cases)('%s', (_label, href, expected) => {
    expect(remapInternalUrl(href, ctx)).toBe(expected);
  });

  it('is idempotent: a rewritten URL is not rewritten again', () => {
    const once = remapInternalUrl(`/source-class/pages/${PAGE_A}`, ctx)!;
    expect(remapInternalUrl(once, ctx)).toBeNull();
  });

  it('leaves a classroom screen alone when either slug is empty', () => {
    const noSlug = { ...ctx, sourceSlug: '' };
    expect(remapInternalUrl('/student/source-class/calendar', noSlug)).toBeNull();
    expect(remapInternalUrl('/student//calendar', noSlug)).toBeNull();
  });
});

describe('importLinkFileKind', () => {
  it.each([
    ['pages/example-page/content.json', 'page-content'],
    ['slides/deck-one/deck.json', 'deck-json'],
    ['slides/deck-one/index.html', 'deck-html'],
    ['slides/deck-one/games/example/index.html', null],
    ['pages/example-page/assets/data.json', null],
    ['pages/content.json', null],
    ['games/example/index.html', null],
  ])('%s → %s', (path, kind) => {
    expect(importLinkFileKind(path)).toBe(kind);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// content.json
// ─────────────────────────────────────────────────────────────────────────────

const text = (t: string, styles = {}) => ({ type: 'text', text: t, styles });

function pageDocument() {
  return {
    blocks: [
      {
        id: 'f0000000-0000-4000-8000-000000000002',
        type: 'paragraph',
        props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' },
        content: [
          text('See '),
          {
            type: 'link',
            href: `/source-class/pages/${PAGE_B}`,
            content: [text('the lab', { bold: true })],
          },
          text(' and '),
          { type: 'link', href: `/other-class/pages/${PAGE_A}`, content: [text('elsewhere')] },
        ],
        children: [],
      },
      {
        id: 'b0123456789',
        type: 'pageLink',
        props: { pageId: PAGE_A, pageTitle: 'Example page' },
        children: [],
      },
      {
        id: 'f0000000-0000-4000-8000-000000000001',
        type: 'navGrid',
        props: {
          entries: JSON.stringify([
            { kind: 'page', pageId: PAGE_A, title: 'Example page', emoji: '🚀' },
            { kind: 'page', pageId: PAGE_UNCOPIED, title: 'Another page', emoji: '📋' },
            { kind: 'schedule' },
          ]),
          columns: 2,
        },
        children: [],
      },
      {
        id: 'code',
        type: 'codeBlock',
        props: { language: 'text' },
        content: [text(`see /source-class/pages/${PAGE_A}`)],
        children: [],
      },
    ],
    coverImage: { url: 'pages/example-page/assets/cover.png', position: 50 },
  };
}

describe('rewriteImportedLinks: content.json', () => {
  it('rewrites links, page links and nav grid entries; keeps the wrapper and formatting', () => {
    const original = JSON.stringify(pageDocument(), null, 2);
    const out = rewriteImportedLinks('pages/example-page/content.json', original, ctx)!;
    expect(out).not.toBeNull();
    const doc = JSON.parse(out);
    expect(doc.coverImage).toEqual({ url: 'pages/example-page/assets/cover.png', position: 50 });
    expect(doc.blocks[0].content[1].href).toBe(`/target-class/pages/${NEW_B}`);
    expect(doc.blocks[0].content[1].content).toEqual([text('the lab', { bold: true })]);
    expect(doc.blocks[0].content[3].href).toBe(`/other-class/pages/${PAGE_A}`);
    expect(doc.blocks[1].props).toEqual({ pageId: NEW_A, pageTitle: 'Example page' });
    expect(JSON.parse(doc.blocks[2].props.entries)).toEqual([
      { kind: 'page', pageId: NEW_A, title: 'Example page', emoji: '🚀' },
      { kind: 'page', pageId: PAGE_UNCOPIED, title: 'Another page', emoji: '📋' },
      { kind: 'schedule' },
    ]);
    // Code is never rewritten.
    expect(doc.blocks[3].content[0].text).toBe(`see /source-class/pages/${PAGE_A}`);
    // The same formatting the file was stored in (two-space indent, no trailing newline).
    expect(out).toBe(JSON.stringify(doc, null, 2));
    expect(out.endsWith('\n')).toBe(false);
  });

  it('keeps a trailing newline and the legacy bare array', () => {
    const original = JSON.stringify(pageDocument().blocks, null, 2) + '\n';
    const out = rewriteImportedLinks('pages/example-page/content.json', original, ctx)!;
    expect(out.endsWith('}\n]\n')).toBe(true);
    expect(Array.isArray(JSON.parse(out))).toBe(true);
    expect(out).toContain(NEW_A);
  });

  it('returns null when no copied id is mentioned, or nothing maps', () => {
    const noIds = JSON.stringify(
      { blocks: [{ id: 'p', type: 'paragraph', content: [] }] },
      null,
      2
    );
    expect(rewriteImportedLinks('pages/example-page/content.json', noIds, ctx)).toBeNull();
    // A copied id that appears only in code: mentioned, but nothing to rewrite.
    const onlyCode = JSON.stringify({ blocks: [pageDocument().blocks[3]] }, null, 2);
    expect(rewriteImportedLinks('pages/example-page/content.json', onlyCode, ctx)).toBeNull();
    // Not JSON.
    expect(rewriteImportedLinks('pages/example-page/content.json', `{ ${PAGE_A}`, ctx)).toBeNull();
    // Not a page document path.
    expect(
      rewriteImportedLinks('pages/example-page/assets/x.json', JSON.stringify(pageDocument()), ctx)
    ).toBeNull();
  });

  it('rewrites a page whose only internal link is a classroom screen (#1158)', () => {
    const original = JSON.stringify(
      {
        blocks: [
          {
            id: 'b1',
            type: 'bulletListItem',
            content: [
              {
                type: 'link',
                href: 'https://app.classmoji.io/student/source-class/calendar',
                content: [text('Calendar')],
              },
            ],
          },
        ],
      },
      null,
      2
    );
    const out = rewriteImportedLinks('pages/example-page/content.json', original, ctx)!;
    expect(JSON.parse(out).blocks[0].content[0].href).toBe(
      'https://app.classmoji.io/student/target-class/calendar'
    );
    expect(rewriteImportedLinks('pages/example-page/content.json', out, ctx)).toBeNull();
  });

  it('is idempotent', () => {
    const once = rewriteImportedLinks(
      'pages/example-page/content.json',
      JSON.stringify(pageDocument(), null, 2),
      ctx
    )!;
    expect(rewriteImportedLinks('pages/example-page/content.json', once, ctx)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Decks
// ─────────────────────────────────────────────────────────────────────────────

const IFRAME_SRC = `/content/source-org/source-content/slides/deck-one/games/example/index.html?v=8&amp;slideId=${DECK_X}`;

function deck(): DeckJson {
  return {
    version: 1,
    theme: 'white',
    codeTheme: 'github',
    slides: [
      {
        id: 'sld00001',
        html:
          `<div class="sl-block" data-block-type="iframe"><div class="sl-block-content">` +
          `<iframe data-src="${IFRAME_SRC}" sandbox="allow-scripts allow-same-origin"></iframe></div></div>\n` +
          `<div class="sl-block" data-block-type="text"><div class="sl-block-content">` +
          `<p><a href="/source-class/pages/${PAGE_A}" target="_blank">the lab</a> and ` +
          `<a href="https://slides.classmoji.io/${DECK_X}/present">the deck</a></p></div></div>`,
        notes: `<p>Also <a href='/source-class/pages/${PAGE_B}'>this</a>; plain /source-class/pages/${PAGE_B}</p>`,
        attrs: {
          'data-id': '00000000000000000000000000000002',
          'data-background-iframe': `/content/source-org/source-content/games/x/index.html?a=1&slideId=${DECK_X}`,
          'data-background-image':
            '/content/source-org/source-content/slides/deck-one/images/0123456789abcdef0123456789abcdef.gif',
          'data-link': `/source-class/pages/${PAGE_A}`,
          'data-note': `Week 1 /source-class/pages/${PAGE_A}`,
        },
      },
      {
        id: 'stack001',
        children: [
          {
            id: 'sld00002',
            html:
              '<pre><code>&lt;a href="/"&gt;home&lt;/a&gt;\n' +
              `&lt;a href="/source-class/pages/${PAGE_A}"&gt;&lt;/a&gt;\n` +
              '&lt;script src="/assets/index-abc.js"&gt;&lt;/script&gt;</code></pre>' +
              `<img src="/content/source-org/source-content/slides/deck-one/images/a.png" alt="${DECK_X}">`,
          },
          {
            id: 'sld00003',
            html: `<p><a href="/other-class/pages/${PAGE_A}">other class</a> <a href=/${DECK_X}/follow>follow</a></p>`,
          },
        ],
      },
    ],
  };
}

describe('rewriteImportedLinks: decks', () => {
  it('rewrites deck.json html, notes and attrs; leaves code samples, prose and other values', () => {
    const original = JSON.stringify(deck(), null, 2) + '\n';
    const out = rewriteImportedLinks('slides/deck-one/deck.json', original, ctx)!;
    expect(out).not.toBeNull();
    expect(out.endsWith('\n')).toBe(true);
    const next = JSON.parse(out) as DeckJson;
    const [first, stack] = next.slides;

    expect(first.html).toContain(`data-src="${IFRAME_SRC.replace(DECK_X, NEW_X)}"`);
    expect(first.html).toContain(`href="/target-class/pages/${NEW_A}"`);
    expect(first.html).toContain(`href="https://slides.classmoji.io/${NEW_X}/present"`);
    expect(first.notes).toBe(
      `<p>Also <a href='/target-class/pages/${NEW_B}'>this</a>; plain /source-class/pages/${PAGE_B}</p>`
    );
    expect(first.attrs).toEqual({
      'data-id': '00000000000000000000000000000002',
      'data-background-iframe': `/content/source-org/source-content/games/x/index.html?a=1&slideId=${NEW_X}`,
      'data-background-image':
        '/content/source-org/source-content/slides/deck-one/images/0123456789abcdef0123456789abcdef.gif',
      // Every attr value is read; only an exact shape changes.
      'data-link': `/target-class/pages/${NEW_A}`,
      'data-note': `Week 1 /source-class/pages/${PAGE_A}`,
    });
    // Escaped code samples are text, not tags: untouched, even with a copied id.
    expect(stack.children![0]).toEqual(deck().slides[1].children![0]);
    expect(stack.children![1].html).toBe(
      `<p><a href="/other-class/pages/${PAGE_A}">other class</a> <a href=/${NEW_X}/follow>follow</a></p>`
    );
  });

  it('rewrites a slide whose only internal link is a classroom screen (#1158)', () => {
    const original = JSON.stringify({
      ...deck(),
      slides: [
        {
          id: 'fcae395b',
          html: '<p><a href="https://app.classmoji.io/student/source-class/calendar">Calendar</a></p>',
        },
      ],
    });
    const out = rewriteImportedLinks('slides/deck-one/deck.json', original, ctx)!;
    expect((JSON.parse(out) as DeckJson).slides[0].html).toBe(
      '<p><a href="https://app.classmoji.io/student/target-class/calendar">Calendar</a></p>'
    );
  });

  it('leaves index.html escaped code samples alone', () => {
    const html =
      '<section><pre><code>&lt;a href="/"&gt;home&lt;/a&gt; ' +
      `&lt;a href="/source-class/pages/${PAGE_A}"&gt;x&lt;/a&gt;</code></pre></section>`;
    expect(rewriteImportedLinks('slides/deck-one/index.html', html, ctx)).toBeNull();
  });

  it('skips script and style text', () => {
    const html =
      `<script>var u = "<a href='/source-class/pages/${PAGE_A}'>";</script>` +
      `<STYLE>a[href="/source-class/pages/${PAGE_A}"]{}</STYLE>` +
      `<a href="/source-class/pages/${PAGE_A}">ok</a>`;
    expect(rewriteImportedLinks('slides/deck-one/index.html', html, ctx)).toBe(
      `<script>var u = "<a href='/source-class/pages/${PAGE_A}'>";</script>` +
        `<STYLE>a[href="/source-class/pages/${PAGE_A}"]{}</STYLE>` +
        `<a href="/target-class/pages/${NEW_A}">ok</a>`
    );
  });

  it('deck.json and index.html end up agreeing', () => {
    const source = deck();
    const indexHtml = generateDeckHtml(source, { title: 'Example deck' });
    expect(indexHtml).toContain('&amp;slideId=');

    const deckOut = rewriteImportedLinks(
      'slides/deck-one/deck.json',
      JSON.stringify(source, null, 2) + '\n',
      ctx
    )!;
    const htmlOut = rewriteImportedLinks('slides/deck-one/index.html', indexHtml, ctx)!;
    expect(deckOut).not.toBeNull();
    expect(htmlOut).not.toBeNull();
    // Regenerating index.html from the rewritten deck.json gives the rewritten index.html.
    expect(generateDeckHtml(JSON.parse(deckOut) as DeckJson, { title: 'Example deck' })).toBe(
      htmlOut
    );
    expect(htmlOut).not.toContain(`slideId=${DECK_X}`);
    expect(htmlOut).toContain(
      `data-background-iframe="/content/source-org/source-content/games/x/index.html?a=1&amp;slideId=${NEW_X}"`
    );
    expect(htmlOut).toContain(`data-link="/target-class/pages/${NEW_A}"`);
    expect(htmlOut).toContain(`data-note="Week 1 /source-class/pages/${PAGE_A}"`);
  });

  it('a section attribute with &amp; in index.html and & in deck.json names the same target', () => {
    const raw = `/games/x/index.html?a=1&slideId=${DECK_X}&b=2`;
    const json: DeckJson = {
      version: 1,
      theme: 'white',
      codeTheme: 'github',
      slides: [{ id: 's1', html: '<p>x</p>', attrs: { 'data-background-iframe': raw } }],
    };
    const html = `<section data-cm-id="s1" data-background-iframe="${raw.replaceAll('&', '&amp;')}"><p>x</p></section>`;

    const deckOut = JSON.parse(
      rewriteImportedLinks('slides/deck-one/deck.json', JSON.stringify(json), ctx)!
    ) as DeckJson;
    const htmlOut = rewriteImportedLinks('slides/deck-one/index.html', html, ctx)!;

    expect(deckOut.slides[0].attrs!['data-background-iframe']).toBe(
      `/games/x/index.html?a=1&slideId=${NEW_X}&b=2`
    );
    expect(htmlOut).toBe(
      `<section data-cm-id="s1" data-background-iframe="/games/x/index.html?a=1&amp;slideId=${NEW_X}&amp;b=2"><p>x</p></section>`
    );
  });

  it('returns null for a deck that names no copied id, and is idempotent', () => {
    const plain: DeckJson = {
      version: 1,
      theme: 'white',
      codeTheme: 'github',
      slides: [{ id: 's', html: '<p>hi</p>' }],
    };
    expect(
      rewriteImportedLinks('slides/deck-one/deck.json', JSON.stringify(plain), ctx)
    ).toBeNull();
    const once = rewriteImportedLinks(
      'slides/deck-one/deck.json',
      JSON.stringify(deck(), null, 2),
      ctx
    )!;
    expect(rewriteImportedLinks('slides/deck-one/deck.json', once, ctx)).toBeNull();
  });

  it('leaves a game under a deck folder alone', () => {
    const html = `<a href="/source-class/pages/${PAGE_A}">x</a>`;
    expect(rewriteImportedLinks('slides/deck-one/games/example/index.html', html, ctx)).toBeNull();
  });
});

describe('rewriteImportedLinks: term marks', () => {
  const TERM_A = '0a0a0a0a-1111-4111-8111-111111111111';
  const TERM_B = '0b0b0b0b-2222-4222-8222-222222222222';
  const TERM_GONE = '0c0c0c0c-3333-4333-8333-333333333333';
  const COPY_A = 'a0a0a0a0-0000-5000-8000-00000000000a';
  const run = (text: string, id: string) => ({ type: 'text', text, styles: { term: id } });
  const page = () => ({
    blocks: [
      {
        id: 'b1',
        type: 'paragraph',
        props: {},
        content: [
          run('closure', TERM_A.toUpperCase()),
          { type: 'text', text: ' and ', styles: {} },
          run('scope', TERM_GONE),
        ],
        children: [],
      },
      {
        id: 'b2',
        type: 'table',
        props: {},
        content: { type: 'tableContent', rows: [{ cells: [[run('hoisting', TERM_B)]] }] },
        children: [],
      },
    ],
  });
  const PATH = 'pages/example-page/content.json';
  const blocksOf = (text: string) => (JSON.parse(text) as { blocks: unknown }).blocks;

  it('repoints marks of copied terms and drops the rest, keeping the text', () => {
    const terms = new Map([
      [TERM_A, COPY_A],
      [TERM_B, TERM_B],
    ]);
    // No page or deck id of the import's in the page: the term gate alone reads it.
    const out = rewriteImportedLinks(PATH, JSON.stringify(page()), {
      ...ctx,
      pages: new Map(),
      slides: new Map(),
      terms,
    })!;
    expect(out).not.toBeNull();
    expect(termIdsInBlocks(blocksOf(out))).toEqual([COPY_A, TERM_B]);
    expect(out).not.toContain(TERM_GONE);
    expect(out).toContain('"scope"');
    expect(termIdsInPageContent(out)).toEqual([COPY_A, TERM_B]);
  });

  it('rewrites a screen link and the term marks of a page naming no copied id', () => {
    const doc = page();
    (doc.blocks[0].content as unknown[]).push({
      type: 'link',
      href: '/student/source-class/calendar',
      content: [run('calendar', TERM_A)],
    } as never);
    const out = rewriteImportedLinks(PATH, JSON.stringify(doc), {
      ...ctx,
      pages: new Map(),
      slides: new Map(),
      terms: new Map([[TERM_A, COPY_A]]),
    })!;
    expect(out).toContain('/student/target-class/calendar');
    expect(termIdsInBlocks(blocksOf(out))).toEqual([COPY_A]);
  });

  it('drops every mark with an empty map (the lexicon not copied)', () => {
    const out = rewriteImportedLinks(PATH, JSON.stringify(page()), { ...ctx, terms: new Map() })!;
    expect(hasTermStyles(blocksOf(out))).toBe(false);
    expect(out).toContain('"closure"');
    expect(termIdsInPageContent(out)).toEqual([]);
  });

  it('leaves marks as they were without a term map (a job from before the lexicon phase)', () => {
    const original = JSON.stringify(page());
    expect(rewriteImportedLinks(PATH, original, ctx)).toBeNull();
  });

  it('rewrites links and marks in one pass', () => {
    const doc = page();
    (doc.blocks[0].content as unknown[]).push({
      type: 'link',
      href: `/source-class/pages/${PAGE_A}`,
      content: [run('see', TERM_A)],
    } as never);
    const out = rewriteImportedLinks(PATH, JSON.stringify(doc), {
      ...ctx,
      terms: new Map([[TERM_A, COPY_A]]),
    })!;
    expect(out).toContain(`/target-class/pages/${NEW_A}`);
    expect(termIdsInBlocks(blocksOf(out))).toEqual([COPY_A]);
  });

  it('reads no ids, and never throws, for a page too deeply nested to walk', () => {
    const depth = 20_000;
    const open = '{"type":"paragraph","props":{},"content":[],"children":[';
    const deep =
      `{"blocks":[${open.repeat(depth)}${JSON.stringify(page().blocks[0])}` +
      `${']}'.repeat(depth)}]}`;
    expect(termIdsInPageContent(deep)).toEqual([]);
    // Not a page document either way.
    expect(termIdsInPageContent('{"term": 1')).toEqual([]);
  });

  it('never reads a deck for term marks', () => {
    const deck = JSON.stringify({ slides: [{ html: '<p>"term": 1</p>' }] });
    expect(
      rewriteImportedLinks('slides/one/deck.json', deck, {
        ...ctx,
        pages: new Map(),
        slides: new Map(),
        terms: new Map(),
      })
    ).toBeNull();
  });
});

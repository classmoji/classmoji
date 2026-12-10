/**
 * The term-rollover copy, once the tree can reference media objects.
 *
 * The push carries the tree, and a `media://{id}` in it names an object the
 * SOURCE classroom owns — the target will not find it. So before the push, the
 * helper hands every text file that could hold a media reference to the run's
 * media copy, which copies the objects into the target; then the rewrite pass
 * repoints the references through the same copy. What is pinned here is that
 * ordering and that wiring — the copy itself is the services' to test.
 *
 * Real filesystem (the helper's own working directory, removed in its
 * `finally`); `simple-git`, `@trigger.dev/sdk` and `@classmoji/services` are
 * mocked. The file contents are captured at `git add` time, which is what the
 * push would carry.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  pushedTree: new Map<string, string>(),
  seed: new Map<string, string>(),
  failPush: false,
  /** Set once the clone has laid the tree down: writes after it are the helper's. */
  cloned: false,
}));

function readTree(dir: string, root = dir, out = new Map<string, string>()) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) readTree(full, root, out);
    else
      out.set(path.relative(root, full).split(path.sep).join('/'), fs.readFileSync(full, 'utf8'));
  }
  return out;
}

vi.mock('simple-git', () => ({
  simpleGit: (dir?: string) => ({
    clone: async (_url: string, localPath: string) => {
      for (const [file, text] of mocks.seed) {
        const full = path.join(localPath, file);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text, 'utf8');
      }
      mocks.cloned = true;
    },
    raw: async () => 'abc123',
    init: async () => {},
    addConfig: async () => {},
    checkoutLocalBranch: async () => {},
    add: async () => {
      mocks.order.push('add');
      mocks.pushedTree = readTree(dir as string);
    },
    commit: async () => {},
    addRemote: async () => {},
    push: async () => {
      mocks.order.push('push');
      if (mocks.failPush) throw new Error('remote hung up');
    },
  }),
}));

vi.mock('@trigger.dev/sdk', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@classmoji/services', async () => {
  // The real link rewrite: pure, and what decides which files are rewritten.
  const links = await vi.importActual<
    typeof import('../../../../services/src/classmoji/contentImportLinks.ts')
  >('../../../../services/src/classmoji/contentImportLinks.ts');
  return {
    ClassmojiService: {
      contentImport: {
        // The real rewriter runs `rewriteMedia` first; that is all this needs.
        rewriteContentUrls: (text: string, ctx: { rewriteMedia?: (t: string) => string }) =>
          ctx.rewriteMedia ? ctx.rewriteMedia(text) : text,
        isTextContentPath: (p: string) => /\.(json|html?|md|css|js|txt|svg)$/i.test(p),
        mayReferenceMedia: (t: string) => t.includes('media://') || t.includes('/media/'),
        importLinkFileKind: links.importLinkFileKind,
        rewriteImportedLinks: links.rewriteImportedLinks,
        termIdsInPageContent: links.termIdsInPageContent,
      },
    },
    redactAccessTokens: (text: string) => text,
  };
});

const { cloneContentRepo, oversizedWarning } = await import('../cloneContentRepo.ts');

const SOURCE = { orgLogin: 'uniglos', repo: 'content-25', token: 'ghs_src' };
const TARGET = { orgLogin: 'uniglos', repo: 'content-26', token: 'ghs_tgt' };
const OLD = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
const NEW = '44444444-4444-4444-8444-444444444444';
const UNCOPIED = '33333333-3333-4333-8333-333333333333';

function fakeMedia() {
  const prepared: string[][] = [];
  const copied = new Map<string, string>();
  return {
    prepared,
    discard: vi.fn(async () => {
      mocks.order.push('discard');
    }),
    keep: vi.fn(() => {
      mocks.order.push('keep');
    }),
    prepare: vi.fn(async (texts: readonly (string | null | undefined)[]) => {
      mocks.order.push('prepare');
      prepared.push(texts.filter((t): t is string => typeof t === 'string'));
      copied.set(OLD, NEW);
    }),
    rewrite: (text: string) =>
      text.replace(/media:\/\/([0-9a-f-]{36})/g, (ref, id: string) =>
        copied.has(id) ? `media://${copied.get(id)}` : ref
      ),
  };
}

const run = (
  media?: ReturnType<typeof fakeMedia>,
  warn?: (detail: string) => void,
  links?: Parameters<typeof cloneContentRepo>[0]['links']
) =>
  cloneContentRepo({
    source: SOURCE,
    target: TARGET,
    keepPages: true,
    keepSlides: true,
    commitMessage: 'Import content from content-25',
    ...(media ? { media } : {}),
    ...(warn ? { warn } : {}),
    ...(links ? { links } : {}),
  });

beforeEach(() => {
  mocks.failPush = false;
  mocks.cloned = false;
  mocks.order.length = 0;
  mocks.pushedTree = new Map();
  mocks.seed = new Map([
    ['pages/lab-1/content.json', `{"a":"media://${OLD}","b":"media://${UNCOPIED}"}`],
    ['slides/week-1/index.html', `<video src="media://${OLD}"></video>`],
    ['pages/lab-2/content.json', '{"plain":"pages/lab-2/a.png"}'],
    ['pages/lab-1/assets/clip.png', 'not text media://not-scanned'],
  ]);
});

describe('cloneContentRepo — media in the tree', () => {
  it('copies before the push, only the texts that could reference media', async () => {
    const media = fakeMedia();

    await expect(run(media)).resolves.toMatchObject({ pushed: true });

    expect(mocks.order).toEqual(['prepare', 'add', 'push', 'keep']);
    expect(media.prepare).toHaveBeenCalledTimes(1);
    // The two text files with a marker — not the plain page, not the binary.
    expect(media.prepared[0].sort()).toEqual(
      [
        `<video src="media://${OLD}"></video>`,
        `{"a":"media://${OLD}","b":"media://${UNCOPIED}"}`,
      ].sort()
    );
  });

  it('pushes the copied refs repointed and the uncopied ones as they were', async () => {
    await run(fakeMedia());

    expect(mocks.pushedTree.get('pages/lab-1/content.json')).toBe(
      `{"a":"media://${NEW}","b":"media://${UNCOPIED}"}`
    );
    expect(mocks.pushedTree.get('slides/week-1/index.html')).toBe(
      `<video src="media://${NEW}"></video>`
    );
    expect(mocks.pushedTree.get('pages/lab-2/content.json')).toBe('{"plain":"pages/lab-2/a.png"}');
  });

  it('without a media copy, pushes media refs verbatim', async () => {
    await run();

    expect(mocks.order).toEqual(['add', 'push']);
    expect(mocks.pushedTree.get('pages/lab-1/content.json')).toBe(
      `{"a":"media://${OLD}","b":"media://${UNCOPIED}"}`
    );
  });
});

describe('cloneContentRepo — a push that fails', () => {
  it('discards the media copies made for the tree, then rethrows', async () => {
    mocks.failPush = true;
    const media = fakeMedia();

    await expect(run(media)).rejects.toThrow(/pushing to uniglos\/content-26 failed/);

    expect(mocks.order).toEqual(['prepare', 'add', 'push', 'discard']);
    expect(media.discard).toHaveBeenCalledTimes(1);
    expect(media.keep).not.toHaveBeenCalled();
  });

  it('keeps the copies once the push has landed', async () => {
    const media = fakeMedia();
    await run(media);
    expect(media.discard).not.toHaveBeenCalled();
    // Marked kept right after the push, so a later step of the run that fails
    // and discards cannot remove what the pushed tree references.
    expect(mocks.order).toEqual(['prepare', 'add', 'push', 'keep']);
    expect(media.keep).toHaveBeenCalledTimes(1);
  });
});

describe('cloneContentRepo — text files too large to rewrite', () => {
  it('rewrites only their media refs, and names them in ONE import warning', async () => {
    const pad = 'x'.repeat(5 * 1024 * 1024);
    const repoLink = 'https://github.com/uniglos/content-25/blob/main/pages/a.png';
    const big = `{"v":"media://${OLD}","link":"${repoLink}","pad":"${pad}"}`;
    mocks.seed.set('pages/huge/content.json', big);
    mocks.seed.set('slides/huge/index.html', big);
    const rewriteContentUrls = vi.fn(
      (text: string, ctx: { rewriteMedia?: (t: string) => string }) =>
        ctx.rewriteMedia ? ctx.rewriteMedia(text) : text
    );
    const { ClassmojiService } = await import('@classmoji/services');
    const real = ClassmojiService.contentImport.rewriteContentUrls;
    ClassmojiService.contentImport.rewriteContentUrls = rewriteContentUrls as never;
    const media = fakeMedia();
    const warnings: string[] = [];

    try {
      await run(media, detail => warnings.push(detail));
    } finally {
      ClassmojiService.contentImport.rewriteContentUrls = real;
    }

    // Handed to the media copy in the same single call, and media-rewritten.
    expect(media.prepare).toHaveBeenCalledTimes(1);
    expect(media.prepared[0].filter(text => text.length > 5 * 1024 * 1024)).toHaveLength(2);
    const expected = `{"v":"media://${NEW}","link":"${repoLink}","pad":"${pad}"}`;
    expect(mocks.pushedTree.get('pages/huge/content.json')).toBe(expected);
    expect(mocks.pushedTree.get('slides/huge/index.html')).toBe(expected);
    // The repo-URL rewrite ran on the small files and never saw these.
    expect(rewriteContentUrls).toHaveBeenCalled();
    for (const [text] of rewriteContentUrls.mock.calls) {
      expect(text.length).toBeLessThan(5 * 1024 * 1024);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('2 text files over 5 MB');
    expect(warnings[0]).toContain('pages/huge/content.json (5 MB)');
    expect(warnings[0]).toContain('slides/huge/index.html (5 MB)');
    expect(warnings[0]).toContain("links to the source class's repository");
    expect(warnings[0]).not.toContain('media');
  });

  it('without a media copy, pushes them verbatim', async () => {
    const big = `{"v":"media://${OLD}","pad":"${'x'.repeat(5 * 1024 * 1024)}"}`;
    mocks.seed.set('pages/huge/content.json', big);

    await run();

    expect(mocks.pushedTree.get('pages/huge/content.json')).toBe(big);
  });

  it('warns about nothing when every text file was rewritable', async () => {
    const warnings: string[] = [];
    await run(fakeMedia(), detail => warnings.push(detail));
    expect(warnings).toEqual([]);
  });

  it('names five files and counts the rest', () => {
    const files = Array.from({ length: 7 }, (_, i) => ({
      file: `f${i}.json`,
      size: 6 * 1024 * 1024,
    }));
    const text = oversizedWarning(files);
    expect(text).toContain('7 text files');
    expect(text).toContain('f4.json (6 MB)');
    expect(text).not.toContain('f5.json');
    expect(text).toContain('and 2 more');
    expect(oversizedWarning([files[0]])).toMatch(
      /^Copied text file over 5 MB without updating its links/
    );
  });
});

/**
 * Links between the course's own pages and decks: repointed at the target's
 * planned rows in the SAME per-file pass as the media and repo-URL rewrites —
 * one read and one write per changed file, and no write at all for a file
 * whose links stay as they were.
 */
describe('cloneContentRepo — links to the course’s own pages and decks', () => {
  const PAGE_A = '11111111-1111-4111-8111-111111111111';
  const PAGE_B = '22222222-2222-4222-8222-222222222222';
  const PAGE_UNCOPIED = '55555555-5555-4555-8555-555555555555';
  const DECK_X = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const NEW_A = 'aaaaaaaa-0000-5000-8000-00000000000a';
  const NEW_B = 'bbbbbbbb-0000-5000-8000-00000000000b';
  const NEW_X = 'cccccccc-0000-5000-8000-00000000000c';
  const LINKS = {
    sourceSlug: 'source-class',
    targetSlug: 'target-class',
    pages: new Map([
      [PAGE_A, NEW_A],
      [PAGE_B, NEW_B],
    ]),
    slides: new Map([[DECK_X, NEW_X]]),
    ownHosts: new Set(['app.classmoji.io']),
  };

  const page = (blocks: unknown[]) => JSON.stringify({ blocks }, null, 2);
  const linkTo = (href: string) => ({
    id: 'p1',
    type: 'paragraph',
    props: {},
    content: [{ type: 'link', href, content: [{ type: 'text', text: 'Example', styles: {} }] }],
    children: [],
  });
  const iframe = (id: string) =>
    `<iframe data-src="/content/source-org/source-content/games/x/index.html?v=1&amp;slideId=${id}"></iframe>`;
  const deckJson = (id: string, pageId: string) =>
    JSON.stringify(
      {
        version: 1,
        theme: 'white',
        codeTheme: 'github',
        slides: [
          { id: 'sld00001', html: `${iframe(id)}<a href="/source-class/pages/${pageId}">x</a>` },
        ],
      },
      null,
      2
    ) + '\n';

  /** Every file the helper wrote after the clone, by repo path. */
  function trackWrites() {
    const writes: string[] = [];
    const real = fs.writeFileSync;
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (mocks.cloned && typeof file === 'string') {
        const marker = `${path.sep}content-import-`;
        const at = file.indexOf(marker);
        const relative = file.slice(file.indexOf(path.sep, at + marker.length) + 1);
        writes.push(relative.split(path.sep).join('/'));
      }
      return (real as (...a: unknown[]) => void)(file, ...rest);
    }) as typeof fs.writeFileSync);
    return { writes, restore: () => spy.mockRestore() };
  }

  beforeEach(() => {
    mocks.seed = new Map([
      [
        'pages/lab-1/content.json',
        page([
          linkTo(`/source-class/pages/${PAGE_A}`),
          { id: 'pl', type: 'pageLink', props: { pageId: PAGE_B, pageTitle: 'Example page' } },
          { id: 'v', type: 'video', props: { url: `media://${OLD}` } },
        ]),
      ],
      ['pages/lab-2/content.json', page([linkTo('https://classmoji.io/')])],
      ['pages/lab-3/content.json', page([linkTo(`/source-class/pages/${PAGE_UNCOPIED}`)])],
      ['pages/lab-4/content.json', page([linkTo(`/other-class/pages/${PAGE_A}`)])],
      ['slides/week-1/deck.json', deckJson(DECK_X, PAGE_A)],
      [
        'slides/week-1/index.html',
        `<section>${iframe(DECK_X)}<a href="/source-class/pages/${PAGE_A}">x</a></section>`,
      ],
      ['slides/week-1/games/x/index.html', `<a href="/source-class/pages/${PAGE_A}">x</a>`],
    ]);
  });

  it('rewrites each changed file once, in the same pass as media, and leaves the rest unwritten', async () => {
    const { writes, restore } = trackWrites();
    let result;
    try {
      result = await run(fakeMedia(), undefined, LINKS);
    } finally {
      restore();
    }

    expect(writes.sort()).toEqual([
      'pages/lab-1/content.json',
      'slides/week-1/deck.json',
      'slides/week-1/index.html',
    ]);
    expect(result).toMatchObject({ pushed: true, rewritten: 3 });

    const lab1 = JSON.parse(mocks.pushedTree.get('pages/lab-1/content.json')!);
    expect(lab1.blocks[0].content[0].href).toBe(`/target-class/pages/${NEW_A}`);
    expect(lab1.blocks[1].props.pageId).toBe(NEW_B);
    // The media rewrite ran in the same pass.
    expect(lab1.blocks[2].props.url).toBe(`media://${NEW}`);

    const deck = JSON.parse(mocks.pushedTree.get('slides/week-1/deck.json')!);
    expect(deck.slides[0].html).toBe(
      `${iframe(NEW_X)}<a href="/target-class/pages/${NEW_A}">x</a>`
    );
    expect(mocks.pushedTree.get('slides/week-1/deck.json')!.endsWith('}\n')).toBe(true);
    expect(mocks.pushedTree.get('slides/week-1/index.html')).toBe(
      `<section>${iframe(NEW_X)}<a href="/target-class/pages/${NEW_A}">x</a></section>`
    );

    // Untouched: no copied id, an uncopied id, another class, a game file.
    for (const file of [
      'pages/lab-2/content.json',
      'pages/lab-3/content.json',
      'pages/lab-4/content.json',
      'slides/week-1/games/x/index.html',
    ]) {
      expect(mocks.pushedTree.get(file)).toBe(mocks.seed.get(file));
    }
  });

  it('without links, pushes them as they were', async () => {
    await run(undefined, undefined, undefined);
    expect(mocks.pushedTree.get('slides/week-1/index.html')).toBe(
      mocks.seed.get('slides/week-1/index.html')
    );
    expect(mocks.pushedTree.get('pages/lab-1/content.json')).toBe(
      mocks.seed.get('pages/lab-1/content.json')
    );
  });

  it('leaves the links of a page over the size cap as they were, and says so', async () => {
    const big = page([
      linkTo(`/source-class/pages/${PAGE_A}`),
      { id: 'pad', type: 'paragraph', props: { pad: 'x'.repeat(5 * 1024 * 1024) } },
    ]);
    mocks.seed.set('pages/huge/content.json', big);
    const warnings: string[] = [];

    await run(undefined, detail => warnings.push(detail), LINKS);

    expect(mocks.pushedTree.get('pages/huge/content.json')).toBe(big);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('pages/huge/content.json');
  });

  it('a document too deeply nested to walk is left as it was, warned, and the copy goes on', async () => {
    // Nested far past any call stack, with a copied link at the bottom. Built
    // as text: JSON.stringify itself cannot walk it.
    const depth = 20_000;
    const open = '{"type":"paragraph","props":{},"content":[],"children":[';
    const deep =
      `{"blocks":[${open.repeat(depth)}${JSON.stringify(linkTo(`/source-class/pages/${PAGE_A}`))}` +
      `${']}'.repeat(depth)}]}`;
    mocks.seed.set('pages/deep/content.json', deep);
    const warnings: string[] = [];

    await expect(run(undefined, detail => warnings.push(detail), LINKS)).resolves.toMatchObject({
      pushed: true,
    });

    expect(mocks.pushedTree.get('pages/deep/content.json')).toBe(deep);
    // Every other file was still rewritten.
    expect(mocks.pushedTree.get('slides/week-1/index.html')).toContain(NEW_X);
    expect(warnings).toEqual([
      "Copied file without updating its links to this class's own pages and decks: " +
        'pages/deep/content.json',
    ]);
  });

  describe('with the copied terms', () => {
    const TERM = '66666666-6666-4666-8666-666666666666';
    const TERM_COPY = '99999999-0000-5000-8000-000000000009';
    const WITH_TERMS = { ...LINKS, terms: new Map([[TERM, TERM_COPY]]) };
    const marked = {
      id: 't1',
      type: 'paragraph',
      props: {},
      content: [{ type: 'text', text: 'closure', styles: { term: TERM } }],
      children: [],
    };

    it("repoints a page's marks and hands back the ids it marks after that", async () => {
      mocks.seed.set('pages/marked/content.json', page([marked]));

      const result = await run(undefined, undefined, WITH_TERMS);

      const pushed = JSON.parse(mocks.pushedTree.get('pages/marked/content.json')!);
      expect(pushed.blocks[0].content[0].styles.term).toBe(TERM_COPY);
      expect(result).toMatchObject({ pushed: true });
      expect(result.pushed && result.termUses?.get('pages/marked')).toEqual([TERM_COPY]);
    });

    it('a page too deeply nested to walk, with a mark, is copied as it is with no uses, and the copy goes on', async () => {
      // Nested far past any call stack, with a term mark at the bottom.
      const depth = 20_000;
      const open = '{"type":"paragraph","props":{},"content":[],"children":[';
      const deep =
        `{"blocks":[${open.repeat(depth)}${JSON.stringify(marked)}` + `${']}'.repeat(depth)}]}`;
      mocks.seed.set('pages/deep/content.json', deep);
      mocks.seed.set('pages/marked/content.json', page([marked]));
      const warnings: string[] = [];

      const result = await run(undefined, detail => warnings.push(detail), WITH_TERMS);

      expect(result).toMatchObject({ pushed: true });
      expect(mocks.pushedTree.get('pages/deep/content.json')).toBe(deep);
      // Only the warning that already names it: none for its uses.
      expect(warnings).toEqual([
        "Copied file without updating its links to this class's own pages and decks: " +
          'pages/deep/content.json',
      ]);
      const termUses = result.pushed ? result.termUses : undefined;
      expect(termUses?.has('pages/deep')).toBe(false);
      // Every other page still had its marks read.
      expect(termUses?.get('pages/marked')).toEqual([TERM_COPY]);
    });
  });

  it('a document that is not JSON (a byte-order mark) is left as it is, without a warning', async () => {
    const bom = `\uFEFF${page([linkTo(`/source-class/pages/${PAGE_A}`)])}`;
    mocks.seed.set('pages/bom/content.json', bom);
    const warnings: string[] = [];

    await run(undefined, detail => warnings.push(detail), LINKS);

    expect(mocks.pushedTree.get('pages/bom/content.json')).toBe(bom);
    expect(warnings).toEqual([]);
  });
});

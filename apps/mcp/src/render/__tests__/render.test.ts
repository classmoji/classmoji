import { describe, expect, it } from 'vitest';
// @ts-expect-error -- jsdom ships no type declarations; only the constructor is used.
import { JSDOM } from 'jsdom';
import type { DeckJson } from '@classmoji/services/slides';
import {
  declaresPendingRender,
  parseViewQuery,
  viewTarget,
  viewTokenCookie,
  viewTokenFromCookies,
} from '@classmoji/services/render-contract';
import { viewSigningSecret, DEV_VIEW_SIGNING_SECRET } from '@classmoji/services/render-token';
import { allowRequest, RenderError, renderBackend, within } from '../browser.ts';
import { LruCache } from '../cache.ts';
import { deckIdSet, deckSlideOrder, overflowReport } from '../deckAgent.ts';
import { metaFromHtml, sheetHtml } from '../deckRender.ts';
import { waitForPageReady } from '../pageRender.ts';
import { changedSlideIds, deckRenderTool } from '../../tools/render.ts';
import { deckApplyTool } from '../../tools/deck.ts';
import { pageContentApplyTool } from '../../tools/pageContent.ts';
import {
  blockIdSet,
  changedBlockIds,
  chooseChunks,
  chunksOf,
  pageRenderTool,
} from '../../tools/pageRender.ts';

const deck = {
  version: 1,
  theme: 'white',
  codeTheme: 'github',
  slides: [
    { id: 'a', html: '<h1>A</h1>' },
    {
      id: 'stack',
      html: '',
      children: [
        { id: 'b1', html: '<p>b1</p>' },
        { id: 'b2', html: '<p>b2</p>' },
      ],
    },
    { id: 'c', html: '<p>c</p>' },
  ],
} as unknown as DeckJson;

describe('deck order', () => {
  it('lists leaves in deck order with outline indices, containers left out', () => {
    expect(deckSlideOrder(deck)).toEqual([
      { id: 'a', index: '1' },
      { id: 'b1', index: '2.1' },
      { id: 'b2', index: '2.2' },
      { id: 'c', index: '3' },
    ]);
    expect([...deckIdSet(deck)]).toEqual(['a', 'stack', 'b1', 'b2', 'c']);
  });
});

describe('overflowReport', () => {
  it('keeps only overflowing sides and slides, and counts the rest as fitting', () => {
    const measures = new Map([
      ['a', { id: 'a', index: '1', overflow_px: { top: 0, right: 0, bottom: 0, left: 0 } }],
      [
        'c',
        {
          id: 'c',
          index: '3',
          overflow_px: { top: 0, right: 12, bottom: 55, left: 0 },
          element: 'p "long"',
          clipped: [{ element: 'pre', hidden_px: { x: 40, y: 0 } }],
        },
      ],
    ]);
    expect(overflowReport(['a', 'c', 'missing'], measures)).toEqual({
      overflow: [
        { slide_id: 'c', index: '3', overflow_px: { right: 12, bottom: 55 }, element: 'p "long"' },
      ],
      clipped: [{ slide_id: 'c', index: '3', element: 'pre', hidden_px: { x: 40, y: 0 } }],
      fits: 1,
    });
  });
});

describe('changedSlideIds', () => {
  it('collects updated, moved and inserted slides; a new stack shows its children', () => {
    expect(
      changedSlideIds([
        { op: 'update', id: 'a' },
        { op: 'move', id: 'c' },
        { op: 'delete', id: 'gone' },
        { op: 'insert', ids: ['n1', 'st'], children: { st: ['k1', 'k2'] } },
        { op: 'reorder', count: 3 },
        { op: 'update', id: 'a' },
      ])
    ).toEqual(['a', 'c', 'n1', 'k1', 'k2']);
    expect(changedSlideIds(undefined)).toEqual([]);
  });

  it('block ops report the slide holding the block', () => {
    expect(
      changedSlideIds([
        { op: 'block_add', slide: 's1', block_id: 'b1', type: 'html' },
        { op: 'block_update', slide: 's2', block_id: 'b2' },
        { op: 'block_delete', slide: 's1', block_id: 'b1' },
      ])
    ).toEqual(['s1', 's2']);
  });
});

describe('LruCache', () => {
  it('evicts the least recently used entry', () => {
    const cache = new LruCache<number>({ maxEntries: 2 });
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(1);
    expect(cache.size).toBe(2);
  });

  it('stays under its byte cap, and never keeps an entry bigger than it', () => {
    const cache = new LruCache<string>({ maxEntries: 100, maxBytes: 1000, sizeOf: v => v.length });
    for (let i = 0; i < 10; i++) cache.set(`k${i}`, 'x'.repeat(300));
    expect(cache.bytes).toBeLessThanOrEqual(1000);
    expect(cache.size).toBe(3);
    expect(cache.get('k9')).toBeDefined();
    expect(cache.get('k0')).toBeUndefined();
    cache.set('huge', 'x'.repeat(1001));
    expect(cache.get('huge')).toBeUndefined();
    expect(cache.size).toBe(3);
  });

  it('expires entries after its TTL, so outside changes (theme files, assets) show', () => {
    let now = 0;
    const cache = new LruCache<number>({ maxEntries: 10, ttlMs: 1000, now: () => now });
    cache.set('a', 1);
    now = 999;
    expect(cache.get('a')).toBe(1);
    now = 1001;
    expect(cache.get('a')).toBeUndefined();
    expect(cache.size).toBe(0);
  });
});

describe('render browser gating', () => {
  it('never launches a local browser in production', () => {
    expect(renderBackend({ NODE_ENV: 'production' })).toBeNull();
    expect(renderBackend({ NODE_ENV: 'development' })).toBe('local');
    expect(
      renderBackend({
        NODE_ENV: 'production',
        CLOUDFLARE_ACCOUNT_ID: 'acct',
        CLOUDFLARE_BROWSER_RENDERING_TOKEN: 'tok',
      })
    ).toBe('browser-run');
  });
});

describe('allowRequest (local network guard)', () => {
  const origin = new Set(['100.94.162.93:6510']);
  const publicHost = async () => true;
  const privateHost = async () => false;

  it('lets the render origin through even on a private address', async () => {
    expect(
      await allowRequest('http://100.94.162.93:6510/x', 'document', origin, new Map(), privateHost)
    ).toBe(true);
  });

  it('refuses other private hosts, odd schemes, media and sockets', async () => {
    expect(
      await allowRequest('http://169.254.169.254/latest', 'xhr', origin, new Map(), privateHost)
    ).toBe(false);
    expect(await allowRequest('http://100.94.162.93:7110/', 'image', origin, new Map())).toBe(
      false
    );
    expect(await allowRequest('file:///etc/passwd', 'image', origin, new Map())).toBe(false);
    expect(
      await allowRequest('https://cdn.example.com/v.mp4', 'media', origin, new Map(), publicHost)
    ).toBe(false);
    expect(
      await allowRequest('wss://x.example.com/', 'websocket', origin, new Map(), publicHost)
    ).toBe(false);
  });

  it('allows public hosts and data URLs, resolving each host once', async () => {
    let lookups = 0;
    const counted = async () => {
      lookups += 1;
      return true;
    };
    const verdicts = new Map();
    expect(
      await allowRequest('https://cdn.jsdelivr.net/a.css', 'stylesheet', origin, verdicts, counted)
    ).toBe(true);
    expect(
      await allowRequest('https://cdn.jsdelivr.net/b.js', 'script', origin, verdicts, counted)
    ).toBe(true);
    expect(lookups).toBe(1);
    expect(await allowRequest('data:image/png;base64,AA==', 'image', origin, new Map())).toBe(true);
  });
});

describe('render contract', () => {
  it('only sends the cookie Secure over https', () => {
    expect(viewTokenCookie('http://100.94.162.93:6510', 't').secure).toBe(false);
    expect(viewTokenCookie('https://slides.classmoji.io', 't')).toMatchObject({
      name: 'cm_view',
      domain: 'slides.classmoji.io',
      secure: true,
      httpOnly: true,
    });
    expect(viewTokenFromCookies('a=b; cm_view=123.abc; c=d')).toBe('123.abc');
  });

  it('parses only well-formed targets', () => {
    expect(viewTarget('main', 'live:1.2')).toBe('main:live:1.2');
    expect(viewTarget('preview', null)).toBe('preview:head');
    expect(parseViewQuery(new URL('http://x/?at=main&pin=live:1.2'))).toEqual({
      at: 'main',
      pin: 'live:1.2',
    });
    expect(parseViewQuery(new URL('http://x/?at=other&pin=x'))).toBeNull();
    expect(parseViewQuery(new URL('http://x/?at=main&pin=a|b'))).toBeNull();
  });

  it('uses the dev signing secret only in development and test', () => {
    expect(viewSigningSecret({ NODE_ENV: 'development' })).toBe(DEV_VIEW_SIGNING_SECRET);
    expect(viewSigningSecret({ NODE_ENV: 'production' })).toBeNull();
    expect(
      viewSigningSecret({ NODE_ENV: 'production', CONTENT_SIGNING_SECRET: DEV_VIEW_SIGNING_SECRET })
    ).toBeNull();
    expect(viewSigningSecret({ NODE_ENV: 'production', CONTENT_SIGNING_SECRET: 'real' })).toBe(
      'real'
    );
  });
});

describe('contact sheet markup', () => {
  it('escapes captions and marks overflowing tiles', () => {
    const html = sheetHtml([{ id: '<x>', index: '1', image: 'AAAA', overflow: true }], 700 / 960);
    expect(html).toContain('&lt;x&gt;');
    expect(html).not.toContain('<x>');
    expect(html).toContain('class="over"');
  });
});

describe('tool descriptions stay under 1,500 bytes', () => {
  it.each([deckRenderTool, deckApplyTool])('$name', tool => {
    expect(new TextEncoder().encode(tool.description).length).toBeLessThan(1500);
  });
});

describe('page render helpers', () => {
  it('maps a block box to the chunks it spans', () => {
    expect(chunksOf({ top: 0, bottom: 100 }, 1200)).toEqual([1]);
    expect(chunksOf({ top: 1150, bottom: 1300 }, 1200)).toEqual([1, 2]);
    expect(chunksOf({ top: 2400, bottom: 2401 }, 1200)).toEqual([3]);
  });

  it('chooses chunks from a start, or the ones holding the blocks, capped', () => {
    const layout = {
      height: 5000,
      chunks: 5,
      blocks: [
        { id: 'x', top: 3700, bottom: 3800 },
        { id: 'y', top: 100, bottom: 200 },
      ],
    };
    expect(chooseChunks(layout, { max: 3, byBlocks: false })).toEqual([1, 2, 3]);
    expect(chooseChunks(layout, { start: 4, max: 3, byBlocks: true })).toEqual([4, 5]);
    expect(chooseChunks(layout, { max: 3, byBlocks: true })).toEqual([1, 4]);
    expect(chooseChunks(layout, { max: 1, byBlocks: true })).toEqual([1]);
  });

  it('collects changed block ids from an apply result', () => {
    expect(
      changedBlockIds({
        applied: [
          { op: 'update', id: 'a' },
          { op: 'delete', id: 'gone' },
          { op: 'insert', count: 2, ids: ['n1', 'n2'] },
          { op: 'move', id: 'a' },
          { op: 'insert', count: 1, reminted_ids: [{ from: 'dup', to: 'fresh' }] },
        ],
        inserted_ids: [['late']],
      })
    ).toEqual(['a', 'n1', 'n2', 'fresh', 'late']);
  });

  it('finds every block id in a nested tree', () => {
    expect([
      ...blockIdSet([{ id: 'a', children: [{ id: 'b', children: [{ id: 'c' }] }] }, { id: 'd' }]),
    ]).toEqual(['a', 'b', 'c', 'd']);
  });

  it.each([pageRenderTool, pageContentApplyTool])('$name description < 1,500 bytes', tool => {
    expect(new TextEncoder().encode(tool.description).length).toBeLessThan(1500);
  });

  it('page_content_apply says step numbers are not heading text', () => {
    expect(pageContentApplyTool.description).toContain(
      'Step numbers in page text ("3. Run it") are generated'
    );
  });
});

describe('deadlines and meta', () => {
  it('within() rejects with a RenderError once the deadline passes', async () => {
    const never = new Promise<never>(() => {});
    await expect(within(never, 20, 'Waiting')).rejects.toBeInstanceOf(RenderError);
    await expect(within(Promise.resolve(3), 1000, 'Quick')).resolves.toBe(3);
  });

  it('reads the deck meta from the served HTML, not the window', () => {
    const meta = { kind: 'deck', version: 'live:2.5', width: 960, height: 700, slides: [] };
    const html = `<body><script type="application/json" id="cm-view-meta">${JSON.stringify(meta)}</script></body>`;
    expect(metaFromHtml(html)).toEqual(meta);
    expect(metaFromHtml('<body></body>')).toBeNull();
    expect(metaFromHtml('<script id="cm-view-meta">{nope</script>')).toBeNull();
  });
});

describe('page render readiness (reader island vs static render)', () => {
  const ISLAND_HTML =
    '<!DOCTYPE html><html lang="en" data-render-pending=""><head></head><body><article></article></body></html>';
  const STATIC_HTML =
    '<!DOCTYPE html><html lang="en"><head></head><body><article><div class="site-article"></div></article></body></html>';

  /**
   * A Playwright page stand-in over a real DOM (jsdom): `waitForSelector`
   * polls `querySelector` with the selector it is given, until its timeout;
   * `evaluate` runs the function against that document. `script` changes the
   * DOM over time, as the island would.
   */
  function domPage(html: string, script: (doc: Document) => void = () => {}) {
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    const calls: Array<{ selector: string; options: { timeout: number } }> = [];
    script(doc);
    const page = {
      calls,
      doc,
      waitForSelector: async (selector: string, options: { timeout: number }) => {
        calls.push({ selector, options });
        const end = Date.now() + options.timeout;
        while (!doc.querySelector(selector)) {
          if (Date.now() >= end) throw new Error(`Timeout ${options.timeout}ms exceeded.`);
          await new Promise(r => setTimeout(r, 10));
        }
        return null;
      },
      evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => {
        const g = globalThis as { document?: Document };
        const before = g.document;
        g.document = doc;
        try {
          return fn(arg);
        } finally {
          g.document = before;
        }
      },
    };
    return page as unknown as Parameters<typeof waitForPageReady>[0] & {
      calls: typeof calls;
      doc: Document;
    };
  }

  it('reads the pending marker from the <html> tag only', () => {
    expect(declaresPendingRender(ISLAND_HTML)).toBe(true);
    expect(declaresPendingRender('<html data-render-pending><body></body></html>')).toBe(true);
    expect(declaresPendingRender(STATIC_HTML)).toBe(false);
    // Named in the body (a paragraph, a script) is not a declaration.
    expect(declaresPendingRender('<html><body><p>data-render-pending</p></body></html>')).toBe(
      false
    );
    expect(declaresPendingRender('<html data-render-pending-x=""><body></body></html>')).toBe(
      false
    );
  });

  it('waits for <html> to be marked ready, and returns how it settled', async () => {
    const page = domPage(ISLAND_HTML, doc =>
      setTimeout(
        () => doc.documentElement.setAttribute('data-render-ready', 'highlight-timeout'),
        50
      )
    );
    await expect(waitForPageReady(page, ISLAND_HTML, 5000)).resolves.toBe('highlight-timeout');
    expect(page.calls[0]).toEqual({
      selector: 'html[data-render-ready], html[data-render-error]',
      options: { state: 'attached', timeout: expect.any(Number) },
    });
  });

  it('a ready attribute in the BODY (page content) is not ready: it waits until the timeout', async () => {
    const page = domPage(ISLAND_HTML, doc => {
      const fake = doc.createElement('div');
      fake.setAttribute('data-render-ready', 'settled');
      fake.setAttribute('data-render-error', 'x');
      doc.body.appendChild(fake);
    });
    const started = Date.now();
    const failure = await waitForPageReady(page, ISLAND_HTML, 300).catch(e => e);
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
    expect(failure).toBeInstanceOf(RenderError);
    expect(failure).toMatchObject({
      code: 'RENDER_FAILED',
      message: 'The page did not finish drawing within 1s.',
    });
  });

  it('does not wait on the older static render (complete at load)', async () => {
    const page = domPage(STATIC_HTML);
    await expect(waitForPageReady(page, STATIC_HTML)).resolves.toBe('static');
    expect(page.calls).toEqual([]);
  });

  it('a pending page that never settles is a RenderError naming the wait', async () => {
    const page = domPage(ISLAND_HTML);
    const failure = await waitForPageReady(page, ISLAND_HTML, 1000).catch(e => e);
    expect(failure).toBeInstanceOf(RenderError);
    expect(failure.message).toBe('The page did not finish drawing within 1s.');
  });

  it('a page that raised its error marker is a RenderError carrying the marker, not a screenshot', async () => {
    const page = domPage(ISLAND_HTML, doc =>
      doc.documentElement.setAttribute('data-render-error', 'ChunkLoadError')
    );
    const failure = await waitForPageReady(page, ISLAND_HTML).catch(e => e);
    expect(failure).toBeInstanceOf(RenderError);
    expect(failure.message).toBe(
      'The page could not be drawn in the render browser (ChunkLoadError).'
    );
  });
});

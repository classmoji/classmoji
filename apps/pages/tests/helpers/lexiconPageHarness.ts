/**
 * The real Lexicon page in a real browser, for unit specs about its behaviour
 * (dialogs, "Know it", the study deck). Bundles
 * `tests/helpers/lexicon-page-harness/entry.tsx` with rolldown in production
 * mode, once per worker, and loads it with the page's stylesheets. Each load
 * of the page's data (`/data.json`, the first one and every revalidation)
 * answers what `data()` returns at that moment; `loads()` counts them. The
 * spec mocks `/api/lexicon*` itself. `framed` mounts it in a frame of that
 * height on a host page, as the webapp's reader frames it, the messages it
 * posts the host collected in the host's `window.__posted`.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Frame, type Page } from '@playwright/test';
import { rolldown } from 'rolldown';

import type { LexiconPageData } from '~/components/lexicon/page/types.ts';

const APP_DIR = fileURLToPath(new URL('../../app', import.meta.url));
const ENTRY = fileURLToPath(new URL('./lexicon-page-harness/entry.tsx', import.meta.url));
const require = createRequire(import.meta.url);
export const LEXICON_HARNESS_ORIGIN = 'http://lexicon-harness.test';

const STYLESHEETS = [
  require.resolve('react-toastify/dist/ReactToastify.css'),
  path.join(APP_DIR, 'styles/lexicon.css'),
  path.join(APP_DIR, 'styles/lexicon-page.css'),
];

let bundle: Promise<string> | null = null;

function harnessBundle(): Promise<string> {
  bundle ??= (async () => {
    const build = await rolldown({
      input: ENTRY,
      platform: 'browser',
      logLevel: 'silent',
      resolve: {
        alias: { '~': APP_DIR },
        conditionNames: ['browser', 'import', 'module', 'default'],
      },
      transform: {
        define: {
          'process.env.NODE_ENV': '"production"',
          'import.meta.env.DEV': 'false',
          'import.meta.env': '{}',
        },
      },
      plugins: [
        {
          name: 'lexicon-harness-assets',
          load(id) {
            if (/\.(css|svg)(\?.*)?$/.test(id))
              return { code: 'export default ""', moduleType: 'js' };
            return null;
          },
        },
      ],
    });
    try {
      const { output } = await build.generate({ format: 'esm', codeSplitting: false });
      return output[0].code;
    } finally {
      await build.close();
    }
  })();
  return bundle;
}

/**
 * Mount the Lexicon page on `data()` and wait until it is drawn. `hash` is the
 * address's hash (`#term-<id>`).
 */
export async function mountLexiconPage(
  page: Page,
  data: () => LexiconPageData,
  {
    hash = '',
    dark = false,
    framed,
  }: {
    hash?: string;
    dark?: boolean;
    /** Framed on a host page; `under` puts that page on another origin (an LMS's). */
    framed?: { height: number; under?: string };
  } = {}
): Promise<{ loads: () => number; frame: () => Frame | null }> {
  const code = await harnessBundle();
  const css = STYLESHEETS.map(file => readFileSync(file, 'utf-8')).join('\n');
  let loads = 0;
  /** The host page: records what it is sent, and frames the harness at its own origin. */
  const hostPage = (url: string) => {
    const frameQuery = new URL(url).searchParams.toString();
    return {
      contentType: 'text/html',
      body:
        `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">` +
        `<script>window.__posted=[];addEventListener('message',e=>window.__posted.push(e.data));</script>` +
        `<iframe name="lexicon" src="${LEXICON_HARNESS_ORIGIN}/?${frameQuery}" style="border:0;width:100%;height:${framed?.height ?? 0}px"></iframe>` +
        `</body></html>`,
    };
  };
  await page.route(`${LEXICON_HARNESS_ORIGIN}/**`, route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/lexicon.js')
      return route.fulfill({ body: code, contentType: 'text/javascript' });
    if (pathname === '/data.json') {
      loads += 1;
      return route.fulfill({ json: data() });
    }
    if (pathname.startsWith('/api/')) return route.fallback();
    if (pathname === '/host') return route.fulfill(hostPage(route.request().url()));
    return route.fulfill({
      contentType: 'text/html',
      body:
        `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head>` +
        `<body><div id="root"></div><script type="module" src="/lexicon.js"></script></body></html>`,
    });
  });
  if (framed?.under) {
    await page.route(`${framed.under}/**`, route => route.fulfill(hostPage(route.request().url())));
  }
  const query = new URLSearchParams();
  if (hash) query.set('hash', hash);
  if (dark) query.set('dark', '1');
  if (framed) {
    query.set('embed', '1');
    await page.goto(`${framed.under ?? LEXICON_HARNESS_ORIGIN}/host?${query}`);
    const frame = () => page.frame({ name: 'lexicon' });
    await expect
      .poll(() => frame()?.evaluate(() => (window as { __ready?: boolean }).__ready))
      .toBe(true);
    return { loads: () => loads, frame };
  }
  await page.goto(`${LEXICON_HARNESS_ORIGIN}/${query.size ? `?${query}` : ''}`);
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true);
  return { loads: () => loads, frame: () => null };
}

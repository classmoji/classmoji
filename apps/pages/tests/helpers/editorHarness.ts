/**
 * The real page editor in a real browser, for unit specs about its behaviour
 * (focus, menus, toolbars). Bundles `tests/helpers/editor-harness/entry.tsx`
 * (PageEditor, alone, from the same app code the page route renders) with
 * rolldown in production mode, once per worker, and loads it into a Playwright
 * page with the stylesheets the editor ships. `live` binds it to a local Yjs
 * document, as in a classroom with live editing.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { rolldown } from 'rolldown';

const APP_DIR = fileURLToPath(new URL('../../app', import.meta.url));
const ENTRY = fileURLToPath(new URL('./editor-harness/entry.tsx', import.meta.url));
const require = createRequire(import.meta.url);
const ORIGIN = 'http://editor-harness.test';

const STYLESHEETS = [
  require.resolve('@mantine/core/styles.css'),
  require.resolve('@blocknote/core/style.css'),
  require.resolve('@blocknote/mantine/style.css'),
  path.join(APP_DIR, 'styles/blocknote-overrides.css'),
  path.join(APP_DIR, 'styles/page-sections.css'),
  path.join(APP_DIR, 'styles/lexicon.css'),
  path.join(APP_DIR, 'components/comments/comments.css'),
];

let bundle: Promise<string> | null = null;
let css: string | null = null;
/** Pages whose requests to the harness origin are already answered. */
const routed = new WeakSet<Page>();

function editorBundle(): Promise<string> {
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
          name: 'editor-harness-assets',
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
 * Mount the editor and wait until it is drawn: on the harness's default
 * document, or on `blocks` (stored page blocks, as `content.json` holds them).
 * `comments`: with a comments bridge that lets the reader write. `reader`: the
 * document read-only in the reader's viewer, with a member's tick boxes.
 */
export async function mountEditor(
  page: Page,
  {
    live = false,
    blocks,
    lexicon,
    dark = false,
    comments = false,
    reader = false,
  }: {
    live?: boolean;
    blocks?: unknown[];
    lexicon?: unknown;
    dark?: boolean;
    comments?: boolean;
    reader?: boolean;
  } = {}
): Promise<void> {
  if (!routed.has(page)) {
    routed.add(page);
    const code = await editorBundle();
    css ??= STYLESHEETS.map(file => readFileSync(file, 'utf-8')).join('\n');
    const html =
      `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style>` +
      `<script>if (location.search.includes('dark=1')) document.documentElement.classList.add('dark');</script></head>` +
      `<body><div id="root"></div><script type="module" src="/editor.js"></script></body></html>`;
    await page.route(`${ORIGIN}/**`, route => {
      if (new URL(route.request().url()).pathname === '/editor.js')
        return route.fulfill({ body: code, contentType: 'text/javascript' });
      return route.fulfill({ contentType: 'text/html', body: html });
    });
  }
  const query = new URLSearchParams();
  if (live) query.set('collab', '1');
  if (blocks) query.set('blocks', JSON.stringify(blocks));
  if (lexicon) query.set('lexicon', JSON.stringify(lexicon));
  if (dark) query.set('dark', '1');
  if (comments) query.set('comments', '1');
  if (reader) query.set('reader', '1');
  await page.goto(`${ORIGIN}/${query.size ? `?${query}` : ''}`);
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true);
  await page.locator(`.bn-editor[contenteditable="${reader ? 'false' : 'true'}"]`).waitFor();
}

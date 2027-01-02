/**
 * Where a new code exercise lands on a slide that already holds something
 * (utils/freeSpot.ts). The measuring runs in a real browser, on a slide drawn
 * at another scale, as Reveal draws it.
 */

import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

import { expect, test, type Page } from '@playwright/test';

import { DEFAULT_SPOT, freeSpot } from '../../app/utils/freeSpot.ts';

test('nothing in the way: under the heading, at full size', () => {
  expect(freeSpot([])).toEqual(DEFAULT_SPOT);
  expect(freeSpot([{ top: 0, bottom: 80 }])).toEqual(DEFAULT_SPOT);
});

test('below what is there, no lower than the slide', () => {
  const spot = freeSpot([
    { top: 0, bottom: 81 },
    { top: 101, bottom: 260.4 },
  ]);
  expect(spot.top).toBeGreaterThanOrEqual(280);
  expect(spot.top + spot.height).toBeLessThanOrEqual(680);
  expect(spot.height).toBeGreaterThan(380);
});

test('above a block at the foot of the slide', () => {
  const spot = freeSpot([{ top: 520, bottom: 680 }]);
  expect(spot).toEqual({ ...DEFAULT_SPOT, height: 400 });
});

test('on a full slide: at its foot, still high enough to use', () => {
  const foot = { ...DEFAULT_SPOT, top: 320, height: 360 };
  expect(freeSpot([{ top: 0, bottom: 690 }])).toEqual(foot);
  // Room for 300 is not enough either.
  expect(freeSpot([{ top: 0, bottom: 360 }])).toEqual(foot);
});

/** The spot for a slide of `html`, drawn at 1.25 times its size. */
async function spotOn(page: Page, html: string, className = ''): Promise<typeof DEFAULT_SPOT> {
  const source = stripTypeScriptTypes(
    readFileSync(new URL('../../app/utils/freeSpot.ts', import.meta.url), 'utf8')
  );
  await page.setContent(`<!doctype html><style>
* { margin: 0; box-sizing: border-box; }
.slides { position: absolute; top: 30px; left: 40px; transform: scale(1.25); transform-origin: 0 0; }
section { position: relative; width: 960px; }
h2 { height: 80px; } pre { height: 100px; margin-top: 20px; } p { height: 50px; }
.sl-block { position: absolute; }
.slide-layout-2col { display: grid; grid-template-columns: 1fr 1fr; min-height: 580px; }
</style><div class="slides"><section class="${className}">${html}</section></div>`);
  return page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    const { freeSpot, takenOn } = await import(url);
    return freeSpot(takenOn(document.querySelector('section')!));
  }, source);
}

test('an empty slide, and one with only an empty line on it', async ({ page }) => {
  expect(await spotOn(page, '')).toEqual(DEFAULT_SPOT);
  expect(await spotOn(page, `<h2>Title</h2>${'<p><br></p>'.repeat(5)}`)).toEqual(DEFAULT_SPOT);
});

test('a slide with code in its text leaves room for the code to be highlighted', async ({
  page,
}) => {
  const spot = await spotOn(page, '<h2>Code Example</h2><pre><code>example()</code></pre>');
  // The code ends at 200 here and about 36 lower for a reader.
  expect(spot.top).toBe(260);
  expect(spot.top + spot.height).toBe(680);
});

test('a slide with a block on it', async ({ page }) => {
  const block = (style: string) => `<div class="sl-block" style="${style}">Text</div>`;
  const under = await spotOn(
    page,
    `<h2>Title</h2>${block('left: 30px; top: 100px; width: 400px; height: 150px')}`
  );
  expect(under).toEqual({ ...DEFAULT_SPOT, top: 270, height: 410 });
  const above = await spotOn(
    page,
    `<h2>Title</h2>${block('left: 30px; top: 500px; width: 400px; height: 150px')}`
  );
  expect(above).toEqual({ ...DEFAULT_SPOT, height: 380 });
});

test('columns count for what is in them', async ({ page }) => {
  const spot = await spotOn(
    page,
    '<div><p>Left</p></div><div><p>R</p><p>R</p><p>R</p></div>',
    'slide-layout-2col'
  );
  expect(spot).toEqual({ ...DEFAULT_SPOT, top: 170 });
});

test('words typed straight onto an empty slide', async ({ page }) => {
  const spot = await spotOn(page, '<br>'.repeat(9) + 'Typed');
  expect(spot.top).toBeGreaterThan(150);
});

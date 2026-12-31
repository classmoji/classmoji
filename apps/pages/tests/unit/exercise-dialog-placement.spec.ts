/**
 * Where the code exercise dialog opens: laid out in a real browser with the
 * app's own rules, in a window as tall as the page (the frame the web app
 * gives it) and in an ordinary one.
 */

import { readFileSync } from 'fs';

import { expect, test, type Page } from '@playwright/test';

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

/** code-exercise.css, then tailwind.css's own rules for the framed dialog. */
const css = (): string => {
  const framed = read('../../app/styles/tailwind.css').match(
    /^:root\[[^{]*\.code-exercise-dialog[^{]*\{[^}]*\}/gm
  );
  return [
    read('../../../../packages/ui-components/styles/code-exercise.css'),
    ...(framed ?? []),
  ].join('\n');
};

async function openDialog(page: Page, rootAttributes: string): Promise<void> {
  await page.setContent(`<!doctype html><html ${rootAttributes}><head><style>
* { box-sizing: border-box; }
body { margin: 0; }
${css()}</style></head><body>
<p>A page of a few words.</p>
<dialog class="code-exercise-dialog">
  <div class="code-exercise-dialog-head"><h2>Edit</h2></div>
  <div class="code-exercise-dialog-body"><div style="height: 2000px">Fields</div></div>
  <div class="code-exercise-dialog-foot"><button>Save</button></div>
</dialog></body></html>`);
  await page.evaluate(() => document.querySelector('dialog')!.showModal());
}

const show = (page: Page, top: number, bottom: number): Promise<void> =>
  page.evaluate(
    ([top, bottom]) => {
      document.documentElement.style.setProperty('--embed-viewport-top', `${top}px`);
      document.documentElement.style.setProperty('--embed-viewport-bottom', `${bottom}px`);
    },
    [top, bottom]
  );

const place = (page: Page) =>
  page.evaluate(() => {
    const dialog = document.querySelector('dialog')!.getBoundingClientRect();
    const save = document.querySelector('button')!.getBoundingClientRect();
    return { top: dialog.top, bottom: dialog.bottom, height: dialog.height, save: save.bottom };
  });

test.describe('in a frame as tall as its page', () => {
  test.use({ viewport: { width: 1000, height: 4000 } });
  const framed = 'data-embedded="true" data-auto-height="true"';

  for (const [where, top, bottom] of [
    ['at the start', 0, 700],
    ['in the middle', 1500, 2300],
    ['in a short window', 1500, 1900],
    ['at the end, the frame ending above the window', 3250, 4050],
  ] as const) {
    test(`it is where the reader is: ${where}`, async ({ page }) => {
      await openDialog(page, framed);
      await show(page, top, bottom);
      const at = await place(page);
      expect(at.top).toBeGreaterThanOrEqual(top + 16);
      expect(at.bottom).toBeLessThanOrEqual(Math.min(bottom, 4000) - 16);
      expect(at.save).toBeLessThan(at.bottom);
      expect(at.height).toBeGreaterThan(300);
    });
  }

  test('it is centered in a window with room to spare', async ({ page }) => {
    await openDialog(page, framed);
    await show(page, 1000, 2400);
    const at = await place(page);
    expect(at.height).toBe(860);
    expect((at.top + at.bottom) / 2).toBeCloseTo(1700, 0);
  });

  test('it keeps a usable height where little of the frame shows yet', async ({ page }) => {
    await openDialog(page, framed);
    await show(page, 0, 180);
    const at = await place(page);
    expect(at.top).toBeLessThan(180);
    expect(at.height).toBeGreaterThanOrEqual(300);
  });
});

test('a frame of a few words makes room for it, and gives the room back', async ({ page }) => {
  await openDialog(page, 'data-embedded="true" data-auto-height="true"');
  const height = () => page.evaluate(() => document.body.offsetHeight);
  expect(await height()).toBeGreaterThanOrEqual(700);
  await page.evaluate(() => document.querySelector('dialog')!.close());
  expect(await height()).toBeLessThan(200);
});

test('anywhere else it is centered in the window', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 1100 });
  await openDialog(page, '');
  const at = await place(page);
  expect(at.height).toBe(860);
  expect((at.top + at.bottom) / 2).toBeCloseTo(550, 0);
});

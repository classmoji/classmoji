/**
 * The height a framed page reports to its host (`contentHeight`), measured in a
 * browser: the host sizes the frame from it, so it has to come down again when
 * the page gets shorter.
 */

import { readFileSync } from 'fs';

import { expect, test, type Page } from '@playwright/test';

import { contentHeight } from '../../app/routes/$classroomSlug/embedBridge.ts';

/** tailwind.css's own rules for the auto-height root and its body. */
const autoHeightCss = (): string => {
  const css = readFileSync(new URL('../../app/styles/tailwind.css', import.meta.url), 'utf8');
  const rules = css.match(/^:root\[data-embedded\]\[data-auto-height\]( body)? \{[^}]*\}/gm) ?? [];
  expect(rules.some(rule => rule.includes(' body {'))).toBe(true);
  return rules.join('\n');
};

/** A framed page: its first block has a top margin, as the reader's has. */
const documentWith = (css: string): string => `<!doctype html>
<html data-embedded="true" data-auto-height="true">
  <head><style>body { margin: 0 } ${css}</style></head>
  <body><div id="page" style="margin-top: 64px; height: 1000px">words of a page</div></body>
</html>`;

const measure = (page: Page): Promise<number | null> =>
  page.evaluate(`(${contentHeight.toString()})(document)`) as Promise<number | null>;

test.describe('contentHeight', () => {
  // The frame is taller than the page, as it is after the page got shorter.
  test.use({ viewport: { width: 800, height: 5000 } });

  test('is the page, not the taller frame around it', async ({ page }) => {
    await page.setContent(documentWith(autoHeightCss()));
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(5000);
    expect(await measure(page)).toBe(1064);

    await page.evaluate(() => (document.getElementById('page')!.style.height = '3000px'));
    expect(await measure(page)).toBe(3064);
    await page.evaluate(() => (document.getElementById('page')!.style.height = '600px'));
    expect(await measure(page)).toBe(664);
  });

  // The toolbar, the outline and the comments panel sit where the host's scrolling
  // shows this document (`publishViewportSlice`): with the reader far down, below
  // the end of a page that just got shorter.
  test('leaves out the controls placed where the reader is', async ({ page }) => {
    await page.setContent(documentWith(autoHeightCss()));
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--embed-viewport-top', '4000px');
      const toolbar = document.createElement('div');
      toolbar.id = 'toolbar';
      toolbar.style.cssText =
        'position: absolute; top: calc(var(--embed-viewport-top, 0px) + 1rem); height: 40px; width: 100px';
      document.body.append(toolbar);
    });
    expect(
      await page.evaluate(() => document.getElementById('toolbar')!.getBoundingClientRect().top)
    ).toBe(4016);
    expect(await measure(page)).toBe(1064);
  });

  test('counts what hangs below the page, wherever the reader is', async ({ page }) => {
    await page.setContent(documentWith(autoHeightCss()));
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--embed-viewport-top', '4000px');
      document.documentElement.style.setProperty('--embed-viewport-bottom', '4900px');
      document.body.insertAdjacentHTML(
        'beforeend',
        `<div id="toolbar" style="position: absolute; top: var(--embed-viewport-top, 0px); height: 40px"></div>
         <div id="form" style="position: absolute; top: 900px; height: 600px; width: 100px"></div>`
      );
    });
    expect(await measure(page)).toBe(1500);
    // The controls are back where the reader is: what was set, and nothing else.
    expect(await page.evaluate(() => document.documentElement.getAttribute('style'))).toMatch(
      /^--embed-viewport-top: ?4000px; --embed-viewport-bottom: ?4900px;$/
    );
    expect(
      await page.evaluate(() => document.getElementById('toolbar')!.getBoundingClientRect().top)
    ).toBe(4000);

    await page.evaluate(() => document.getElementById('form')!.remove());
    expect(await measure(page)).toBe(1064);
  });

  test('leaves a page of a few words room for a dialog', async ({ page }) => {
    await page.setContent(documentWith(autoHeightCss()));
    await page.evaluate(() => (document.getElementById('page')!.style.height = '20px'));
    expect(await measure(page)).toBe(420);
  });

  test('is nothing while the frame has no width', async ({ page }) => {
    await page.setContent(
      '<iframe id="frame" style="border: 0; width: 0; height: 420px"></iframe>'
    );
    const frame = page.frames()[1];
    await frame.setContent(documentWith(autoHeightCss()));
    const measureFrame = () => frame.evaluate(`(${contentHeight.toString()})(document)`);
    expect(await measureFrame()).toBeNull();

    await page.evaluate(() => (document.getElementById('frame')!.style.width = '700px'));
    expect(await measureFrame()).toBe(1064);
  });
});

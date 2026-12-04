/**
 * The formatting toolbar of the real page editor: it opens on a double click
 * and stays open while its controls are used.
 *
 * It used to be handed an inline component (`() => <FormattingToolbar />`), a
 * new component type on every render of the editor. In a classroom with live
 * editing the editor re-renders as focus moves to the toolbar (the click
 * itself blurs the editor), so React rebuilt the toolbar between the pointer
 * going down and coming up: the click never landed and the toolbar closed.
 */
import { expect, test, type Page } from '@playwright/test';

import { mountEditor } from '../helpers/editorHarness.ts';

/** Double click a word of the first paragraph, found by its own position. */
const openToolbar = async (page: Page, word = 'Double') => {
  const point = await page.evaluate(word => {
    const node = [...document.querySelectorAll('.bn-inline-content')]
      .flatMap(el => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        while (walker.nextNode()) nodes.push(walker.currentNode as Text);
        return nodes;
      })
      .find(text => text.data.includes(word))!;
    const range = document.createRange();
    const start = node.data.indexOf(word);
    range.setStart(node, start);
    range.setEnd(node, start + word.length);
    const rect = range.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, word);
  await page.mouse.dblclick(point.x, point.y);
  await expect(page.locator('.bn-toolbar')).toBeVisible();
};

/**
 * Whether the toolbar is on the page for the whole of `ms`, checked every few
 * milliseconds. With the bug it closed about 260 ms after the click.
 */
const toolbarStaysOpen = (page: Page, ms = 600) =>
  page.evaluate(
    ms =>
      new Promise<boolean>(resolve => {
        const end = performance.now() + ms;
        const check = () => {
          if (!document.querySelector('.bn-toolbar')) return resolve(false);
          if (performance.now() >= end) return resolve(true);
          setTimeout(check, 10);
        };
        check();
      }),
    ms
  );

/** What a control does to the double-clicked word or its paragraph, where that is easy to see. */
const EFFECTS: Record<string, string> = {
  bold: '.bn-block-content strong:has-text("Double")',
  italic: '.bn-block-content em:has-text("Double")',
  underline: '.bn-block-content u:has-text("Double")',
  strike: '.bn-block-content s:has-text("Double")',
  alignTextCenter: '.bn-block-content[data-text-alignment="center"]:has-text("Double")',
  alignTextRight: '.bn-block-content[data-text-alignment="right"]:has-text("Double")',
};

for (const live of [false, true]) {
  test.describe(live ? 'with live editing' : 'without live editing', () => {
    test('the toolbar is not rebuilt when the editor re-renders', async ({ page }) => {
      await mountEditor(page, { live });
      await openToolbar(page);
      await page.evaluate(() => {
        (document.querySelector('.bn-toolbar') as HTMLElement & { __kept?: boolean }).__kept = true;
        (window as unknown as { __rerender: () => void }).__rerender();
      });
      await page.waitForFunction(
        () => document.querySelector('.site-article')?.getAttribute('data-renders') === '1'
      );
      const kept = await page.evaluate(
        () =>
          (document.querySelector('.bn-toolbar') as (HTMLElement & { __kept?: boolean }) | null)
            ?.__kept ?? false
      );
      expect(kept, 'the same toolbar element is still on the page').toBe(true);
    });

    test('a toolbar control applies its style and the toolbar stays open', async ({ page }) => {
      await mountEditor(page, { live });
      await openToolbar(page);
      await page.locator('.bn-toolbar [data-test="bold"]').click();
      expect(await toolbarStaysOpen(page), 'the toolbar stays open').toBe(true);
      await expect(page.locator('.bn-block-content strong')).toHaveCount(1);
    });
  });
}

test('every control of the toolbar leaves it open', async ({ page }) => {
  await mountEditor(page, { live: true });
  await openToolbar(page);
  const count = await page.locator('.bn-toolbar > *').count();
  for (let i = 0; i < count; i++) {
    // A fresh editor for each control: no menu, mark or selection is left over
    // from the one before (resetting with Escape and a click elsewhere once
    // left the double click before "Create link" without a selection).
    await mountEditor(page, { live: true });
    await openToolbar(page);
    const control = page.locator('.bn-toolbar > *').nth(i);
    if (await control.isDisabled()) continue;
    const name = (await control.getAttribute('data-test')) ?? `control ${i}`;
    await control.click();
    expect(await toolbarStaysOpen(page), `the toolbar stays open after ${name}`).toBe(true);
    if (EFFECTS[name]) await expect(page.locator(EFFECTS[name]), name).toHaveCount(1);
  }
});

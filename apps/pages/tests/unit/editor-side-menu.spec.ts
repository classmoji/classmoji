/**
 * The side menu of the real page editor (the + button and the drag handle
 * with its menu): it keeps its identity when the editor re-renders, so a click
 * lands on the first try and an open menu stays open.
 *
 * In a classroom with live editing the editor re-renders on every awareness
 * change: a collaborator's caret moving, and this person's own caret being
 * cleared as the click on a side-menu button takes focus from the text. The
 * side menu must be the same element across those renders; a new one between
 * the pointer going down and coming up loses the click.
 */
import { expect, test, type Page } from '@playwright/test';

import { mountEditor } from '../helpers/editorHarness.ts';

type Tagged = HTMLElement & { __kept?: boolean };

const sideMenu = (page: Page) => page.locator('.bn-side-menu');
const dragHandle = (page: Page) =>
  page.locator('.bn-side-menu button:has([data-test="dragHandle"])');
const addButton = (page: Page) =>
  page.locator('.bn-side-menu button:has([data-test="dragHandleAdd"])');
const dragHandleMenu = (page: Page) => page.locator('.bn-drag-handle-menu');

/** Put the caret in the first paragraph's text, then show its side menu. */
const caretInFirstParagraph = async (page: Page) => {
  const text = page.locator('.bn-block-content', { hasText: 'Double click' }).first();
  await text.click({ position: { x: 40, y: 8 } });
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.classList.contains('bn-editor')))
    .toBe(true);
  await text.hover({ position: { x: 60, y: 8 } });
  await expect(dragHandle(page)).toBeVisible();
};

/** Wait until React has drawn whatever the last awareness change scheduled. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 50)))
      )
  );

/** A collaborator's caret moves to character `at` of the first paragraph. */
const remoteCaretMove = async (page: Page, at: number) => {
  await page.evaluate(
    at => (window as unknown as { __remoteCaret: (at: number) => void }).__remoteCaret(at),
    at
  );
  await settle(page);
};

const tagSideMenu = (page: Page) =>
  page.evaluate(() => {
    (document.querySelector('.bn-side-menu') as Tagged).__kept = true;
  });

const sideMenuKept = (page: Page) =>
  page.evaluate(() => (document.querySelector('.bn-side-menu') as Tagged | null)?.__kept ?? false);

for (const live of [false, true]) {
  test(`the side menu is the same element after the editor re-renders${live ? ' (live editing)' : ''}`, async ({
    page,
  }) => {
    await mountEditor(page, { live });
    await page.locator('.bn-block-content', { hasText: 'Double click' }).hover();
    await expect(dragHandle(page)).toBeVisible();
    await tagSideMenu(page);
    await page.evaluate(() => (window as unknown as { __rerender: () => void }).__rerender());
    await page.waitForFunction(
      () => document.querySelector('.site-article')?.getAttribute('data-renders') === '1'
    );
    expect(await sideMenuKept(page), 'the same side menu element is on the page').toBe(true);
  });
}

test.describe('with live editing', () => {
  test('the side menu is the same element after a collaborator moves their caret', async ({
    page,
  }) => {
    await mountEditor(page, { live: true });
    await page.locator('.bn-block-content', { hasText: 'Double click' }).hover();
    await expect(dragHandle(page)).toBeVisible();
    await tagSideMenu(page);
    await remoteCaretMove(page, 3);
    await expect(page.locator('.bn-collaboration-cursor__base')).toHaveCount(1);
    expect(await sideMenuKept(page), 'the same side menu element is on the page').toBe(true);
  });

  test('with the caret in the text, one click on the drag handle opens its menu', async ({
    page,
  }) => {
    await mountEditor(page, { live: true });
    await caretInFirstParagraph(page);
    await dragHandle(page).click();
    await expect(dragHandleMenu(page)).toBeVisible();
  });

  test('an open drag-handle menu stays open while a collaborator moves their caret', async ({
    page,
  }) => {
    await mountEditor(page, { live: true });
    await page.locator('.bn-block-content', { hasText: 'Double click' }).hover();
    // Opened however many clicks it takes: this test is about what happens
    // once the menu is open.
    await expect(async () => {
      await dragHandle(page).click();
      await expect(dragHandleMenu(page)).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 5_000 });
    await page.evaluate(() => {
      (document.querySelector('.bn-drag-handle-menu') as Tagged).__kept = true;
    });
    for (const at of [2, 5, 9]) await remoteCaretMove(page, at);
    await expect(page.locator('.bn-collaboration-cursor__base')).toHaveCount(1);
    const kept = await page.evaluate(
      () => (document.querySelector('.bn-drag-handle-menu') as Tagged | null)?.__kept ?? false
    );
    expect(kept, 'the same open menu is on the page').toBe(true);
    await expect(dragHandleMenu(page)).toBeVisible();
  });

  test('with the caret in the text, one click on + adds a block and opens the slash menu', async ({
    page,
  }) => {
    await mountEditor(page, { live: true });
    await caretInFirstParagraph(page);
    await expect(page.locator('.bn-block-outer')).toHaveCount(2);
    await addButton(page).click();
    await expect(page.locator('.bn-suggestion-menu')).toBeVisible();
    await expect(page.locator('.bn-block-outer')).toHaveCount(3);
  });
});

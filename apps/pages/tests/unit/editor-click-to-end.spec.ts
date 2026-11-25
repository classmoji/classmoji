/**
 * Clicking to the right of a row of text puts the cursor at the END of that row.
 *
 * The list markers (a bullet's dot, a number's circle) used to be flex items beside
 * the text. A marker that is the row's first child and as tall as the row wins the
 * click, so the cursor landed at the START of the row. They are now out of the flow
 * (blocknote-overrides.css), as a heading's empty marker always was.
 */
import { expect, test } from '@playwright/test';

import { mountEditor } from '../helpers/editorHarness.ts';

const ROWS = [
  ['paragraph', 'Another paragraph with more text.'],
  ['bulletListItem', 'A bullet row.'],
  ['numberedListItem', 'A numbered row.'],
  ['checkListItem', 'A check row.'],
  ['heading', 'A heading row'],
] as const;

for (const live of [false, true]) {
  test.describe(live ? 'with live editing' : 'without live editing', () => {
    for (const [type, text] of ROWS) {
      test(`${type}: a click to the right of the text lands at its end`, async ({ page }) => {
        await mountEditor(page, { live });
        const row = page.locator(`.bn-block-content[data-content-type="${type}"]`, {
          hasText: text,
        });
        const inline = row.locator('.bn-inline-content');
        const editor = await page.locator('.bn-editor').boundingBox();
        const line = await inline.evaluate(el => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const last = [...range.getClientRects()].pop()!;
          return { right: last.right, y: last.top + last.height / 2 };
        });
        // Well past the end of the text, inside the editor's column.
        const x = Math.min(editor!.x + editor!.width - 10, line.right + 200);
        expect(x, 'there is room to the right of the text').toBeGreaterThan(line.right + 40);
        await page.mouse.click(x, line.y);
        const caret = await page.evaluate(() => {
          const selection = getSelection()!;
          const node = selection.anchorNode!;
          return {
            collapsed: selection.isCollapsed,
            atEndOfNode: selection.anchorOffset === (node.textContent ?? '').length,
            row: node.parentElement?.closest('[data-content-type]')?.textContent ?? '',
          };
        });
        expect(caret.collapsed).toBe(true);
        expect(caret.row).toContain(text);
        expect(caret.atEndOfNode, 'the cursor is at the end of the row, not the start').toBe(true);
      });
    }
  });
}

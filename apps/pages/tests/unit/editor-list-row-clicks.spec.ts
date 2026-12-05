/**
 * Where a click beside a list row puts the cursor, in the real page editor
 * with the stylesheets it ships.
 *
 * blocknote-overrides.css takes a bullet's or a number's marker out of the
 * row's flow (absolutely positioned in a 32px gutter) and, for a centred or
 * right-aligned row, shrinks the row to its marker and text. A click to the
 * right of the text, anywhere on that line, lands at the end of the row's
 * text; one in the blank space to the left of a centred or right-aligned row
 * lands at its start, as it does beside a centred or right-aligned paragraph,
 * which keeps BlockNote's own layout and is checked here alongside.
 */
import { expect, test, type Page } from '@playwright/test';

import { mountEditor } from '../helpers/editorHarness.ts';

type Alignment = 'left' | 'center' | 'right';
type RowType = 'bulletListItem' | 'numberedListItem' | 'paragraph';

const ROWS: { type: RowType; alignment: Alignment }[] = (
  ['bulletListItem', 'numberedListItem', 'paragraph'] as const
).flatMap(type => (['left', 'center', 'right'] as const).map(alignment => ({ type, alignment })));

const TEXT = 'Short row';
const MARK = 'Z';

/** One row under test between two plain paragraphs, so it is not the first or last block. */
const documentWith = (type: RowType, alignment: Alignment) => [
  {
    id: 'before',
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text: 'Above', styles: {} }],
    children: [],
  },
  {
    id: 'row',
    type,
    props: alignment === 'left' ? {} : { textAlignment: alignment },
    content: [{ type: 'text', text: TEXT, styles: {} }],
    children: [],
  },
  {
    id: 'after',
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text: 'Below', styles: {} }],
    children: [],
  },
];

/** The row's line: its vertical middle, and the left and right edges of the block it sits in. */
const rowLine = (page: Page) =>
  page.evaluate(() => {
    const block = document.querySelector('.bn-block[data-id="row"]')!;
    const line = block.querySelector('.bn-inline-content')!.getBoundingClientRect();
    const outer = block.getBoundingClientRect();
    return {
      y: line.y + line.height / 2,
      left: outer.left,
      right: outer.right,
      textLeft: line.left,
      textRight: line.right,
    };
  });

const rowText = (page: Page) =>
  page.locator('.bn-block[data-id="row"] > .bn-block-content .bn-inline-content').textContent();

const clickAndType = async (page: Page, x: number, y: number) => {
  await page.mouse.click(x, y);
  await page.keyboard.type(MARK);
};

for (const { type, alignment } of ROWS) {
  const name = `${type === 'paragraph' ? 'a paragraph' : `a ${type.replace('ListItem', '')} row`} aligned ${alignment}`;

  test(`a click at the far right of ${name} lands at the end of its text`, async ({ page }) => {
    await mountEditor(page, { blocks: documentWith(type, alignment) });
    const line = await rowLine(page);
    await clickAndType(page, line.right - 4, line.y);
    await expect.poll(() => rowText(page)).toBe(TEXT + MARK);
  });

  if (alignment === 'left') continue;

  test(`a click in the blank space left of ${name} lands at the start of its text`, async ({
    page,
  }) => {
    await mountEditor(page, { blocks: documentWith(type, alignment) });
    const line = await rowLine(page);
    // Clear of the row's marker: halfway between the block's left edge and the text.
    const x = type === 'paragraph' ? (line.left + line.textLeft) / 2 : line.left + 4;
    expect(x, 'blank space left of the row').toBeLessThan(line.textLeft - 40);
    await clickAndType(page, x, line.y);
    await expect.poll(() => rowText(page)).toBe(MARK + TEXT);
  });
}

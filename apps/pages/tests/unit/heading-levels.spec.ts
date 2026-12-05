/**
 * A heading keeps a real level wherever a page is drawn: the reader (the
 * class site's and the app's, the MCP's page render), the editor, and the
 * editor in a live room.
 *
 * BlockNote draws a heading's level as the tag `h${level}`. Stored content
 * can carry another value only through raw writes (an MCP call, a push to the
 * content repository): `"2 "` is no tag name, and the page showed "could not
 * be shown" in the reader and nothing in the editor; 7, `"x"`, 0 or null drew
 * an element that is no heading, at the wrong size. Such a heading is drawn
 * as an H1, the level BlockNote gives a heading without one.
 */
import { expect, test, type Page } from '@playwright/test';

import { mountEditor } from '../helpers/editorHarness.ts';
import { mountReader } from '../helpers/readerHarness.ts';

const run = (text: string) => [{ type: 'text', text, styles: {} }];
const documentWith = (level: unknown) => [
  {
    id: 'ref',
    type: 'heading',
    props: { level: 1 },
    content: run('A level 1 heading'),
    children: [],
  },
  { id: 'p0', type: 'paragraph', props: {}, content: run('Before'), children: [] },
  { id: 'odd', type: 'heading', props: { level }, content: run('The heading'), children: [] },
  { id: 'p1', type: 'paragraph', props: {}, content: run('After'), children: [] },
];

/** The heading's element and size, and the level 1 heading's size beside it. */
const drawn = (page: Page, id: string) =>
  page.evaluate(id => {
    const element = (blockId: string) =>
      document.querySelector(
        `.bn-block[data-id="${blockId}"] > .bn-block-content[data-content-type="heading"] > *`
      ) as HTMLElement | null;
    const heading = element(id);
    return {
      tag: heading?.tagName ?? null,
      text: heading?.textContent ?? null,
      size: heading ? getComputedStyle(heading).fontSize : null,
      h1Size: getComputedStyle(element('ref')!).fontSize,
    };
  }, id);

const expectDrawnAsH1 = async (page: Page) => {
  const { tag, text, size, h1Size } = await drawn(page, 'odd');
  expect(tag, 'drawn as a heading element').toBe('H1');
  expect(text).toBe('The heading');
  expect(size, 'at the size of a level 1 heading').toBe(h1Size);
  await expect(page.locator('.bn-block-content[data-content-type="paragraph"]')).toHaveText([
    'Before',
    'After',
  ]);
};

const pageErrors = (page: Page) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  return errors;
};

for (const level of ['2 ', 7, 'x', 0, null]) {
  test.describe(`a heading stored with level ${JSON.stringify(level)}`, () => {
    test('is an H1 in the reader', async ({ page }) => {
      const errors = pageErrors(page);
      await mountReader(page, documentWith(level));
      await expectDrawnAsH1(page);
      expect(errors).toEqual([]);
    });

    for (const live of [false, true]) {
      test(`is an H1 in the editor${live ? ' in a live room' : ''}`, async ({ page }) => {
        const errors = pageErrors(page);
        await mountEditor(page, { live, blocks: documentWith(level) });
        await expectDrawnAsH1(page);
        expect(errors).toEqual([]);
      });
    }
  });
}

test('a live document that receives a level that is no tag name still draws the heading', async ({
  page,
}) => {
  const errors = pageErrors(page);
  await mountEditor(page, { live: true, blocks: documentWith(2) });
  expect((await drawn(page, 'odd')).tag).toBe('H2');
  // `ref` is the first heading in the document: give it the value.
  await page.evaluate(() =>
    (
      window as unknown as {
        __remoteSetAttribute: (nodeName: string, attribute: string, value: unknown) => void;
      }
    ).__remoteSetAttribute('heading', 'level', '2 ')
  );
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document
            .querySelector('.bn-block[data-id="ref"] > .bn-block-content')
            ?.getAttribute('data-level') ?? null
      )
    )
    .toBe('2 ');
  await expect(page.locator('.bn-block[data-id="ref"] h1')).toHaveText('A level 1 heading');
  await expect(page.locator('.bn-block[data-id="odd"] h2')).toHaveText('The heading');
  expect(errors).toEqual([]);
});

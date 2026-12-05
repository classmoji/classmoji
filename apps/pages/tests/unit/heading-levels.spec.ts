/**
 * A heading is drawn at the level `headingLevelValue` reads from its stored
 * `props.level`, wherever a page is drawn: the reader (the class site's and
 * the app's, the MCP's page render), the editor, and the editor in a live
 * room. The stored value is never rewritten.
 *
 * Writes keep to a number from 1 to 6, but stored content can carry another
 * value (a push to the content repository). A whole number from 1 to 6
 * written loosely (`"2 "`, `"02"`) is that level; anything else is an H1.
 * Sections and steps read the level the same way, so a checkable or step
 * heading stored as `"2 "` behaves as the H2 it is drawn as.
 */
import { expect, test, type Page } from '@playwright/test';

import { mountEditor } from '../helpers/editorHarness.ts';
import { mountReader, siteIslandData } from '../helpers/readerHarness.ts';

const run = (text: string) => [{ type: 'text', text, styles: {} }];
const heading = (id: string, level: unknown, text: string, more: Record<string, unknown> = {}) => ({
  id,
  type: 'heading',
  props: { level, ...more },
  content: run(text),
  children: [],
});
const para = (id: string, text: string) => ({
  id,
  type: 'paragraph',
  props: {},
  content: run(text),
  children: [],
});

/** A level 1 and a level 2 heading to compare sizes with, and the heading under test. */
const documentWith = (level: unknown) => [
  heading('ref1', 1, 'A level 1 heading'),
  heading('ref2', 2, 'A level 2 heading'),
  para('p0', 'Before'),
  heading('odd', level, 'The heading'),
  para('p1', 'After'),
];

/** The heading's element and size, and the reference headings' sizes. */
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
      sizes: {
        H1: getComputedStyle(element('ref1')!).fontSize,
        H2: getComputedStyle(element('ref2')!).fontSize,
      } as Record<string, string>,
    };
  }, id);

const expectDrawnAs = async (page: Page, tag: 'H1' | 'H2') => {
  const { tag: actual, text, size, sizes } = await drawn(page, 'odd');
  expect(actual, 'its element').toBe(tag);
  expect(text).toBe('The heading');
  expect(size, `the size of the other ${tag}`).toBe(sizes[tag]);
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

const DRAWN_AS: Array<[unknown, 'H1' | 'H2']> = [
  ['2 ', 'H2'],
  ['02', 'H2'],
  [7, 'H1'],
  ['x', 'H1'],
  [0, 'H1'],
  [null, 'H1'],
  [[2], 'H1'],
];

for (const [level, tag] of DRAWN_AS) {
  test.describe(`a heading stored with level ${JSON.stringify(level)}`, () => {
    test(`is an ${tag} in the reader`, async ({ page }) => {
      const errors = pageErrors(page);
      await mountReader(page, documentWith(level));
      await expectDrawnAs(page, tag);
      expect(errors).toEqual([]);
    });

    for (const live of [false, true]) {
      test(`is an ${tag} in the editor${live ? ' in a live room' : ''}`, async ({ page }) => {
        const errors = pageErrors(page);
        await mountEditor(page, { live, blocks: documentWith(level) });
        await expectDrawnAs(page, tag);
        expect(errors).toEqual([]);
        if (live) {
          // Drawn, not rewritten: the live document still holds what was stored.
          const stored = await page.evaluate(
            () =>
              (
                window as unknown as {
                  __liveAttributes: (nodeName: string, attribute: string) => unknown[];
                }
              ).__liveAttributes('heading', 'level')[2]
          );
          // (A null attribute is not kept by the seed itself: none is stored.)
          expect(stored).toEqual(level === null ? undefined : level);
        }
      });
    }
  });
}

test('a live document that receives a level that is no tag name still draws the heading', async ({
  page,
}) => {
  const errors = pageErrors(page);
  await mountEditor(page, { live: true, blocks: documentWith(3) });
  // `ref1` is the first heading in the document: a peer's update gives it "2 ".
  await page.evaluate(() =>
    (
      window as unknown as {
        __remoteSetAttribute: (nodeName: string, attribute: string, value: unknown) => void;
      }
    ).__remoteSetAttribute('heading', 'level', '2 ')
  );
  await expect(page.locator('.bn-block[data-id="ref1"] h2')).toHaveText('A level 1 heading');
  // From H1 to H2: BlockNote animates the change of size, as for any level change.
  await expect
    .poll(async () => {
      const { size, sizes } = await drawn(page, 'ref1');
      return size === sizes.H2;
    })
    .toBe(true);
  expect(errors).toEqual([]);
});

/** Steps: an H1 step, two H2 steps (the second stored as `level`), an H1 step. */
const stepsWith = (level: unknown) => [
  heading('s1', 1, 'First', { step: true }),
  heading('a1', 2, 'First part', { step: true }),
  heading('a2', level, 'Second part', { step: true }),
  para('body', 'Body'),
  heading('s2', 1, 'Second', { step: true }),
];

/** Each step heading's drawn number: the text of the circle its block draws. */
const stepNumbers = (page: Page) =>
  page.evaluate(() => {
    const numbers: Record<string, string> = {};
    for (const id of ['s1', 'a1', 'a2', 's2']) {
      const outer = document.querySelector(`.bn-block-outer[data-id="${id}"]`);
      const found = outer
        ? [outer, ...outer.querySelectorAll(':scope > .bn-block, :scope > .bn-block *')]
            .map(element => getComputedStyle(element, '::before').content)
            .find(content => /\d/.test(content))
        : undefined;
      numbers[id] = found ?? '';
    }
    return numbers;
  });

for (const surface of ['reader', 'editor', 'live editor'] as const) {
  test(`a step heading stored as "2 " is numbered as an H2 step in the ${surface}`, async ({
    page,
  }) => {
    const mount = (blocks: unknown[]) =>
      surface === 'reader'
        ? mountReader(page, blocks)
        : mountEditor(page, { live: surface === 'live editor', blocks });
    await mount(stepsWith(2));
    const expected = await stepNumbers(page);
    expect(expected.a2, 'the second H2 step is numbered').toMatch(/2/);
    await mount(stepsWith('2 '));
    expect(await stepNumbers(page)).toEqual(expected);
  });
}

test('a checkable heading stored as "2 " ticks the section of an H2 in the reader', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const sectionDoc = (level: unknown) => [
    heading('a', level, 'Section', { checkable: true }),
    para('x', 'In it'),
    heading('sub', 3, 'Sub'),
    para('y', 'Still in it'),
    heading('b', 2, 'Next'),
    para('z', 'Not in it'),
  ];
  const faded = async (level: unknown) => {
    const blocks = sectionDoc(level);
    const data = siteIslandData(blocks);
    data.payload.readerSections = {
      ...data.payload.readerSections,
      signedIn: true,
      member: true,
      showChecks: true,
      checked: ['a'],
    };
    await mountReader(page, blocks, { data });
    return page.evaluate(() =>
      ['x', 'sub', 'y', 'b', 'z'].filter(
        id =>
          Number(
            getComputedStyle(document.querySelector(`.bn-block-outer[data-id="${id}"]`)!).opacity
          ) < 1
      )
    );
  };
  expect(await faded(2)).toEqual(['x', 'sub', 'y']);
  expect(await faded('2 ')).toEqual(['x', 'sub', 'y']);
});

for (const live of [false, true]) {
  test(`a heading stored as "2 " stays H2-sized as step and checkable are toggled${live ? ' (live room)' : ''}`, async ({
    page,
  }) => {
    const errors = pageErrors(page);
    await mountEditor(page, { live, blocks: documentWith('2 ') });
    const content = page.locator('.bn-block[data-id="odd"] > .bn-block-content');
    const isH2Sized = () =>
      expect
        .poll(async () => {
          const { tag, size, sizes } = await drawn(page, 'odd');
          return `${tag} ${size === sizes.H2 ? 'H2-sized' : size}`;
        })
        .toBe('H2 H2-sized');
    // Toggles `label` (", off" → ", on") from the heading's drag-handle menu.
    const toggle = async (label: string) => {
      await content.hover();
      await page.locator('.bn-side-menu button:has([data-test="dragHandle"])').click();
      await page.getByRole('menuitem', { name: `${label}, off` }).click();
      await page.keyboard.press('Escape');
    };
    await isH2Sized();
    await toggle('Step');
    await expect(content).toHaveAttribute('data-step', 'true');
    await isH2Sized();
    await toggle('Checkable section');
    await expect(content).toHaveAttribute('data-checkable', 'true');
    await isH2Sized();
    expect(errors).toEqual([]);
  });
}

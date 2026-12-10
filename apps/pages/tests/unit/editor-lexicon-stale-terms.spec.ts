/**
 * A save refused for a term mark (a term deleted since the page was opened):
 * the real page editor loads the class's whole list again (`all=1`), names
 * the words this save marks anew (against the save baseline, by the server's
 * own `addedTermMarks`) with a term that is not in it, and takes those marks
 * off only when the person confirms. An older mark naming a deleted term
 * stays, unless this save adds no such mark (or there is no baseline): then
 * every word marked with a term not in the list is named, so a refused save
 * always has a way out. An answer that is not the whole list (`complete`)
 * removes nothing. The API is mocked; the marks are read from the editor's
 * own document.
 */
import { expect, test, type Page } from '@playwright/test';

import { mountEditor } from '../helpers/editorHarness.ts';

const EFFECT = '0b6d7a52-3c1e-4d8f-9a2b-6f1e2d3c4b5a';
const GONE = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const ALSO_GONE = '8d2e3f4a-5b6c-4d7e-9f8a-0b1c2d3e4f5a';
const LATE = '9e3f4a5b-6c7d-4e8f-8a9b-1c2d3e4f5a6b';

const text = (t: string, styles: Record<string, unknown> = {}) => ({
  type: 'text',
  text: t,
  styles,
});

const card = (id: string, term: string) => ({
  id,
  term,
  aliases: [],
  definition: `What ${term} means.`,
  example: null,
  moduleTitle: null,
  moduleId: null,
  related: [],
});

const EFFECT_CARD = card(EFFECT, 'Effect');

const BLOCKS = [
  {
    id: 'p1',
    type: 'paragraph',
    props: {},
    content: [
      text('Wrap it in '),
      text('useEffect', { term: GONE }),
      text(' and keep each '),
      text('effect', { term: EFFECT }),
      text(' small.'),
    ],
    children: [],
  },
  {
    id: 'p2',
    type: 'paragraph',
    props: {},
    content: [text('A '), text('render', { term: ALSO_GONE }), text(' runs it again.')],
    children: [],
  },
];

/**
 * The document the last save held: the same words, without the marks this
 * visit added (`ids`).
 */
function savedWithout(blocks: typeof BLOCKS, ids: string[]) {
  return blocks.map(block => ({
    ...block,
    content: block.content.map(run =>
      ids.includes(run.styles.term as string) ? text(run.text) : run
    ),
  }));
}

/** This visit marked both deleted terms: the last save held neither. */
const SAVED = savedWithout(BLOCKS, [GONE, ALSO_GONE]);

/** The editor opened while every term still existed. */
const LEXICON = {
  terms: [EFFECT_CARD, card(GONE, 'useEffect'), card(ALSO_GONE, 'render')],
  canDefine: true,
};

type Run = { text: string; styles: Record<string, unknown> };

const content = (page: Page) =>
  page.evaluate(() => (window as unknown as { __content: () => unknown }).__content()) as Promise<
    { id: string; content?: Run[] }[]
  >;

/** Every run's text and term id, block by block. */
async function marks(page: Page) {
  return (await content(page)).map(block =>
    (block.content ?? []).map(run => [run.text, run.styles?.term ?? null])
  );
}

const recover = (page: Page, baseline: unknown = SAVED) =>
  page.evaluate(
    saved =>
      (
        window as unknown as { __recoverUnknownTerms: (b: unknown) => Promise<string> }
      ).__recoverUnknownTerms(saved),
    baseline
  );

/** The list the server answers; `complete: false` is a server that caps it (no flag). */
async function listAnswers(page: Page, terms: unknown[] | null, { complete = true } = {}) {
  const urls: string[] = [];
  await page.route('**/api/lexicon?**', route => {
    urls.push(route.request().url());
    if (!terms) return route.fulfill({ status: 500, json: { error: 'Something went wrong.' } });
    return route.fulfill({ json: complete ? { terms, complete: true } : { terms } });
  });
  return urls;
}

const dialog = (page: Page) => page.getByRole('dialog');

test('the deleted terms are named; one click unmarks them and keeps the words', async ({
  page,
}) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  const urls = await listAnswers(page, [EFFECT_CARD]);
  const before = await marks(page);

  const outcome = recover(page);
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toHaveAccessibleName('Some marked words name a deleted term');
  await expect(dialog(page)).toContainText(
    '“useEffect” and “render” are marked as a term that is no longer in this class’s lexicon'
  );
  await expect(dialog(page)).toContainText('The words stay on the page.');
  // The whole list was asked for.
  expect(urls).toHaveLength(1);
  const url = new URL(urls[0]);
  expect(url.searchParams.get('all')).toBe('1');
  expect(url.searchParams.get('pageId')).toBe('page-1');
  expect(url.searchParams.has('q')).toBe(false);
  // The list replaced the loaded terms: the deleted ones no longer draw as terms.
  await expect(page.locator(`.bn-editor span.lx-term[data-term-id="${GONE}"]`)).not.toHaveAttribute(
    'data-lx-defined'
  );
  await expect(
    page.locator(`.bn-editor span.lx-term[data-term-id="${EFFECT}"][data-lx-defined]`)
  ).toHaveText('effect');
  // Nothing changes before the person says so.
  expect(await marks(page)).toEqual(before);

  await dialog(page).getByRole('button', { name: 'Remove marks and save' }).click();
  expect(await outcome).toBe('removed');
  await expect(dialog(page)).toHaveCount(0);
  const after = (await marks(page)).map(block => block.filter(([t]) => t !== ''));
  // The words stay; only the deleted terms' marks are gone, the live term's kept.
  expect(after.map(block => block.map(([t]) => t).join(''))).toEqual([
    'Wrap it in useEffect and keep each effect small.',
    'A render runs it again.',
  ]);
  expect(after.flat().filter(([, id]) => id !== null)).toEqual([['effect', EFFECT]]);
});

test('one word: the dialog speaks of one mark', async ({ page }) => {
  await mountEditor(page, { blocks: [BLOCKS[0]], lexicon: LEXICON });
  await listAnswers(page, [EFFECT_CARD]);
  const outcome = recover(page);
  await expect(dialog(page)).toHaveAccessibleName('A marked word names a deleted term');
  await expect(dialog(page)).toContainText('“useEffect” is marked as a term');
  await dialog(page).getByRole('button', { name: 'Remove mark and save' }).click();
  expect(await outcome).toBe('removed');
});

test('"Not now" leaves every mark as it was', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await listAnswers(page, [EFFECT_CARD]);
  const before = await marks(page);
  const outcome = recover(page);
  await dialog(page).getByRole('button', { name: 'Not now' }).click();
  expect(await outcome).toBe('declined');
  expect(await marks(page)).toEqual(before);
});

test('when the list cannot be loaded nothing is asked and nothing is removed', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await listAnswers(page, null);
  const before = await marks(page);
  expect(await recover(page)).toBe('unavailable');
  await expect(dialog(page)).toHaveCount(0);
  expect(await marks(page)).toEqual(before);
  // The terms already loaded still draw.
  await expect(
    page.locator(`.bn-editor span.lx-term[data-term-id="${GONE}"][data-lx-defined]`)
  ).toHaveText('useEffect');
});

test('a term far down a long list is not taken for a deleted one', async ({ page }) => {
  const blocks = [
    {
      id: 'p1',
      type: 'paragraph',
      props: {},
      content: [text('A '), text('zebra', { term: LATE }), text(' term.')],
      children: [],
    },
  ];
  // Sixty terms, the marked one after the first fifty, A to Z.
  const many = Array.from({ length: 59 }, (_, i) =>
    card(
      `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      `Term ${String(i).padStart(2, '0')}`
    )
  );
  await mountEditor(page, { blocks, lexicon: { terms: [], canDefine: true } });
  await listAnswers(page, [...many, card(LATE, 'Zebra')]);
  const before = await marks(page);
  expect(await recover(page)).toBe('unavailable');
  await expect(dialog(page)).toHaveCount(0);
  expect(await marks(page)).toEqual(before);
});

test('an older mark naming a deleted term stays: only the marks this save adds are named', async ({
  page,
}) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await listAnswers(page, [EFFECT_CARD]);
  // The last save already held "useEffect"'s mark; this visit marked "render".
  const outcome = recover(page, savedWithout(BLOCKS, [ALSO_GONE]));
  await expect(dialog(page)).toHaveAccessibleName('A marked word names a deleted term');
  await expect(dialog(page)).toContainText('“render” is marked as a term');
  await expect(dialog(page)).not.toContainText('useEffect');
  await dialog(page).getByRole('button', { name: 'Remove mark and save' }).click();
  expect(await outcome).toBe('removed');
  const after = (await marks(page)).flat().filter(([t, id]) => t !== '' && id !== null);
  expect(after).toEqual([
    ['useEffect', GONE],
    ['effect', EFFECT],
  ]);
});

test('every dangling mark already in the last save (a merge brought one back): all of them are named', async ({
  page,
}) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await listAnswers(page, [EFFECT_CARD]);
  const before = await marks(page);
  const outcome = recover(page, BLOCKS);
  await expect(dialog(page)).toHaveAccessibleName('Some marked words name a deleted term');
  await expect(dialog(page)).toContainText(
    '“useEffect” and “render” are marked as a term that is no longer in this class’s lexicon'
  );
  // Nothing changes before the person says so.
  expect(await marks(page)).toEqual(before);
  await dialog(page).getByRole('button', { name: 'Remove marks and save' }).click();
  expect(await outcome).toBe('removed');
  const after = (await marks(page)).flat().filter(([t, id]) => t !== '' && id !== null);
  expect(after).toEqual([['effect', EFFECT]]);
});

test('every mark names a term in the list: nothing is asked', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await listAnswers(page, LEXICON.terms);
  const before = await marks(page);
  expect(await recover(page)).toBe('unavailable');
  await expect(dialog(page)).toHaveCount(0);
  expect(await marks(page)).toEqual(before);
});

test('an answer that is not the whole list removes nothing; its terms are added', async ({
  page,
}) => {
  const NEW = '5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d';
  await mountEditor(page, {
    blocks: [
      ...BLOCKS,
      {
        id: 'p3',
        type: 'paragraph',
        props: {},
        content: [text('A '), text('hook', { term: NEW }), text('.')],
        children: [],
      },
    ],
    lexicon: LEXICON,
  });
  // A server that caps the list and says nothing of `complete`.
  await listAnswers(page, [EFFECT_CARD, card(NEW, 'Hook')], { complete: false });
  const before = await marks(page);
  expect(await recover(page)).toBe('unavailable');
  await expect(dialog(page)).toHaveCount(0);
  expect(await marks(page)).toEqual(before);
  // Nothing dropped: the loaded terms still draw, and the answer's term too.
  await expect(
    page.locator(`.bn-editor span.lx-term[data-term-id="${GONE}"][data-lx-defined]`)
  ).toHaveText('useEffect');
  await expect(
    page.locator(`.bn-editor span.lx-term[data-term-id="${NEW}"][data-lx-defined]`)
  ).toHaveText('hook');
});

test('no save baseline yet: every dangling mark is named', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  const urls = await listAnswers(page, [EFFECT_CARD]);
  const outcome = recover(page, null);
  await expect(dialog(page)).toContainText('“useEffect” and “render” are marked as a term');
  expect(urls).toHaveLength(1);
  await dialog(page).getByRole('button', { name: 'Not now' }).click();
  expect(await outcome).toBe('declined');
});

test('an editor who may not define terms asks nothing and loads nothing', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: { ...LEXICON, canDefine: false } });
  const urls = await listAnswers(page, [EFFECT_CARD]);
  expect(await recover(page)).toBe('unavailable');
  await expect(dialog(page)).toHaveCount(0);
  expect(urls).toHaveLength(0);
});

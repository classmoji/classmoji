/**
 * Defining lexicon terms in the real page editor, in the git editor and in the
 * live (collab) editor: Define in the formatting toolbar for selected text
 * (never in a code block), the panel's search, "Add as another name",
 * "New term" with its offer to mark the term's other mentions, and the menu
 * on a marked term ("Edit definition", "Remove mark"). The API is mocked;
 * the marks are read from the editor's own document.
 */
import { expect, test, type Page } from '@playwright/test';

import { mountEditor } from '../helpers/editorHarness.ts';

const EFFECT = '0b6d7a52-3c1e-4d8f-9a2b-6f1e2d3c4b5a';
const RENDER = '2f8a6c14-9b3d-4e7a-8c1f-5d6e7f8a9b0c';

const text = (t: string, styles: Record<string, unknown> = {}) => ({ type: 'text', text: t, styles });

const BLOCKS = [
  {
    id: 'p1',
    type: 'paragraph',
    props: {},
    content: [
      text('Wrap it in '),
      text('useEffect'),
      text(' and keep each effect small. A render runs it again.'),
    ],
    children: [],
  },
  {
    id: 'p2',
    type: 'paragraph',
    props: {},
    content: [text('Every render reads the state. One more render here.')],
    children: [],
  },
  {
    id: 'code',
    type: 'codeBlock',
    props: { language: 'javascript' },
    content: [text('render(effect)')],
    children: [],
  },
];

const EFFECT_CARD = {
  id: EFFECT,
  term: 'Effect',
  aliases: ['side effect'],
  definition: 'Code that runs after a render to sync with something outside React.',
  example: null,
  moduleTitle: null,
  related: [],
};

const LEXICON = { terms: [EFFECT_CARD], canDefine: true };

/** The editor's document, as the page route would save it. */
const content = (page: Page) =>
  page.evaluate(() => (window as unknown as { __content: () => unknown }).__content()) as Promise<
    { id: string; content?: { text: string; styles: Record<string, unknown> }[] }[]
  >;

/** The runs of block `id` marked as term `termId`. */
async function termRuns(page: Page, id: string, termId: string) {
  const block = (await content(page)).find(b => b.id === id);
  return (block?.content ?? []).filter(run => run.styles?.term === termId).map(run => run.text);
}

/** Double click `word` (its `nth` appearance) and wait until it is the selection. */
async function select(page: Page, word: string, nth = 0) {
  const point = await page.evaluate(
    ({ word, nth }) => {
      const nodes = [...document.querySelectorAll('.bn-editor .bn-inline-content')].flatMap(el => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const found: Text[] = [];
        while (walker.nextNode()) found.push(walker.currentNode as Text);
        return found;
      });
      let seen = 0;
      for (const node of nodes) {
        let index = node.data.indexOf(word);
        while (index >= 0) {
          if (seen === nth) {
            const range = document.createRange();
            range.setStart(node, index);
            range.setEnd(node, index + word.length);
            const rect = range.getBoundingClientRect();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          }
          seen += 1;
          index = node.data.indexOf(word, index + 1);
        }
      }
      throw new Error(`no "${word}" #${nth}`);
    },
    { word, nth }
  );
  await page.mouse.dblclick(point.x, point.y);
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(word);
}

const defineButton = (page: Page) => page.locator('.bn-toolbar .lx-define-button');
const panel = (page: Page) => page.locator('.lx-pop');

async function mockApi(page: Page, created: Record<string, unknown> | null = null) {
  const posts: Record<string, unknown>[] = [];
  await page.route('**/api/lexicon?**', route =>
    route.fulfill({ json: { terms: [EFFECT_CARD] } })
  );
  await page.route('**/api/lexicon', async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    posts.push(body);
    if (body.intent === 'create') {
      return route.fulfill({
        json: {
          term: {
            id: RENDER,
            term: body.term,
            aliases: body.aliases ?? [],
            definition: body.definition,
            example: body.example ?? null,
            moduleTitle: null,
            related: [],
            ...(created ?? {}),
          },
        },
      });
    }
    return route.fulfill({
      json: { term: { ...EFFECT_CARD, aliases: body.aliases ?? EFFECT_CARD.aliases } },
    });
  });
  return posts;
}

for (const live of [false, true]) {
  const mode = live ? 'live editor' : 'git editor';

  test(`${mode}: Define marks the selection as an existing term`, async ({ page }) => {
    await mountEditor(page, { live, blocks: BLOCKS, lexicon: LEXICON });
    await mockApi(page);
    await select(page, 'effect');
    await expect(defineButton(page)).toBeVisible();
    await defineButton(page).click();
    await expect(panel(page)).toBeVisible();
    // The search starts on the selection; the term matching it comes first.
    await expect(panel(page).getByRole('combobox')).toHaveValue('effect');
    const option = panel(page).getByRole('option', { name: /^Effect/ });
    await expect(option).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(panel(page)).toHaveCount(0);
    await expect.poll(() => termRuns(page, 'p1', EFFECT)).toEqual(['effect']);
    // The editor draws it underlined (the term resolves).
    await expect(
      page.locator(`.bn-editor span.lx-term[data-term-id="${EFFECT}"][data-lx-defined]`)
    ).toHaveText('effect');
  });

  test(`${mode}: a new term marks the selection, then its other mentions on request`, async ({
    page,
  }) => {
    await mountEditor(page, { live, blocks: BLOCKS, lexicon: LEXICON });
    const posts = await mockApi(page);
    await select(page, 'render');
    await defineButton(page).click();
    // Two more plain mentions on the page (the code block's is not one).
    await expect(panel(page)).toContainText('You can then mark its 2 other mentions');
    await panel(page).getByRole('option', { name: /New term “render”/ }).click();
    const form = panel(page).locator('form');
    await expect(form.getByLabel('Term')).toHaveValue('render');
    // The definition is required.
    await form.getByRole('button', { name: 'Save term' }).click();
    await expect(form.getByRole('alert')).toHaveText('Write a definition.');
    await form.getByLabel('Definition').fill('One run of a component function.');
    await form.getByLabel('Example (optional)').fill('<App />');
    await form.getByRole('button', { name: 'Save term' }).click();

    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({
      pageId: 'page-1',
      intent: 'create',
      term: 'render',
      definition: 'One run of a component function.',
      aliases: [],
      example: '<App />',
    });
    await expect.poll(() => termRuns(page, 'p1', RENDER)).toEqual(['render']);

    // The offer, in the app's own dialog.
    const dialog = page.getByRole('dialog', { name: 'Mark the other mentions?' });
    await expect(dialog).toContainText('appears 2 more times');
    await dialog.getByRole('button', { name: 'Mark 2' }).click();
    await expect.poll(() => termRuns(page, 'p2', RENDER)).toEqual(['render', 'render']);
    // Code is never marked.
    expect(await termRuns(page, 'code', RENDER)).toEqual([]);
  });

  test(`${mode}: a marked term's menu edits its definition and removes the mark`, async ({
    page,
  }) => {
    const blocks = [
      {
        id: 'p1',
        type: 'paragraph',
        props: {},
        content: [text('Keep each '), text('effect', { term: EFFECT }), text(' small.')],
        children: [],
      },
    ];
    await mountEditor(page, { live, blocks, lexicon: LEXICON });
    const posts = await mockApi(page);
    const term = page.locator(`.bn-editor span.lx-term[data-term-id="${EFFECT}"]`);
    const box = await term.boundingBox();
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    const menu = page.getByRole('toolbar', { name: 'Term' });
    await expect(menu).toContainText('Effect');

    await menu.getByRole('button', { name: 'Edit definition' }).click();
    const form = panel(page).locator('form');
    await expect(form.getByLabel('Definition')).toHaveValue(EFFECT_CARD.definition);
    await form.getByLabel('Other names (comma-separated)').fill('side effect, useEffect');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({
      pageId: 'page-1',
      intent: 'update',
      term_id: EFFECT,
      aliases: ['side effect', 'useEffect'],
    });
    await expect(panel(page)).toHaveCount(0);

    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await menu.getByRole('button', { name: 'Remove mark' }).click();
    await expect.poll(() => termRuns(page, 'p1', EFFECT)).toEqual([]);
    expect(JSON.stringify(await content(page))).toContain('effect');
  });
}

test('"Add as another name" saves the name and marks it', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  const posts = await mockApi(page);
  await select(page, 'useEffect');
  await defineButton(page).click();
  // Nothing matches "useEffect" yet: search for the term to add it to.
  await panel(page).getByRole('combobox').fill('eff');
  await panel(page)
    .getByRole('option', { name: /Add “useEffect” as another name for Effect/ })
    .click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toEqual({
    pageId: 'page-1',
    intent: 'update',
    term_id: EFFECT,
    aliases: ['side effect', 'useEffect'],
  });
  await expect.poll(() => termRuns(page, 'p1', EFFECT)).toEqual(['useEffect']);
});

test('the keyboard: a selection made with Shift+Arrow, then the shortcut, marks it', async ({
  page,
}) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await mockApi(page);
  // Put the cursor just before the first lowercase "effect", then select it by keyboard.
  await select(page, 'effect');
  await page.keyboard.press('ArrowLeft');
  for (let i = 0; i < 'effect'.length; i += 1) await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('effect');
  // ProseMirror reads a keyboard-made selection a moment after the keys:
  // Playwright's keys come faster than anyone types.
  await page.waitForTimeout(150);
  await page.keyboard.press('ControlOrMeta+Shift+KeyD');
  await expect(panel(page).getByRole('combobox')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => termRuns(page, 'p1', EFFECT)).toEqual(['effect']);
  // Back in the editor, typing goes on after the term.
  await expect(page.locator('.bn-editor[contenteditable="true"]')).toBeFocused();
});

test('the keyboard: the shortcut on a marked term opens it; Remove mark by Tab and Enter', async ({
  page,
}) => {
  const blocks = [
    {
      id: 'p1',
      type: 'paragraph',
      props: {},
      content: [text('Keep each '), text('effect', { term: EFFECT }), text(' small.')],
      children: [],
    },
  ];
  await mountEditor(page, { blocks, lexicon: LEXICON });
  const term = page.locator(`.bn-editor span.lx-term[data-term-id="${EFFECT}"]`);
  const box = (await term.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  // The cursor is in the term once its menu shows.
  await expect(page.getByRole('toolbar', { name: 'Term' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Shift+KeyD');
  await expect(panel(page)).toContainText('Marked as');
  await expect(panel(page)).toContainText('Effect');
  const remove = panel(page).getByRole('button', { name: 'Remove mark' });
  for (let i = 0; i < 4 && !(await remove.evaluate(el => el === document.activeElement)); i += 1) {
    await page.keyboard.press('Shift+Tab');
  }
  await expect(remove).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => termRuns(page, 'p1', EFFECT)).toEqual([]);
});

test('at 390px the panel and the term menu stay inside the screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const blocks = [
    {
      id: 'p1',
      type: 'paragraph',
      props: {},
      content: [text('Keep each one small and then mark this '), text('effect', { term: EFFECT })],
      children: [],
    },
    ...BLOCKS,
  ];
  await mountEditor(page, { blocks, lexicon: LEXICON });
  // The harness's article is 700px wide; a phone's page is as wide as the screen.
  await page.addStyleTag({ content: '.site-article { width: auto !important; padding: 16px !important; }' });
  // Inside the page's first 390px, in page coordinates (BlockNote's own
  // formatting toolbar is wider than a phone and may scroll the page).
  const inViewport = async (selector: string) => {
    const box = (await page.locator(selector).boundingBox())!;
    const x = box.x + (await page.evaluate(() => window.scrollX));
    return x >= 0 && x + box.width <= 390;
  };
  const noScroll = () =>
    page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  expect(await noScroll()).toBe(true);

  const term = page.locator(`.bn-editor span.lx-term[data-term-id="${EFFECT}"]`);
  const box = (await term.boundingBox())!;
  await page.mouse.click(box.x + box.width - 3, box.y + box.height / 2);
  await expect(page.getByRole('toolbar', { name: 'Term' })).toBeVisible();
  expect(await inViewport('.lx-term-menu')).toBe(true);
  expect(await noScroll()).toBe(true);

  // A word at the end of a line, the panel open on it.
  await page.keyboard.press('Escape');
  await select(page, 'again');
  // (BlockNote's own formatting toolbar is wider than a phone: not checked here.)
  await defineButton(page).click();
  await expect(panel(page)).toBeVisible();
  await page.waitForTimeout(200);
  expect(await inViewport('.lx-pop')).toBe(true);
});

test('words that already name a term are never offered as another name', async ({ page }) => {
  const SCOPE = { ...EFFECT_CARD, id: RENDER, term: 'render', aliases: [], definition: 'One run.' };
  await mountEditor(page, { blocks: BLOCKS, lexicon: { terms: [EFFECT_CARD, SCOPE], canDefine: true } });
  await select(page, 'render');
  await defineButton(page).click();
  await panel(page).getByRole('combobox').fill('eff');
  await expect(panel(page).getByRole('option', { name: /^Effect/ })).toBeVisible();
  await expect(panel(page).getByRole('option', { name: /as another name/ })).toHaveCount(0);
});

test('an error from the server is shown in the panel, and nothing is marked', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await page.route('**/api/lexicon', route =>
    route.fulfill({
      status: 409,
      json: { error: 'This class already has a term called “render”.', code: 'DUPLICATE_TERM' },
    })
  );
  await select(page, 'render');
  await defineButton(page).click();
  await panel(page).getByRole('option', { name: /New term/ }).click();
  await panel(page).getByLabel('Definition').fill('One run.');
  await panel(page).getByRole('button', { name: 'Save term' }).click();
  await expect(panel(page).getByRole('alert')).toHaveText(
    'This class already has a term called “render”.'
  );
  expect(await termRuns(page, 'p1', RENDER)).toEqual([]);
});

test('no Define in a code block, and none without the right to define', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await select(page, 'effect', 1);
  // The second "effect" is the code block's.
  await page.waitForTimeout(300);
  await expect(defineButton(page)).toHaveCount(0);

  await mountEditor(page, { blocks: BLOCKS, lexicon: { ...LEXICON, canDefine: false } });
  await select(page, 'render');
  await expect(page.locator('.bn-toolbar')).toBeVisible();
  await expect(defineButton(page)).toHaveCount(0);
});

test('a term whose id the class does not have is plain in the editor', async ({ page }) => {
  const blocks = [
    {
      id: 'p1',
      type: 'paragraph',
      props: {},
      content: [text('A '), text('stray', { term: RENDER }), text(' mark.')],
      children: [],
    },
  ];
  await mountEditor(page, { blocks, lexicon: LEXICON });
  const span = page.locator(`.bn-editor span.lx-term[data-term-id="${RENDER}"]`);
  await expect(span).toHaveText('stray');
  await expect(span).not.toHaveAttribute('data-lx-defined', '');
  expect(await span.evaluate(el => getComputedStyle(el).textDecorationLine)).toBe('none');
});

// --- paste ------------------------------------------------------------------

/** Paste `data` (format → string) where the selection is, as a browser does. */
async function paste(page: Page, data: Record<string, string>) {
  await page.evaluate(entries => {
    const dom = document.querySelector('.bn-editor') as HTMLElement;
    const transfer = new DataTransfer();
    for (const [format, value] of Object.entries(entries)) transfer.setData(format, value);
    dom.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true })
    );
  }, data);
}

/** What the editor puts on the clipboard for the current selection. */
async function copySelection(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const dom = document.querySelector('.bn-editor') as HTMLElement;
    const transfer = new DataTransfer();
    dom.dispatchEvent(
      new ClipboardEvent('copy', { clipboardData: transfer, bubbles: true, cancelable: true })
    );
    return Object.fromEntries(transfer.types.map(type => [type, transfer.getData(type)]));
  });
}

/** Every text run of the document with its term (or null), in order. */
async function runs(page: Page) {
  const blocks = await content(page);
  return blocks.flatMap(block =>
    (block.content ?? []).map(run => [run.text, (run.styles?.term as string) ?? null] as const)
  );
}

const FOREIGN = '7c1e0d2a-5b4f-4e3a-9d8c-1a2b3c4d5e6f';
const PASTE_BLOCKS = [
  { id: 'p1', type: 'paragraph', props: {}, content: [text('Keep each '), text('effect', { term: EFFECT }), text(' small.')], children: [] },
  { id: 'p2', type: 'paragraph', props: {}, content: [text('Paste here:')], children: [] },
];
const span = (id: string, word: string) => `<span class="lx-term" data-term-id="${id}">${word}</span>`;

/** The caret at the end of "Paste here:", once ProseMirror has it. */
async function caretAtEnd(page: Page) {
  const target = page.locator('.bn-editor').getByText('Paste here:');
  await target.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' ');
}

/** The run holding `word`, and its term. */
async function runOf(page: Page, word: string) {
  await expect.poll(async () => (await runs(page)).some(([t]) => t.includes(word))).toBe(true);
  return (await runs(page)).find(([t]) => t.includes(word))!;
}

for (const live of [false, true]) {
  const mode = live ? 'live editor' : 'git editor';

  test(`${mode}: paste keeps a term of this class and drops any other id, on the HTML path`, async ({
    page,
  }) => {
    await mountEditor(page, { live, blocks: PASTE_BLOCKS, lexicon: LEXICON });
    await caretAtEnd(page);
    const cases: Array<[string, string, string | null]> = [
      // The class's own term: kept.
      [span(EFFECT, 'mine'), 'mine', EFFECT],
      // Another class's id (a real-looking uuid this editor has not loaded): text only.
      [span(FOREIGN, 'theirs'), 'theirs', null],
      // An id that is no term at all: text only.
      [span('not-a-term', 'junk'), 'junk', null],
      // HTML from outside in the same shape, wrapped as a browser copies it: kept only if loaded.
      [
        `<meta charset="utf-8"><b style="font-weight:normal"><span class="lx-term other" style="color:red" data-term-id="${EFFECT}">outside</span></b>`,
        'outside',
        EFFECT,
      ],
      [
        `<html><body><!--StartFragment--><span class="lx-term" data-term-id="${FOREIGN}">outsider</span><!--EndFragment--></body></html>`,
        'outsider',
        null,
      ],
    ];
    for (const [html, word, kept] of cases) {
      await paste(page, { 'text/html': html, 'text/plain': word });
      const [runText, id] = await runOf(page, word);
      expect(id, word).toBe(kept);
      // A kept term is its own run; a dropped one is plain text in the line.
      if (kept) expect(runText, word).toBe(word);
      await page.keyboard.type(' ');
    }
    // Nothing on the page names an id this class does not have.
    expect((await runs(page)).filter(([, id]) => id !== null && id !== EFFECT)).toEqual([]);
  });

  test(`${mode}: paste on BlockNote's own path keeps a term of this class, drops another id`, async ({
    page,
  }) => {
    await mountEditor(page, { live, blocks: PASTE_BLOCKS, lexicon: LEXICON });
    // Copy the marked word inside the editor: BlockNote's internal format.
    await select(page, 'effect');
    await page.waitForTimeout(150);
    const copied = await copySelection(page);
    expect(Object.keys(copied)).toContain('blocknote/html');
    expect(copied['blocknote/html']).toContain(EFFECT);

    await caretAtEnd(page);
    await paste(page, copied);
    await expect.poll(async () => (await runs(page)).filter(([, id]) => id === EFFECT).length).toBe(2);

    // The same clipboard with the id swapped for one this class does not have.
    const swapped = Object.fromEntries(
      Object.entries(copied).map(([format, value]) => [format, value.split(EFFECT).join(FOREIGN)])
    );
    await page.keyboard.type(' ');
    await paste(page, swapped);
    await expect.poll(async () => (await runs(page)).map(([t]) => t).join('')).toMatch(/effect effect$/);
    const all = await runs(page);
    expect(all.filter(([, id]) => id === FOREIGN)).toEqual([]);
    expect(all.filter(([, id]) => id === EFFECT)).toHaveLength(2);
  });
}

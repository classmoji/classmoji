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

const text = (t: string, styles: Record<string, unknown> = {}) => ({
  type: 'text',
  text: t,
  styles,
});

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
  moduleId: null,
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
  await page.route('**/api/lexicon?**', route => route.fulfill({ json: { terms: [EFFECT_CARD] } }));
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
            moduleId: null,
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
    await expect(panel(page)).toContainText('You can then mark 2 other mentions of “render”');
    await panel(page)
      .getByRole('option', { name: /New term “render”/ })
      .click();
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
      related_ids: [],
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
    // The other names are chips: typed, then Enter.
    await expect(form.getByRole('button', { name: 'Remove “side effect”' })).toBeVisible();
    await form.getByRole('textbox', { name: 'Other names' }).fill('useEffect');
    await page.keyboard.press('Enter');
    await expect(form.getByRole('button', { name: 'Remove “useEffect”' })).toBeVisible();
    await form.getByRole('button', { name: 'Save', exact: true }).click();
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
  await page.addStyleTag({
    content: '.site-article { width: auto !important; padding: 16px !important; }',
  });
  // Inside the page's first 390px, in page coordinates (BlockNote's own
  // formatting toolbar is wider than a phone and may scroll the page).
  const inViewport = async (selector: string) => {
    const box = (await page.locator(selector).boundingBox())!;
    const x = box.x + (await page.evaluate(() => window.scrollX));
    return x >= 0 && x + box.width <= 390;
  };
  const noScroll = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth
    );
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
  await mountEditor(page, {
    blocks: BLOCKS,
    lexicon: { terms: [EFFECT_CARD, SCOPE], canDefine: true },
  });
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
  await panel(page)
    .getByRole('option', { name: /New term/ })
    .click();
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
  {
    id: 'p1',
    type: 'paragraph',
    props: {},
    content: [text('Keep each '), text('effect', { term: EFFECT }), text(' small.')],
    children: [],
  },
  { id: 'p2', type: 'paragraph', props: {}, content: [text('Paste here:')], children: [] },
];
const span = (id: string, word: string) =>
  `<span class="lx-term" data-term-id="${id}">${word}</span>`;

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
    await expect
      .poll(async () => (await runs(page)).filter(([, id]) => id === EFFECT).length)
      .toBe(2);

    // The same clipboard with the id swapped for one this class does not have.
    const swapped = Object.fromEntries(
      Object.entries(copied).map(([format, value]) => [format, value.split(EFFECT).join(FOREIGN)])
    );
    await page.keyboard.type(' ');
    await paste(page, swapped);
    await expect
      .poll(async () => (await runs(page)).map(([t]) => t).join(''))
      .toMatch(/effect effect$/);
    const all = await runs(page);
    expect(all.filter(([, id]) => id === FOREIGN)).toEqual([]);
    expect(all.filter(([, id]) => id === EFFECT)).toHaveLength(2);
  });
}

// A term id the editor has not loaded (a live peer's or an MCP client's new
// term, or every term when the loader's list is empty) that the page holds.
const UNLOADED_BLOCKS = [
  {
    id: 'p1',
    type: 'paragraph',
    props: {},
    content: [text('Keep each '), text('effect', { term: RENDER }), text(' small.')],
    children: [],
  },
  { id: 'p2', type: 'paragraph', props: {}, content: [text('Paste here:')], children: [] },
];

for (const live of [false, true]) {
  const mode = live ? 'live editor' : 'git editor';

  test(`${mode}: cut and paste inside the page keeps a term the editor has not loaded`, async ({
    page,
  }) => {
    await mountEditor(page, { live, blocks: UNLOADED_BLOCKS, lexicon: LEXICON });
    await select(page, 'effect');
    await page.waitForTimeout(150);
    const copied = await copySelection(page);
    expect(copied['blocknote/html']).toContain(RENDER);
    // Cut: the mark leaves the document before the paste brings it back.
    await page.keyboard.press('Backspace');
    await expect.poll(async () => (await runs(page)).filter(([, id]) => id === RENDER)).toEqual([]);
    await caretAtEnd(page);
    await paste(page, copied);
    await expect
      .poll(async () => (await runs(page)).filter(([, id]) => id === RENDER).map(([t]) => t))
      .toEqual(['effect']);

    // The same clipboard naming an id this page never held: text only.
    await page.keyboard.type(' ');
    await paste(page, {
      ...copied,
      'blocknote/html': copied['blocknote/html'].split(RENDER).join(FOREIGN),
      ...(copied['text/html']
        ? { 'text/html': copied['text/html'].split(RENDER).join(FOREIGN) }
        : {}),
    });
    await expect
      .poll(async () => (await runs(page)).map(([t]) => t).join(''))
      .toMatch(/effect effect$/);
    expect((await runs(page)).filter(([, id]) => id === FOREIGN)).toEqual([]);
  });

  test(`${mode}: dragging a block keeps a term the editor has not loaded`, async ({ page }) => {
    await mountEditor(page, { live, blocks: UNLOADED_BLOCKS, lexicon: LEXICON });
    const first = page.locator('.bn-block-outer[data-id="p1"]');
    const target = page.locator('.bn-block-outer[data-id="p2"]');
    await first.hover();
    const handle = page.locator('.bn-side-menu button:has([data-test="dragHandle"])');
    await expect(handle).toBeVisible();
    const from = (await handle.boundingBox())!;
    const to = (await target.boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 40, to.y + to.height - 2, { steps: 8 });
    await page.mouse.up();
    // The block moved below "Paste here:" with its mark.
    await expect
      .poll(async () =>
        (await content(page)).map(block => block.id).filter(id => id === 'p1' || id === 'p2')
      )
      .toEqual(['p2', 'p1']);
    expect(await termRuns(page, 'p1', RENDER)).toEqual(['effect']);
  });
}

// --- the form, the panel's keys and its copy ---------------------------------

const MODULES = [
  { id: 'm-hooks', title: 'Hooks' },
  { id: 'm-state', title: 'State' },
];

test('a new term takes other names as chips and a module', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: { ...LEXICON, modules: MODULES } });
  const posts = await mockApi(page);
  await select(page, 'render');
  await defineButton(page).click();
  await panel(page)
    .getByRole('option', { name: /New term “render”/ })
    .click();
  const form = panel(page).locator('form');
  const names = form.getByRole('textbox', { name: 'Other names' });
  // Enter and a comma each add a chip; Backspace in the empty box takes the last off.
  await names.fill('rerender');
  await names.press('Enter');
  await names.pressSequentially('paint,');
  await names.pressSequentially('commit');
  await names.press('Enter');
  await expect(form.getByRole('button', { name: /^Remove/ })).toHaveCount(3);
  await names.press('Backspace');
  await expect(form.getByRole('button', { name: 'Remove “commit”' })).toHaveCount(0);
  await form.getByRole('button', { name: 'Remove “paint”' }).click();
  await expect(names).toBeFocused();
  // A name left in the box is kept on Save.
  await names.fill('draw');
  await form.getByLabel('Module').selectOption({ label: 'State' });
  await form.getByLabel('Definition').fill('One run of a component function.');
  await form.getByRole('button', { name: 'Save term' }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toEqual({
    pageId: 'page-1',
    intent: 'create',
    term: 'render',
    definition: 'One run of a component function.',
    aliases: ['rerender', 'draw'],
    example: null,
    module_id: 'm-state',
    related_ids: [],
  });
});

test('editing a term shows its module and sends a module only when it changes', async ({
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
  const card = { ...EFFECT_CARD, moduleTitle: 'Hooks', moduleId: 'm-hooks' };
  await mountEditor(page, {
    blocks,
    lexicon: { terms: [card], canDefine: true, modules: MODULES },
  });
  const posts: Record<string, unknown>[] = [];
  await page.route('**/api/lexicon?**', route => route.fulfill({ json: { terms: [card] } }));
  await page.route('**/api/lexicon', route => {
    posts.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { term: card } });
  });
  const term = page.locator(`.bn-editor span.lx-term[data-term-id="${EFFECT}"]`);
  const box = (await term.boundingBox())!;
  const openEdit = async () => {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page
      .getByRole('toolbar', { name: 'Term' })
      .getByRole('button', { name: 'Edit definition' })
      .click();
  };
  await openEdit();
  const form = panel(page).locator('form');
  await expect(form.getByLabel('Module')).toHaveValue('m-hooks');
  await form.getByLabel('Definition').fill('Code that runs after a render.');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toEqual({
    pageId: 'page-1',
    intent: 'update',
    term_id: EFFECT,
    definition: 'Code that runs after a render.',
  });

  await openEdit();
  await form.getByLabel('Module').selectOption({ label: 'None' });
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).toMatchObject({ intent: 'update', term_id: EFFECT, module_id: null });
});

test('Esc in the form goes back to the search; Esc in the search closes the panel', async ({
  page,
}) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await mockApi(page);
  await select(page, 'render');
  await defineButton(page).click();
  await panel(page)
    .getByRole('option', { name: /New term/ })
    .click();
  await expect(panel(page).locator('form')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel(page).locator('form')).toHaveCount(0);
  await expect(panel(page).getByRole('combobox')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
});

test('picking an existing term offers its other mentions, counted as the hint counts them', async ({
  page,
}) => {
  const blocks = [
    {
      id: 'p1',
      type: 'paragraph',
      props: {},
      content: [text('One effect, then a side effect, then another effect.')],
      children: [],
    },
  ];
  await mountEditor(page, { blocks, lexicon: LEXICON });
  await mockApi(page);
  await select(page, 'effect');
  await defineButton(page).click();
  // "effect" twice more and "side effect" once: the term's names, not the selected word.
  await expect(panel(page)).toContainText('You can then mark 2 other mentions of “Effect”');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Mark the other mentions?' });
  await expect(dialog).toContainText('appears 2 more times');
  await dialog.getByRole('button', { name: 'Mark 2' }).click();
  await expect
    .poll(() => termRuns(page, 'p1', EFFECT))
    .toEqual(['effect', 'side effect', 'effect']);
});

test('a term saved after the text changed leaves the form for the search, the term listed', async ({
  page,
}) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  const posts: Record<string, unknown>[] = [];
  await page.route('**/api/lexicon?**', route => route.fulfill({ json: { terms: [EFFECT_CARD] } }));
  await page.route('**/api/lexicon', async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    posts.push(body);
    await held;
    await route.fulfill({
      json: {
        term: { ...EFFECT_CARD, id: RENDER, term: 'render', aliases: [], definition: 'One run.' },
      },
    });
  });
  await select(page, 'render');
  await defineButton(page).click();
  await panel(page)
    .getByRole('option', { name: /New term/ })
    .click();
  await panel(page).getByLabel('Definition').fill('One run.');
  await panel(page).getByRole('button', { name: 'Save term' }).click();
  await expect.poll(() => posts.length).toBe(1);
  // Another edit takes the selected word away while the save is on its way.
  await page.evaluate(() => {
    type View = {
      state: {
        doc: {
          descendants(f: (node: { isText: boolean; text?: string }, pos: number) => void): void;
        };
        tr: { insertText(text: string, from: number, to: number): unknown };
      };
      dispatch(tr: unknown): void;
    };
    const dom = document.querySelector('.bn-editor') as unknown as { editor: { view: View } };
    const view = dom.editor.view;
    let at = -1;
    view.state.doc.descendants((node, pos) => {
      const index = node.isText && node.text ? node.text.indexOf('render') : -1;
      if (at < 0 && index >= 0) at = pos + index;
    });
    view.dispatch(view.state.tr.insertText('paint', at, at + 'render'.length));
  });
  release();
  // Saved: the form is gone, the search lists the new term, and says why nothing is marked.
  await expect(panel(page).locator('form')).toHaveCount(0);
  await expect(panel(page).getByRole('option', { name: /^render/ })).toBeVisible();
  await expect(panel(page).getByRole('status')).toHaveText(
    'Saved “render”. Select the word again to mark it.'
  );
  expect(await termRuns(page, 'p1', RENDER)).toEqual([]);
  expect(posts).toHaveLength(1);
});

test('"Add as another name" shows that it is saving', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  await page.route('**/api/lexicon?**', route => route.fulfill({ json: { terms: [EFFECT_CARD] } }));
  await page.route('**/api/lexicon', async route => {
    await held;
    await route.fulfill({
      json: { term: { ...EFFECT_CARD, aliases: ['side effect', 'useEffect'] } },
    });
  });
  await select(page, 'useEffect');
  await defineButton(page).click();
  await panel(page).getByRole('combobox').fill('eff');
  const option = panel(page).getByRole('option', { name: /as another name for Effect/ });
  await option.click();
  await expect(option).toContainText('Saving…');
  await expect(panel(page).getByRole('listbox')).toHaveAttribute('aria-busy', 'true');
  release();
  await expect.poll(() => termRuns(page, 'p1', EFFECT)).toEqual(['useEffect']);
});

test("the class's terms are read once as the panel opens, not as the search is typed", async ({
  page,
}) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  const gets: string[] = [];
  await page.route('**/api/lexicon?**', route => {
    gets.push(route.request().url());
    return route.fulfill({ json: { terms: [EFFECT_CARD] } });
  });
  await select(page, 'render');
  await defineButton(page).click();
  const search = panel(page).getByRole('combobox');
  await search.fill('');
  await search.pressSequentially('eff', { delay: 50 });
  await expect(panel(page).getByRole('option', { name: /^Effect/ })).toBeVisible();
  await page.waitForTimeout(400);
  expect(gets).toHaveLength(1);
});

test('focus leaving the panel closes it', async ({ page }) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await mockApi(page);
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.textContent = 'Elsewhere';
    button.id = 'elsewhere';
    document.body.append(button);
  });
  await select(page, 'render');
  await defineButton(page).click();
  await expect(panel(page).getByRole('combobox')).toBeFocused();
  await page.locator('#elsewhere').evaluate(el => (el as HTMLElement).focus());
  await expect(panel(page)).toHaveCount(0);
});

test('the term menu is one Tab stop; the arrow keys move along it', async ({ page }) => {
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
  const menu = page.getByRole('toolbar', { name: 'Term' });
  const edit = menu.getByRole('button', { name: 'Edit definition' });
  const remove = menu.getByRole('button', { name: 'Remove mark' });
  await expect(edit).toHaveAttribute('tabindex', '0');
  await expect(remove).toHaveAttribute('tabindex', '-1');
  await edit.focus();
  await page.keyboard.press('ArrowRight');
  await expect(remove).toBeFocused();
  await expect(remove).toHaveAttribute('tabindex', '0');
  await page.keyboard.press('ArrowRight');
  await expect(edit).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(remove).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => termRuns(page, 'p1', EFFECT)).toEqual([]);
});

test("the form's Save button is readable in light and dark", async ({ page }) => {
  for (const dark of [false, true]) {
    await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON, dark });
    await mockApi(page);
    await select(page, 'render');
    await defineButton(page).click();
    await panel(page)
      .getByRole('option', { name: /New term/ })
      .click();
    const colors = await panel(page)
      .getByRole('button', { name: 'Save term' })
      .evaluate(el => {
        const style = getComputedStyle(el);
        return [style.color, style.backgroundColor];
      });
    const luminance = (rgb: string) => {
      const [r, g, b] = (rgb.match(/\d+/g) ?? [])
        .slice(0, 3)
        .map(Number)
        .map(v => {
          const c = v / 255;
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const [fg, bg] = colors.map(luminance);
    const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    expect(ratio, dark ? 'dark' : 'light').toBeGreaterThanOrEqual(4.5);
  }
});

test("an edit sends only what the person changed, whatever the class's list says since", async ({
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
  const posts: Record<string, unknown>[] = [];
  // A colleague changed the definition after this page loaded.
  const theirs = { ...EFFECT_CARD, definition: 'A colleague’s newer definition.' };
  await page.route('**/api/lexicon?**', route => route.fulfill({ json: { terms: [theirs] } }));
  await page.route('**/api/lexicon', route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    posts.push(body);
    return route.fulfill({ json: { term: { ...theirs, aliases: body.aliases } } });
  });
  const term = page.locator(`.bn-editor span.lx-term[data-term-id="${EFFECT}"]`);
  const box = (await term.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page
    .getByRole('toolbar', { name: 'Term' })
    .getByRole('button', { name: 'Edit definition' })
    .click();
  const form = panel(page).locator('form');
  await expect(form.getByLabel('Definition')).toHaveValue(EFFECT_CARD.definition);
  await page.waitForTimeout(300);
  await form.getByRole('textbox', { name: 'Other names' }).fill('useEffect');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toEqual({
    pageId: 'page-1',
    intent: 'update',
    term_id: EFFECT,
    aliases: ['side effect', 'useEffect'],
  });
});

const HOOK = '7c9e1f20-5a4b-4c3d-8e2f-1a0b9c8d7e6f';
test('Esc in an open "See also" list closes the list only; the next Esc leaves the form', async ({
  page,
}) => {
  await mountEditor(page, { blocks: BLOCKS, lexicon: LEXICON });
  await mockApi(page);
  await select(page, 'render');
  await defineButton(page).click();
  await panel(page)
    .getByRole('option', { name: /New term/ })
    .click();
  const form = panel(page).locator('form');
  await form.getByLabel('Definition').fill('One run of a component function.');
  const seeAlso = form.getByRole('combobox', { name: 'See also' });
  await seeAlso.fill('eff');
  await expect(form.getByRole('listbox')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(form.getByRole('listbox')).toHaveCount(0);
  await expect(seeAlso).toHaveAttribute('aria-expanded', 'false');
  await expect(seeAlso).toHaveValue('');
  await expect(seeAlso).toBeFocused();
  // The form and what was typed in it stay.
  await expect(form.getByLabel('Definition')).toHaveValue('One run of a component function.');
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  await expect(panel(page).getByRole('combobox')).toBeFocused();
});

const HOOK_CARD = {
  id: HOOK,
  term: 'Hook',
  aliases: ['useState'],
  definition: 'A function whose name starts with use, called at the top of a component.',
  example: null,
  moduleTitle: null,
  moduleId: null,
  related: [],
};

test('"See also": picked from the class’s terms as you type, sent with a new term', async ({
  page,
}) => {
  const terms = [EFFECT_CARD, HOOK_CARD];
  await mountEditor(page, { blocks: BLOCKS, lexicon: { terms, canDefine: true } });
  const posts: Record<string, unknown>[] = [];
  await page.route('**/api/lexicon?**', route => route.fulfill({ json: { terms } }));
  await page.route('**/api/lexicon', route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    posts.push(body);
    return route.fulfill({
      json: {
        term: {
          ...EFFECT_CARD,
          id: RENDER,
          term: body.term,
          definition: body.definition,
          aliases: [],
          related: [],
        },
      },
    });
  });
  await select(page, 'render');
  await defineButton(page).click();
  await panel(page)
    .getByRole('option', { name: /New term “render”/ })
    .click();
  const form = panel(page).locator('form');
  const seeAlso = form.getByRole('combobox', { name: 'See also' });

  // Another name finds its term; Enter adds the highlighted one and never submits.
  await seeAlso.fill('side');
  await expect(form.getByRole('listbox')).toHaveCount(1);
  await expect(form.getByRole('option')).toHaveText(['Effect']);
  await seeAlso.press('Enter');
  await expect(form.getByRole('button', { name: 'Remove “Effect” from See also' })).toBeVisible();
  await expect(seeAlso).toHaveValue('');
  await expect(seeAlso).toBeFocused();
  // A term already picked is not offered again.
  await seeAlso.fill('eff');
  await expect(form.getByText('No other term matches.')).toBeVisible();
  // A click picks too, and focus stays in the box.
  await seeAlso.fill('ho');
  await form.getByRole('option', { name: 'Hook' }).click();
  await expect(seeAlso).toBeFocused();
  await expect(form.getByRole('button', { name: /from See also$/ })).toHaveCount(2);
  // Backspace in the empty box takes the last off.
  await seeAlso.press('Backspace');
  await expect(form.getByRole('button', { name: 'Remove “Hook” from See also' })).toHaveCount(0);
  expect(posts).toHaveLength(0);

  await form.getByLabel('Definition').fill('One run of a component function.');
  await form.getByRole('button', { name: 'Save term' }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toMatchObject({ intent: 'create', term: 'render', related_ids: [EFFECT] });
});

test('"See also" on an edit: the term itself is never offered; sent only when it changes', async ({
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
  const terms = [EFFECT_CARD, HOOK_CARD];
  await mountEditor(page, { blocks, lexicon: { terms, canDefine: true } });
  const posts: Record<string, unknown>[] = [];
  await page.route('**/api/lexicon?**', route => route.fulfill({ json: { terms } }));
  await page.route('**/api/lexicon', route => {
    posts.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { term: EFFECT_CARD } });
  });
  const term = page.locator(`.bn-editor span.lx-term[data-term-id="${EFFECT}"]`);
  const box = (await term.boundingBox())!;
  const openEdit = async () => {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page
      .getByRole('toolbar', { name: 'Term' })
      .getByRole('button', { name: 'Edit definition' })
      .click();
  };
  await openEdit();
  const form = panel(page).locator('form');
  const seeAlso = form.getByRole('combobox', { name: 'See also' });
  await seeAlso.fill('effect');
  await expect(form.getByText('No other term matches.')).toBeVisible();
  await seeAlso.fill('use');
  await seeAlso.press('ArrowDown');
  await seeAlso.press('Enter');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toEqual({
    pageId: 'page-1',
    intent: 'update',
    term_id: EFFECT,
    related_ids: [HOOK],
  });

  await openEdit();
  await form.getByLabel('Definition').fill('Code that runs after a render.');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).not.toHaveProperty('related_ids');
});

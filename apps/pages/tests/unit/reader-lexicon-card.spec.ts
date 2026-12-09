/**
 * The lexicon in the real reader (the island the class site, the in-app
 * reader and the MCP's page render mount): a term whose id is in the
 * payload's `terms` draws the dotted underline and opens its definition card
 * on hover, on focus and with the keyboard; on a touch screen a tap opens the
 * bottom sheet; "Know it" shows at once, and goes back with a message when
 * the server refuses it. A term whose id is not in `terms` stays plain text.
 */
import { test, expect, type Page } from '@playwright/test';

import type { ReaderIslandData } from '~/reader-island/contract.ts';
import { mountReader, siteIslandData } from '../helpers/readerHarness.ts';

const EFFECT = '0b6d7a52-3c1e-4d8f-9a2b-6f1e2d3c4b5a';
const HOOK = '7c9e1f20-5a4b-4c3d-8e2f-1a0b9c8d7e6f';
const RENDER = '2f8a6c14-9b3d-4e7a-8c1f-5d6e7f8a9b0c';
const UNKNOWN = '9d1e2f3a-4b5c-4d6e-8f7a-0b1c2d3e4f5a';

const BLOCKS = [
  {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Wrap it in ', styles: {} },
      { type: 'text', text: 'an effect', styles: { term: EFFECT } },
      { type: 'text', text: ' and call a ', styles: {} },
      { type: 'text', text: 'hook', styles: { term: HOOK, bold: true } },
      { type: 'text', text: ' on each ', styles: {} },
      { type: 'text', text: 'render', styles: { term: UNKNOWN } },
      { type: 'text', text: ' of the page.', styles: {} },
    ],
  },
  {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'See ', styles: {} },
      {
        type: 'link',
        href: 'https://react.dev/reference/react/useEffect',
        content: [{ type: 'text', text: 'the effect docs', styles: { term: EFFECT } }],
      },
      { type: 'text', text: '.', styles: {} },
    ],
  },
];

const TERMS = {
  [EFFECT]: {
    id: EFFECT,
    term: 'Effect',
    aliases: ['useEffect', 'side effect'],
    definition: 'Code that runs after a render to sync with something outside React.',
    example: 'useEffect(() => { … }, [id]);',
    moduleTitle: 'State and effects',
    related: [
      { id: HOOK, term: 'Hook' },
      { id: RENDER, term: 'Render' },
    ],
    known: false,
  },
  [HOOK]: {
    id: HOOK,
    term: 'Hook',
    aliases: [],
    definition: 'A function whose name starts with use, called at the top of a component.',
    example: null,
    moduleTitle: null,
    related: [],
    known: true,
  },
};

function lexiconData(canKnow: boolean, surface: ReaderIslandData['surface'] = 'app') {
  const data = siteIslandData(BLOCKS);
  return {
    ...data,
    surface,
    payload: {
      ...data.payload,
      terms: Object.fromEntries(
        Object.entries(TERMS).map(([id, card]) => [id, { ...card, known: canKnow ? card.known : null }])
      ),
      lexicon: { canKnow, canDefine: false },
    },
  } as ReaderIslandData;
}

const effect = (page: Page) =>
  page.locator(`span.lx-term[data-term-id="${EFFECT}"]`, { hasText: 'an effect' });
const card = (page: Page) => page.locator('#lx-term-card');

test.describe('desktop', () => {
  test('a resolved term is underlined and focusable; an unknown id is plain text', async ({
    page,
  }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(false, 'site') });

    const term = effect(page);
    await expect(term).toHaveAttribute('data-lx-defined', '');
    await expect(term).toHaveAttribute('tabindex', '0');
    await expect(term).toHaveAttribute('role', 'button');
    await expect(term).toHaveAttribute('aria-describedby', 'lx-term-card');
    const style = await term.evaluate(span => {
      const computed = getComputedStyle(span);
      return { line: computed.textDecorationLine, style: computed.textDecorationStyle };
    });
    expect(style).toEqual({ line: 'underline', style: 'dotted' });

    const unknown = page.locator(`span.lx-term[data-term-id="${UNKNOWN}"]`);
    await expect(unknown).toHaveText('render');
    await expect(unknown).not.toHaveAttribute('data-lx-defined', '');
    await expect(unknown).not.toHaveAttribute('tabindex', /.*/);
    expect(await unknown.evaluate(span => getComputedStyle(span).textDecorationLine)).toBe('none');
    // Plain text opens nothing.
    await unknown.hover();
    await page.waitForTimeout(100);
    await expect(card(page)).toHaveCount(0);
  });

  test('hover opens the card; leaving closes it; nothing on the page moves', async ({ page }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(false, 'site') });
    const term = effect(page);
    const before = await term.boundingBox();

    await term.hover();
    const open = card(page);
    await expect(open).toBeVisible();
    await expect(open).toHaveAttribute('role', 'dialog');
    await expect(open).toContainText('Lexicon · State and effects');
    await expect(open).toContainText('Effect');
    await expect(open).toContainText('Also: useEffect, side effect');
    await expect(open).toContainText('Code that runs after a render');
    await expect(open.locator('pre')).toHaveText('useEffect(() => { … }, [id]);');
    // "See also": a term on this page opens; one that is not is a plain label.
    await expect(open.getByRole('button', { name: 'Hook' })).toBeVisible();
    await expect(open.getByRole('button', { name: 'Render' })).toHaveCount(0);
    await expect(open.locator('.lx-chip-static')).toHaveText('Render');
    // A signed-out site reader gets no "Know it".
    await expect(open.getByRole('button', { name: 'Know it' })).toHaveCount(0);
    // Under the term, in the viewport.
    const box = await open.boundingBox();
    expect(box!.y).toBeGreaterThan(before!.y);

    // No layout shift on hover.
    expect(await term.boundingBox()).toEqual(before);

    // Onto the card: it stays. Away from both: it closes.
    await open.hover();
    await page.waitForTimeout(400);
    await expect(open).toBeVisible();
    await page.mouse.move(5, 5);
    await expect(open).toHaveCount(0);
  });

  test('"See also" opens that term’s card', async ({ page }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(false, 'site') });
    await effect(page).click();
    await card(page).getByRole('button', { name: 'Hook' }).click();
    await expect(card(page)).toContainText('A function whose name starts with use');
    await expect(card(page).locator('.lx-card-term')).toHaveText('Hook');
  });

  test('keyboard: focus shows the card, Enter goes in, Escape comes back', async ({ page }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(true) });
    const term = effect(page);
    await term.focus();
    await expect(card(page)).toBeVisible();
    await expect(card(page)).toContainText('Effect');

    await page.keyboard.press('Enter');
    const focused = await page.evaluate(() => document.activeElement?.closest('#lx-term-card') !== null);
    expect(focused).toBe(true);

    await page.keyboard.press('Escape');
    await expect(card(page)).toHaveCount(0);
    expect(
      await page.evaluate(
        id => (document.activeElement as HTMLElement | null)?.dataset.termId === id,
        EFFECT
      )
    ).toBe(true);
  });

  test('a term over a link keeps the link', async ({ page }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(false, 'site') });
    const linked = page.locator(`span.lx-term[data-term-id="${EFFECT}"]`, {
      hasText: 'the effect docs',
    });
    await expect(linked.locator('a[href]')).toHaveCount(1);
    // Hover still shows the card.
    await linked.hover();
    await expect(card(page)).toBeVisible();
  });

  test('"Know it" ticks at once and stays when the server keeps it', async ({ page }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(true) });
    const posts: unknown[] = [];
    await page.route('**/api/lexicon-know', async route => {
      posts.push(route.request().postDataJSON());
      await route.fulfill({ json: { known: true, changed: true } });
    });
    await effect(page).click();
    const know = card(page).getByRole('button', { name: 'Know it' });
    await expect(know).toHaveAttribute('aria-pressed', 'false');
    await know.click();
    await expect(know).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({ pageId: 'page-1', term_id: EFFECT, known: true });
    await page.waitForTimeout(100);
    await expect(know).toHaveAttribute('aria-pressed', 'true');
  });

  test('"Know it" goes back with a message when the server refuses it', async ({ page }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(true) });
    await page.route('**/api/lexicon-know', route =>
      route.fulfill({
        status: 403,
        json: { error: 'This classroom is read-only.', code: 'LOCKED' },
      })
    );
    await effect(page).click();
    const know = card(page).getByRole('button', { name: 'Know it' });
    await know.click();
    await expect(card(page).getByRole('alert')).toHaveText('This classroom is read-only.');
    await expect(know).toHaveAttribute('aria-pressed', 'false');
  });

  test('dark mode draws the card dark', async ({ page }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(true) });
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await effect(page).hover();
    const background = await card(page).evaluate(el => getComputedStyle(el).backgroundColor);
    expect(background).toBe('rgb(25, 25, 25)');
  });
});

test.describe('touch', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('a tap opens the bottom sheet; the scrim closes it', async ({ page }) => {
    await mountReader(page, BLOCKS, { width: 360, data: lexiconData(true) });
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await effect(page).tap();
    const sheet = page.locator('.lx-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet).toHaveAttribute('aria-modal', 'true');
    await expect(sheet).toContainText('Effect');
    await expect(sheet.getByRole('button', { name: 'Know it' })).toBeVisible();
    // Risen to the bottom edge, full width (once its slide-in has run).
    await expect
      .poll(async () => {
        const box = await sheet.boundingBox();
        return box ? [Math.round(box.y + box.height), Math.round(box.width)] : null;
      })
      .toEqual([844, 390]);

    await page.locator('.lx-scrim').tap({ position: { x: 20, y: 20 } });
    await expect(sheet).toHaveCount(0);
  });
});

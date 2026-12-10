/**
 * The lexicon in the real reader (the island the class site, the in-app
 * reader and the MCP's page render mount): a term whose id is in the
 * payload's `terms` draws the dotted underline and opens its definition card
 * on hover, on focus and with the keyboard; on a touch screen a tap opens the
 * bottom sheet; "Know it" shows at once, and goes back with a message when
 * the server refuses it. A term whose id is not in `terms` stays plain text.
 * A term over a link leaves the link the control: it keeps its click on a
 * fine pointer, and on a touch screen the sheet offers it as "Open link".
 * A member in the app (`lexicon.canOpenPage`) also gets "Open in lexicon",
 * and a "See also" term with no card on the page links to its entry on the
 * Lexicon page; every other reader gets neither.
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
    moduleId: 'module-state',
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
    moduleId: null,
    related: [],
    known: true,
  },
};

function lexiconData(
  canKnow: boolean,
  surface: ReaderIslandData['surface'] = 'app',
  canOpenPage = false
) {
  const data = siteIslandData(BLOCKS);
  return {
    ...data,
    surface,
    classroomSlug: 'cs-x',
    payload: {
      ...data.payload,
      terms: Object.fromEntries(
        Object.entries(TERMS).map(([id, { known, ...card }]) => [
          id,
          canKnow ? { ...card, known } : card,
        ])
      ),
      lexicon: { canKnow, canOpenPage },
    },
  } as ReaderIslandData;
}

/** The Lexicon page at a term's entry, as the in-app reader links it. */
const entryHref = (termId: string) => `/cs-x/lexicon#term-${termId}`;

const effect = (page: Page) =>
  page.locator(`span.lx-term[data-term-id="${EFFECT}"]`, { hasText: 'an effect' });
const hook = (page: Page) => page.locator(`span.lx-term[data-term-id="${HOOK}"]`);
const linked = (page: Page) =>
  page.locator(`span.lx-term[data-term-id="${EFFECT}"]`, { hasText: 'the effect docs' });
const card = (page: Page) => page.locator('.lx-card');
const LINK_HREF = 'https://react.dev/reference/react/useEffect';

/** Whether focus is on the element `locator` names. */
const hasFocus = (locator: ReturnType<Page['locator']>) =>
  locator.evaluate(el => document.activeElement === el);

test.describe('desktop', () => {
  test('a resolved term is underlined and focusable; an unknown id is plain text', async ({
    page,
  }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(false, 'site') });

    const term = effect(page);
    await expect(term).toHaveAttribute('data-lx-defined', '');
    await expect(term).toHaveAttribute('tabindex', '0');
    await expect(term).toHaveAttribute('role', 'button');
    // Described by a card only while one is open for it.
    await expect(term).not.toHaveAttribute('aria-describedby', /.*/);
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
    // "See also": a term on this page opens; one that is not is a plain label,
    // drawn as text (no chip, no pointer).
    await expect(open.getByRole('button', { name: 'Hook' })).toBeVisible();
    await expect(open.getByRole('button', { name: 'Render' })).toHaveCount(0);
    const label = open.locator('.lx-see-label');
    await expect(label).toHaveText('Render');
    expect(
      await label.evaluate(el => {
        const computed = getComputedStyle(el);
        return {
          tag: el.tagName,
          chip: el.classList.contains('lx-chip'),
          cursor: computed.cursor,
          border: computed.borderTopWidth,
          background: computed.backgroundColor,
        };
      })
    ).toEqual({
      tag: 'SPAN',
      chip: false,
      cursor: 'auto',
      border: '0px',
      background: 'rgba(0, 0, 0, 0)',
    });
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
    const focused = await page.evaluate(() => document.activeElement?.closest('.lx-card') !== null);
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

  test('only the open term is described by the card, by its own id', async ({ page }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(true) });
    const term = effect(page);
    await term.focus();
    const id = await card(page).getAttribute('id');
    expect(id).toBeTruthy();
    await expect(term).toHaveAttribute('aria-describedby', id!);
    await expect(hook(page)).not.toHaveAttribute('aria-describedby', /.*/);

    // Tab to the next term: the attribute moves with the card.
    await hook(page).focus();
    await expect(card(page)).toContainText('A function whose name starts with use');
    await expect(hook(page)).toHaveAttribute('aria-describedby', id!);
    await expect(term).not.toHaveAttribute('aria-describedby', /.*/);

    // Closed: nothing is described, and the term is the same node, still focused
    // (the read-only view does not redraw it for the attribute).
    const before = await hook(page).elementHandle();
    await page.keyboard.press('Escape');
    await expect(card(page)).toHaveCount(0);
    await expect(hook(page)).not.toHaveAttribute('aria-describedby', /.*/);
    expect(await before!.evaluate(el => el.isConnected && document.activeElement === el)).toBe(
      true
    );
  });

  test('Tab past the card’s last control, or Shift-Tab before its first, goes back to the term', async ({
    page,
  }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(true) });
    const term = effect(page);
    const box = card(page);
    await term.focus();
    await page.keyboard.press('Enter');
    await expect(box.getByRole('button', { name: 'Hook' })).toBeFocused();

    // Shift-Tab before the first control: closed, focus on the term.
    await page.keyboard.press('Shift+Tab');
    await expect(box).toHaveCount(0);
    expect(await hasFocus(term)).toBe(true);

    // Tab past the last: the same, and the next Tab goes on in the page.
    await page.keyboard.press('Enter');
    await expect(box.getByRole('button', { name: 'Hook' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(box.getByRole('button', { name: 'Know it' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(box).toHaveCount(0);
    expect(await hasFocus(term)).toBe(true);
    await page.keyboard.press('Tab');
    expect(await hasFocus(hook(page))).toBe(true);
  });

  test('a card with no control: Tab goes back to the term', async ({ page }) => {
    // A signed-out reader on a term with no "See also": nothing to tab to.
    await mountReader(page, BLOCKS, { data: lexiconData(false, 'site') });
    await hook(page).focus();
    await page.keyboard.press('Enter');
    await expect(card(page)).toBeVisible();
    expect(await card(page).evaluate(el => document.activeElement === el)).toBe(true);
    await page.keyboard.press('Tab');
    await expect(card(page)).toHaveCount(0);
    expect(await hasFocus(hook(page))).toBe(true);
  });

  test('Escape closes a hovered card wherever focus is', async ({ page }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(false, 'site') });
    await effect(page).hover();
    await expect(card(page)).toBeVisible();
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(card(page)).toHaveCount(0);
    // Focus stayed where it was.
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  });

  test('a term over a link: the link is the control, and keeps its click', async ({ page }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(false, 'site') });
    const span = linked(page);
    const link = span.locator('a[href]');
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute('href', LINK_HREF);
    // The span is no button (which would hide the link) and no tab stop.
    await expect(span).toHaveAttribute('data-lx-linked', '');
    await expect(span).not.toHaveAttribute('role', /.*/);
    await expect(span).not.toHaveAttribute('tabindex', /.*/);
    await expect(span).not.toHaveAttribute('aria-haspopup', /.*/);
    expect(await link.evaluate(a => a.closest('[role="button"]'))).toBeNull();

    // Focus on the link opens the card, described from the link; Escape comes
    // back to the link.
    await link.focus();
    await expect(card(page)).toBeVisible();
    await expect(link).toHaveAttribute('aria-describedby', (await card(page).getAttribute('id'))!);
    await expect(span).not.toHaveAttribute('aria-describedby', /.*/);
    await page.keyboard.press('Escape');
    await expect(card(page)).toHaveCount(0);
    await expect(link).toBeFocused();
    await expect(link).not.toHaveAttribute('aria-describedby', /.*/);

    // Hover still shows the card.
    await page.mouse.move(5, 5);
    await span.hover();
    await expect(card(page)).toBeVisible();

    // A click is the link's: nothing in the reader prevents it.
    await page.evaluate(() => {
      window.addEventListener('click', event => {
        (window as unknown as { lxPrevented: boolean }).lxPrevented = event.defaultPrevented;
        event.preventDefault();
      });
    });
    await link.click();
    expect(
      await page.evaluate(() => (window as unknown as { lxPrevented: boolean }).lxPrevented)
    ).toBe(false);
  });

  test('a linked term: Tab from the link goes into its card and back out, with no loop', async ({
    page,
  }) => {
    // The linked paragraph first, so a term follows the link in the page.
    const blocks = [BLOCKS[1], BLOCKS[0]];
    const data = lexiconData(true);
    await mountReader(page, blocks, {
      data: { ...data, payload: { ...data.payload, content: blocks } } as ReaderIslandData,
    });
    const link = linked(page).locator('a[href]');
    const box = card(page);
    await link.focus();
    await expect(box).toBeVisible();

    // Tab: into the card's first control; Tab past its last: back on the link, closed.
    await page.keyboard.press('Tab');
    await expect(box.getByRole('button', { name: 'Hook' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(box.getByRole('button', { name: 'Know it' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    await page.waitForTimeout(100);
    await expect(box).toHaveCount(0);

    // The next Tab moves on through the page, to the term after the link,
    // without coming back through the card.
    await page.keyboard.press('Tab');
    expect(await hasFocus(effect(page))).toBe(true);
    await expect(box.locator('.lx-card-term')).toHaveText('Effect');
    await expect(effect(page)).toHaveAttribute('aria-describedby', (await box.getAttribute('id'))!);
    await expect(link).not.toHaveAttribute('aria-describedby', /.*/);

    // A real focus opens it again; Escape from inside comes back to the link, closed.
    await link.focus();
    await expect(box).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(box.getByRole('button', { name: 'Hook' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(link).toBeFocused();
    await page.waitForTimeout(100);
    await expect(box).toHaveCount(0);

    // Shift-Tab from the link is the page's: focus leaves it, backwards, and
    // the card closes.
    await link.blur();
    await link.focus();
    await expect(box).toBeVisible();
    await page.keyboard.press('Shift+Tab');
    await expect(link).not.toBeFocused();
    expect(await page.evaluate(() => document.activeElement?.closest('.lx-card'))).toBeNull();
    await expect(box).toHaveCount(0);
  });

  test('a linked term whose card has no control: Tab moves on', async ({ page }) => {
    const blocks = [BLOCKS[1], BLOCKS[0]];
    const data = lexiconData(false, 'site');
    const effectOnly = {
      ...data,
      payload: {
        ...data.payload,
        content: blocks,
        terms: { [EFFECT]: { ...TERMS[EFFECT], related: [] } },
      },
    } as ReaderIslandData;
    await mountReader(page, blocks, { data: effectOnly });
    const link = linked(page).locator('a[href]');
    await link.focus();
    await expect(card(page)).toBeVisible();
    await page.keyboard.press('Tab');
    // On to the next term in the page, whose own card is the one open now.
    expect(await hasFocus(effect(page))).toBe(true);
    await expect(card(page)).toHaveCount(1);
    await expect(effect(page)).toHaveAttribute(
      'aria-describedby',
      (await card(page).getAttribute('id'))!
    );
    await expect(link).not.toHaveAttribute('aria-describedby', /.*/);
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

  test('a member in the app: "Open in lexicon", and "See also" off the page links to its entry', async ({
    page,
  }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(true, 'app', true) });
    await effect(page).click();
    const box = card(page);
    const open = box.getByRole('link', { name: 'Open in lexicon' });
    await expect(open).toHaveAttribute('href', entryHref(EFFECT));
    // On this page: still the chip that swaps the card. Off it: a link.
    await expect(box.getByRole('button', { name: 'Hook' })).toBeVisible();
    const render = box.getByRole('link', { name: 'Render' });
    await expect(render).toHaveAttribute('href', entryHref(RENDER));
    await expect(box.locator('.lx-see-label')).toHaveCount(0);
    // A plain link (same tab, in the frame when embedded), nothing opened elsewhere.
    expect(await open.getAttribute('target')).toBeNull();
    expect(await render.getAttribute('target')).toBeNull();

    // The keyboard reaches every control in order, then goes back to the term.
    await effect(page).focus();
    await page.keyboard.press('Enter');
    await expect(box.getByRole('button', { name: 'Hook' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(render).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(box.getByRole('button', { name: 'Know it' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(open).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(box).toHaveCount(0);
    expect(await hasFocus(effect(page))).toBe(true);

    // Another term's card links to that term's entry.
    await hook(page).click();
    await expect(card(page).getByRole('link', { name: 'Open in lexicon' })).toHaveAttribute(
      'href',
      entryHref(HOOK)
    );
  });

  test('a pending invite (a member who keeps no ticks): "Open in lexicon" without "Know it"', async ({
    page,
  }) => {
    await mountReader(page, BLOCKS, { data: lexiconData(false, 'app', true) });
    await effect(page).click();
    const box = card(page);
    await expect(box.getByRole('button', { name: 'Know it' })).toHaveCount(0);
    await expect(box.getByRole('link', { name: 'Open in lexicon' })).toHaveAttribute(
      'href',
      entryHref(EFFECT)
    );
  });

  test('no way to the Lexicon page without the payload’s say-so, or off the app', async ({
    page,
  }) => {
    // In the app with no role (or signed out): neither link.
    await mountReader(page, BLOCKS, { data: lexiconData(false, 'app', false) });
    await effect(page).click();
    await expect(card(page).getByRole('link')).toHaveCount(0);
    await expect(card(page).locator('.lx-see-label')).toHaveText('Render');
    await expect(card(page).locator('.lx-card-foot')).toHaveCount(0);

    // A class site or a render never draws them, whatever the payload says.
    for (const surface of ['site', 'render'] as const) {
      await mountReader(page, BLOCKS, { data: lexiconData(false, surface, true) });
      await effect(page).click();
      await expect(card(page)).toBeVisible();
      await expect(card(page).getByRole('link')).toHaveCount(0);
      await expect(card(page).locator('.lx-see-label')).toHaveText('Render');
    }
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`the Lexicon links read as links in ${theme} mode`, async ({ page }) => {
      await mountReader(page, BLOCKS, { data: lexiconData(true, 'app', true) });
      if (theme === 'dark') {
        await page.evaluate(() => document.documentElement.classList.add('dark'));
      }
      await effect(page).click();
      const open = card(page).getByRole('link', { name: 'Open in lexicon' });
      const colours = await open.evaluate(a => getComputedStyle(a).color);
      expect(colours).toBe(theme === 'dark' ? 'rgb(63, 185, 80)' : 'rgb(31, 136, 61)');
      // The chip link is drawn as the chips are.
      const chip = await card(page)
        .getByRole('link', { name: 'Render' })
        .evaluate(a => {
          const c = getComputedStyle(a);
          return { radius: c.borderTopLeftRadius, decoration: c.textDecorationLine };
        });
      expect(chip).toEqual({ radius: '999px', decoration: 'none' });
    });
  }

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

    await expect(sheet.locator('.lx-sheet-link')).toHaveCount(0);

    await page.locator('.lx-scrim').tap({ position: { x: 20, y: 20 } });
    await expect(sheet).toHaveCount(0);
  });

  test('the sheet offers "Open in lexicon" to a member in the app', async ({ page }) => {
    await mountReader(page, BLOCKS, { width: 360, data: lexiconData(true, 'app', true) });
    await effect(page).tap();
    const sheet = page.locator('.lx-sheet');
    const open = sheet.getByRole('link', { name: 'Open in lexicon' });
    await expect(open).toHaveAttribute('href', entryHref(EFFECT));
    // A comfortable tap target, inside the sheet.
    const box = await open.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(36);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`a tap on a linked term opens the sheet, which offers the link (${theme})`, async ({
      page,
      context,
    }) => {
      await mountReader(page, BLOCKS, { width: 360, data: lexiconData(true) });
      if (theme === 'dark') {
        await page.evaluate(() => document.documentElement.classList.add('dark'));
      }
      const url = page.url();
      const popups: unknown[] = [];
      context.on('page', p => popups.push(p));
      const link = linked(page).locator('a[href]');
      const original = await link.evaluate(a => ({
        target: a.getAttribute('target'),
        rel: a.getAttribute('rel'),
      }));

      await link.tap();
      const sheet = page.locator('.lx-sheet');
      await expect(sheet).toBeVisible();
      await expect(sheet).toContainText('Effect');
      // The tap did not follow the link.
      await page.waitForTimeout(200);
      expect(page.url()).toBe(url);
      expect(popups).toHaveLength(0);

      const open = sheet.getByRole('link', { name: 'Open link' });
      await expect(open).toBeVisible();
      await expect(open).toHaveAttribute('href', LINK_HREF);
      expect(
        await open.evaluate(a => ({ target: a.getAttribute('target'), rel: a.getAttribute('rel') }))
      ).toEqual(original);
      // Inside the sheet, at its width.
      const box = await open.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      const colours = await open.evaluate(a => {
        const computed = getComputedStyle(a);
        return { color: computed.color, background: computed.backgroundColor };
      });
      expect(colours).toEqual(
        theme === 'dark'
          ? { color: 'rgb(88, 166, 255)', background: 'rgb(37, 37, 37)' }
          : { color: 'rgb(11, 107, 203)', background: 'rgb(247, 247, 245)' }
      );

      // "See also" swaps the term: the link was the first term's, so it goes.
      await sheet.getByRole('button', { name: 'Hook' }).tap();
      await expect(sheet.locator('.lx-card-term')).toHaveText('Hook');
      await expect(sheet.getByRole('link', { name: 'Open link' })).toHaveCount(0);
    });
  }
});

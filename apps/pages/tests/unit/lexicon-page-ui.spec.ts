/**
 * The Lexicon page in a real browser (`lexiconPageHarness.ts`): the term
 * dialog's keys, "See also" in its form, the delete confirmation (the app's
 * `ConfirmDialog`), a write on a term someone else deleted, "Know it" (the
 * reader's hook, by the classroom's slug), the study deck's Previous after it
 * wraps and which side its card shows, an address hash that names nothing,
 * and the page's palette in light and dark. The API is mocked; each load of
 * the page's data answers what the spec holds at that moment.
 */
import { expect, test, type Page, type Route } from '@playwright/test';

import type { LexiconPageData, LexiconPageTerm } from '~/components/lexicon/page/types.ts';
import { mountLexiconPage } from '../helpers/lexiconPageHarness.ts';

const EFFECT = '0b6d7a52-3c1e-4d8f-9a2b-6f1e2d3c4b5a';
const HOOK = '7c9e1f20-5a4b-4c3d-8e2f-1a0b9c8d7e6f';
const RENDER = '2f8a6c14-9b3d-4e7a-8c1f-5d6e7f8a9b0c';

const TERMS: LexiconPageTerm[] = [
  {
    id: EFFECT,
    term: 'Effect',
    aliases: ['side effect'],
    definition: 'Code that runs after a render.',
    example: null,
    module: { id: 'm1', title: 'State' },
    related: [{ id: HOOK, term: 'Hook' }],
    known: false,
    pages: [{ id: 'p1', title: 'Effects' }],
  },
  {
    id: HOOK,
    term: 'Hook',
    aliases: ['useState'],
    definition: 'A function whose name starts with use.',
    example: null,
    module: null,
    related: [],
    known: false,
    pages: [],
  },
  {
    id: RENDER,
    term: 'Render',
    aliases: [],
    definition: 'One run of a component function.',
    example: null,
    module: null,
    related: [],
    known: true,
    pages: [{ id: 'p1', title: 'Effects' }],
  },
];

function data(
  role: 'owner' | 'student' | 'no-ticks',
  terms: LexiconPageTerm[] = TERMS
): LexiconPageData {
  const staff = role === 'owner';
  return {
    classroom: { id: 'class-x', slug: 'cs', name: 'CS' },
    terms,
    modules: [{ id: 'm1', title: 'State' }],
    formModules: staff ? [{ id: 'm1', title: 'State' }] : [],
    access: {
      staff,
      canDefine: staff,
      showKnown: role !== 'no-ticks',
      canKnow: role !== 'no-ticks',
      viewingAs: false,
    },
  };
}

const without = (id: string) => TERMS.filter(term => term.id !== id);

/** Answer each POST to `path` with the next of `answers` (status, body); record the bodies. */
async function mockPosts(page: Page, path: string, answers: Array<[number, unknown]>) {
  const posts: Record<string, unknown>[] = [];
  await page.route(`**${path}`, async (route: Route) => {
    posts.push(route.request().postDataJSON() as Record<string, unknown>);
    const [status, json] = answers[Math.min(posts.length - 1, answers.length - 1)];
    await route.fulfill({ status, json });
  });
  return posts;
}

const card = (term: LexiconPageTerm) => ({
  id: term.id,
  term: term.term,
  aliases: term.aliases,
  definition: term.definition,
  example: term.example,
  moduleTitle: term.module?.title ?? null,
  moduleId: term.module?.id ?? null,
  related: term.related,
});

const toast = (page: Page) => page.locator('.Toastify__toast');

/** How many Escapes the framed page would have sent the host (`forwardPageEscape`). */
const escapesForwarded = (page: Page) =>
  page.evaluate(() => (window as unknown as { __pageEsc: number }).__pageEsc);

test.describe('the Lexicon page’s dialogs', () => {
  test('delete asks in the app’s confirm dialog; Escape keeps the term and gives focus back', async ({
    page,
  }) => {
    let terms = TERMS;
    const { loads } = await mountLexiconPage(page, () => data('owner', terms));
    const posts = await mockPosts(page, '/api/lexicon', [
      [403, { error: 'This class is read-only', code: 'CLASSROOM_LOCKED' }],
      [200, { deleted: true, term_id: EFFECT, used_on_pages: 1 }],
    ]);
    const trigger = page.getByRole('button', { name: 'Delete Effect' });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Delete “Effect”?' });
    await expect(dialog).toContainText('It is marked on 1 page. The words stay on that page');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(posts).toHaveLength(0);

    // A refusal stays in the dialog, as its sentence.
    await trigger.click();
    await dialog.getByRole('button', { name: 'Delete term' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('This class is read-only');
    expect(posts[0]).toEqual({ classroom: 'cs', intent: 'delete', term_id: EFFECT });

    terms = without(EFFECT);
    await dialog.getByRole('button', { name: 'Delete term' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(toast(page)).toContainText('Term deleted');
    await expect(page.locator(`#term-${EFFECT}`)).toHaveCount(0);
    expect(loads()).toBe(2);
  });

  test('the delete confirm keeps its Escape and its Tab: the host drawer never hears that Escape', async ({
    page,
  }) => {
    await mountLexiconPage(page, () => data('owner'));
    const trigger = page.getByRole('button', { name: 'Delete Effect' });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Delete “Effect”?' });
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    const remove = dialog.getByRole('button', { name: 'Delete term' });
    await expect(cancel).toBeFocused();
    // Tab goes round its two buttons, both ways.
    await page.keyboard.press('Tab');
    await expect(remove).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(remove).toBeFocused();
    // Focus outside the box: Tab goes back in.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate(box => box.contains(document.activeElement))).toBe(true);

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await escapesForwarded(page)).toBe(0);
    // With no dialog open, Escape is the host's.
    await page.keyboard.press('Escape');
    expect(await escapesForwarded(page)).toBe(1);
  });

  test('a write on a term someone else deleted closes the dialog, says so, and reloads', async ({
    page,
  }) => {
    let terms = TERMS;
    const { loads } = await mountLexiconPage(page, () => data('owner', terms));
    const gone = { error: 'Term not found', code: 'NOT_FOUND' };
    const posts = await mockPosts(page, '/api/lexicon', [[404, gone]]);
    await page.getByRole('button', { name: 'Edit Hook' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit Hook' });
    await dialog.getByLabel('Definition').fill('A use function.');
    terms = without(HOOK);
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(toast(page)).toContainText('That term is no longer in the class’s lexicon.');
    await expect(page.locator(`#term-${HOOK}`)).toHaveCount(0);
    expect(loads()).toBe(2);
    expect(posts[0]).toMatchObject({ classroom: 'cs', intent: 'update', term_id: HOOK });

    // A delete of a term already gone ends the same way.
    terms = without(HOOK).filter(term => term.id !== RENDER);
    await page.getByRole('button', { name: 'Delete Render' }).click();
    await page
      .getByRole('dialog', { name: 'Delete “Render”?' })
      .getByRole('button', { name: 'Delete term' })
      .click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator(`#term-${RENDER}`)).toHaveCount(0);
    expect(loads()).toBe(3);
  });

  test('the term dialog: Escape closes it and Tab comes back in, wherever focus is', async ({
    page,
  }) => {
    await mountLexiconPage(page, () => data('owner'));
    const trigger = page.getByRole('button', { name: 'New term' });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'New term' });
    // A new term starts at its name, which is empty.
    await expect(dialog.getByLabel('Term', { exact: true })).toBeFocused();
    // Focus outside the box (a click on nothing): Tab goes back in.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate(box => box.contains(document.activeElement))).toBe(true);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await escapesForwarded(page)).toBe(0);
  });

  test('Escape in an open "See also" list closes the list only; the next closes the dialog', async ({
    page,
  }) => {
    await mountLexiconPage(page, () => data('owner'));
    const trigger = page.getByRole('button', { name: 'Edit Hook' });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Edit Hook' });
    // An edit, whose term is named, starts at the definition.
    await expect(dialog.getByLabel('Definition')).toBeFocused();
    const seeAlso = dialog.getByRole('combobox', { name: 'See also' });
    await seeAlso.fill('eff');
    await expect(dialog.getByRole('listbox')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(dialog.getByRole('listbox')).toHaveCount(0);
    await expect(seeAlso).toHaveAttribute('aria-expanded', 'false');
    await expect(seeAlso).toHaveValue('');
    await expect(seeAlso).toBeFocused();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await escapesForwarded(page)).toBe(0);
  });

  test('"See also" in the page’s form: the term’s own list, the class’s other terms', async ({
    page,
  }) => {
    await mountLexiconPage(page, () => data('owner'));
    const posts = await mockPosts(page, '/api/lexicon', [[200, { term: card(TERMS[0]) }]]);
    await page.getByRole('button', { name: 'Edit Effect' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit Effect' });
    await dialog.getByRole('button', { name: 'Remove “Hook” from See also' }).click();
    const seeAlso = dialog.getByRole('combobox', { name: 'See also' });
    await expect(seeAlso).toBeFocused();
    // The term itself is never offered.
    await seeAlso.fill('eff');
    await expect(dialog.getByText('No other term matches.')).toBeVisible();
    await seeAlso.fill('ren');
    await seeAlso.press('Enter');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(posts[0]).toEqual({
      classroom: 'cs',
      intent: 'update',
      term_id: EFFECT,
      term: 'Effect',
      definition: 'Code that runs after a render.',
      aliases: ['side effect'],
      example: null,
      related_ids: [RENDER],
    });
  });
});

test('"See also": the arrow keys keep the highlighted match in sight', async ({ page }) => {
  const many: LexiconPageTerm[] = Array.from({ length: 9 }, (_, i) => ({
    ...TERMS[1],
    id: `0b6d7a52-3c1e-4d8f-9a2b-00000000000${i}`,
    term: `Queue ${i + 1}`,
    aliases: [],
  }));
  await mountLexiconPage(page, () => data('owner', [...TERMS, ...many]));
  await page.getByRole('button', { name: 'New term' }).click();
  const dialog = page.getByRole('dialog', { name: 'New term' });
  const seeAlso = dialog.getByRole('combobox', { name: 'See also' });
  await seeAlso.fill('queue');
  // The listbox's own options (the module select holds options too).
  const options = dialog.getByRole('listbox').getByRole('option');
  await expect(options).toHaveCount(8);
  const inSight = (index: number) =>
    options.nth(index).evaluate(option => {
      const list = option.parentElement!.getBoundingClientRect();
      const box = option.getBoundingClientRect();
      return box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
    });
  expect(await inSight(7)).toBe(false);
  // Up from the first wraps to the last, which comes into view.
  await seeAlso.press('ArrowUp');
  await expect(options.nth(7)).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => inSight(7)).toBe(true);
  await seeAlso.press('ArrowDown');
  await expect.poll(() => inSight(0)).toBe(true);
  await seeAlso.press('Enter');
  await expect(
    dialog.getByRole('button', { name: 'Remove “Queue 1” from See also' })
  ).toBeVisible();
});

// MUTATION: post the entry's top in the frame's view → the frame, too short
// for the Lexicon, has scrolled its own document, so the host scrolls to a
// spot near the top and the entry stays below the screen; this fails.
test('in the webapp’s frame, a jump to a term names its place in the document', async ({
  page,
}) => {
  // An instant scroll, as the browser's own scroll to the address's hash is.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const many: LexiconPageTerm[] = Array.from({ length: 30 }, (_, i) => ({
    ...TERMS[1],
    id: `0b6d7a52-3c1e-4d8f-9a2b-0000000000${String(i).padStart(2, '0')}`,
    term: `Queue ${String(i + 1).padStart(2, '0')}`,
    aliases: [],
  }));
  const target = many[many.length - 1];
  const { frame } = await mountLexiconPage(page, () => data('student', [...TERMS, ...many]), {
    hash: `#term-${target.id}`,
    framed: { height: 300 },
  });
  const jumps = () =>
    page.evaluate(() =>
      (window as unknown as { __posted: Array<Record<string, unknown>> }).__posted.filter(
        message => message.type === 'classmoji:page-scroll'
      )
    );
  await expect.poll(async () => (await jumps()).length).toBe(1);
  const [jump] = await jumps();
  const entry = await frame()!.evaluate(id => {
    const element = document.getElementById(`term-${id}`)!;
    return { top: element.getBoundingClientRect().top + window.scrollY, scrolled: window.scrollY };
  }, target.id);
  // The frame, shorter than the Lexicon, scrolled its own document to the entry.
  expect(entry.scrolled).toBeGreaterThan(0);
  expect(jump).toMatchObject({ lexicon: true, align: 'start' });
  expect(Math.abs(Number(jump.top) - entry.top)).toBeLessThan(1);
});

// MUTATION: post the arrival jump to the handed origin as it is (not through
// `bridgeTarget`) → under an LMS page the browser refuses the target and logs
// it; this fails.
test('framed by another site (an LMS page), the arrival jump posts nothing and logs no refused target', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const logged: string[] = [];
  page.on('console', message => logged.push(message.text()));
  const target = TERMS[1];
  const { frame } = await mountLexiconPage(page, () => data('student'), {
    hash: `#term-${target.id}`,
    framed: { height: 300, under: 'http://lms.harness.test' },
  });
  // The jump ran: the frame scrolled its own document to the entry.
  await expect
    .poll(() => frame()!.evaluate(id => document.activeElement?.id === `term-${id}`, target.id))
    .toBe(true);
  const posted = await page.evaluate(() => (window as unknown as { __posted: unknown[] }).__posted);
  expect(posted).toEqual([]);
  expect(logged.filter(line => /postMessage|target origin/i.test(line))).toEqual([]);
});

test.describe('"Know it" on the Lexicon page', () => {
  test('a tick shows at once and is sent by the class’s slug; a refusal puts it back', async ({
    page,
  }) => {
    await mountLexiconPage(page, () => data('student'));
    const posts = await mockPosts(page, '/api/lexicon-know', [
      [200, { known: true, changed: true }],
      [403, { error: 'This class is read-only', code: 'CLASSROOM_LOCKED' }],
    ]);
    await expect(page.getByText('You know 1 of them.')).toBeVisible();
    const effect = page.getByRole('button', { name: 'Know it: Effect' });
    await effect.click();
    await expect(effect).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('You know 2 of them.')).toBeVisible();
    expect(posts[0]).toEqual({ classroom: 'cs', term_id: EFFECT, known: true });

    const hook = page.getByRole('button', { name: 'Know it: Hook' });
    await hook.click();
    await expect(toast(page)).toContainText('This class is read-only');
    await expect(hook).toHaveAttribute('aria-pressed', 'false');
    await expect(effect).toHaveAttribute('aria-pressed', 'true');
  });

  test('only the last tick of a term counts', async ({ page }) => {
    await mountLexiconPage(page, () => data('student'));
    const answers: Array<() => void> = [];
    await page.route('**/api/lexicon-know', route => {
      const { known } = route.request().postDataJSON() as { known: boolean };
      answers.push(() => void route.fulfill({ json: { known, changed: true } }));
    });
    const effect = page.getByRole('button', { name: 'Know it: Effect' });
    await effect.click();
    await effect.click();
    await expect.poll(() => answers.length).toBe(2);
    // The second (untick) answers first, then the first, late.
    answers[1]();
    answers[0]();
    await page.waitForTimeout(200);
    await expect(effect).toHaveAttribute('aria-pressed', 'false');
  });
});

test.describe('the study deck', () => {
  test('Previous works after the deck of unknown terms comes round again', async ({ page }) => {
    const unknown = TERMS.map(term => ({ ...term, known: false }));
    await mountLexiconPage(page, () => data('student', unknown));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    const previous = page.getByRole('button', { name: 'Previous' });
    await expect(flash).toContainText('1 / 3');
    await expect(previous).toBeDisabled();
    for (let i = 0; i < 3; i += 1) {
      await page.getByRole('button', { name: 'Still learning' }).click();
    }
    await expect(flash).toContainText('Effect');
    await expect(flash).toContainText('1 / 3');
    await expect(previous).toBeEnabled();
    await previous.click();
    await expect(flash).toContainText('Render');
    await expect(flash).toContainText('3 / 3');
  });

  test('a reader who keeps no ticks goes through every term once; Start again starts over', async ({
    page,
  }) => {
    await mountLexiconPage(page, () => data('no-ticks'));
    await page.getByRole('button', { name: 'Study' }).click();
    const previous = page.getByRole('button', { name: 'Previous' });
    await expect(previous).toBeDisabled();
    for (let i = 0; i < 3; i += 1) await page.getByRole('button', { name: 'Next' }).click();
    await expect(page.locator('.lxp-flash')).toContainText('All done');
    await page.getByRole('button', { name: 'Start again' }).click();
    await expect(page.locator('.lxp-flash')).toContainText('1 / 3');
    await expect(previous).toBeDisabled();
  });

  test('going through them all, the arrow keys stay on the cards; ← leaves "All done"', async ({
    page,
  }) => {
    await mountLexiconPage(page, () => data('no-ticks'));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    for (let i = 0; i < 5; i += 1) await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('3 / 3');
    await page.keyboard.press('ArrowLeft');
    await expect(flash).toContainText('2 / 3');
    for (let i = 0; i < 2; i += 1) await page.getByRole('button', { name: 'Next' }).click();
    await expect(flash).toContainText('All done');
    await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('All done');
    await page.keyboard.press('ArrowLeft');
    await expect(flash).toContainText('3 / 3');
  });

  test('a deck key after a click lights no focus ring; Tab still does', async ({ page }) => {
    await mountLexiconPage(page, () => data('student'));
    const outline = (locator: ReturnType<typeof page.locator>) =>
      locator.evaluate(el => getComputedStyle(el).outlineStyle);
    const study = page.getByRole('button', { name: 'Study' });
    await study.click();
    await page.keyboard.press('ArrowRight');
    await expect(study).toBeFocused();
    expect(await outline(study)).toBe('none');
    const flash = page.locator('.lxp-flash');
    await flash.click();
    await page.keyboard.press('ArrowRight');
    await expect(flash).toBeFocused();
    expect(await outline(flash)).toBe('none');
    await page.keyboard.press('Space');
    await page.keyboard.press('Shift');
    await page.keyboard.press('ArrowLeft');
    expect(await outline(flash)).toBe('none');
    const next = page.getByRole('button', { name: 'Still learning' });
    await next.click();
    await page.keyboard.press('ArrowRight');
    await expect(next).toBeFocused();
    expect(await outline(next)).toBe('none');
    await flash.click();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(flash).toBeFocused();
    expect(await outline(flash)).toBe('solid');
  });

  for (const dark of [false, true]) {
    test(`the card says which side shows: data-side, a hidden label, a greyer back (${dark ? 'dark' : 'light'})`, async ({
      page,
    }) => {
      // No fade, so each side's background is read at rest.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await mountLexiconPage(page, () => data('student'), { dark });
      await page.getByRole('button', { name: 'Study' }).click();
      const flash = page.locator('.lxp-flash');
      const label = flash.locator('.lxp-flash-side');
      const live = page.locator('.lxp-study [aria-live="polite"]');
      const background = () => flash.evaluate(el => getComputedStyle(el).backgroundColor);

      await expect(flash).toHaveAttribute('data-side', 'term');
      await expect(label).toHaveText('Term');
      await expect(label).toHaveAttribute('aria-hidden', 'true');
      await expect(live).toHaveCount(1);
      await expect(live).toHaveText('');
      const term = await background();
      const liveHandle = await live.elementHandle();
      const bar = () => flash.evaluate(el => getComputedStyle(el).boxShadow);
      // The green bar: an inset shadow 0px wide on the term side, 4px on the back.
      expect(await bar()).toMatch(/\) 0px 0px 0px 0px inset/);

      await flash.click();
      await expect(flash).toHaveAttribute('data-side', 'definition');
      await expect(label).toHaveText('Definition');
      await expect(label).toHaveAttribute('aria-hidden', 'true');
      await expect.poll(background).not.toBe(term);
      const definition = await background();
      await expect(flash).toHaveAccessibleName('Definition of Effect. Show the term');
      // The one live region outside the card, mounted before the flip, now
      // holds the definition, so a screen reader reads it out.
      await expect(live).toHaveText('Code that runs after a render.');
      expect(await bar()).toMatch(/\) 4px 0px 0px 0px inset/);
      expect(await flash.locator('[aria-live]').count()).toBe(0);

      await page.keyboard.press('Space');
      await expect(flash).toHaveAttribute('data-side', 'term');
      await expect(label).toHaveText('Term');
      await expect.poll(background).toBe(term);
      await expect(live).toHaveText('');

      await page.keyboard.press('Space');
      await expect(flash).toHaveAttribute('data-side', 'definition');
      await expect.poll(background).toBe(definition);
      // The same live region as before the first flip: it was never remounted.
      expect(await live.evaluate((el, h) => el === h, liveHandle)).toBe(true);
    });
  }

  test('a long module title stays on one line and clear of the count, on a phone', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    const long = 'Module 4: State, effects and synchronising with the outside world';
    const terms = TERMS.map(t => (t.module ? { ...t, module: { ...t.module, title: long } } : t));
    await mountLexiconPage(page, () => data('student', terms));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    const title = flash.locator('.lxp-flash-module');
    await expect(title).toHaveAttribute('title', long);
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, right: r.right, left: r.left, height: r.height };
    };
    const t = await title.evaluate(box);
    const c = await flash.locator('.lxp-flash-count').evaluate(box);
    const f = await flash.locator('.lxp-face').evaluate(box);
    expect(await title.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(t.height).toBeLessThan(20);
    expect(t.right).toBeLessThanOrEqual(c.left);
    expect(t.bottom).toBeLessThanOrEqual(f.top);
  });

  test('the side fades in, except under reduced motion; "All done" has no side', async ({
    page,
  }) => {
    await mountLexiconPage(page, () => data('no-ticks'));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    const animation = () =>
      flash.locator('.lxp-face').evaluate(el => getComputedStyle(el).animationName);
    expect(await animation()).not.toBe('none');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await flash.click();
    expect(await animation()).toBe('none');
    for (let i = 0; i < 3; i += 1) await page.getByRole('button', { name: 'Next' }).click();
    await expect(flash).toContainText('All done');
    await expect(flash).not.toHaveAttribute('data-side');
    await expect(flash.locator('.lxp-flash-side')).toHaveCount(0);
    // No label, so no room kept for one.
    expect(await flash.evaluate(el => getComputedStyle(el).paddingBottom)).toBe('28px');
  });
});

/**
 * Keep each animation `Element.animate` starts, paused, so a slide is still
 * there to read however slow the run is (a finished one leaves
 * `getAnimations()`). Before the page loads.
 */
async function holdSlides(page: Page) {
  await page.addInitScript(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, ...args: Parameters<typeof animate>) {
      const animation = animate.apply(this, args);
      animation.pause();
      return animation;
    };
  });
}

interface Slide {
  from: { opacity: string; transform: string };
  to: { opacity: string; transform: string };
  duration: number;
  easing: string;
  playState: string;
}

/** The card's slides (`id` lxp-slide; its CSS transitions left out), oldest first. */
const slides = (page: Page) =>
  page.locator('.lxp-flash').evaluate(el =>
    el
      .getAnimations()
      .filter(animation => animation.id === 'lxp-slide')
      .map(animation => {
        const effect = animation.effect as KeyframeEffect;
        const frames = effect.getKeyframes();
        const timing = effect.getTiming();
        const pick = (frame: ComputedKeyframe) => ({
          opacity: String(frame.opacity),
          transform: String(frame.transform),
        });
        return {
          from: pick(frames[0]),
          to: pick(frames[frames.length - 1]),
          duration: Number(timing.duration),
          easing: String(timing.easing),
          playState: animation.playState,
        } satisfies Slide;
      })
  );

const slideFrom = (px: number) => ({
  from: { opacity: '0', transform: `translateX(${px}px)` },
  to: { opacity: '1', transform: 'none' },
  duration: 200,
  easing: 'ease-out',
  playState: 'paused',
});

test.describe('the study deck’s slide', () => {
  test('forward slides the next card in from the right; back, from the left', async ({ page }) => {
    await holdSlides(page);
    let terms = TERMS.map(term => ({ ...term, known: false }));
    await mountLexiconPage(page, () => data('student', terms));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    // Opening the deck shows the first card without a slide.
    expect(await slides(page)).toEqual([]);

    await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('2 / 3');
    expect(await slides(page)).toEqual([slideFrom(16)]);

    await page.getByRole('button', { name: 'Still learning' }).click();
    await expect(flash).toContainText('3 / 3');
    expect(await slides(page)).toEqual([slideFrom(16)]);

    await page.keyboard.press('ArrowLeft');
    await expect(flash).toContainText('2 / 3');
    expect(await slides(page)).toEqual([slideFrom(-16)]);

    await page.getByRole('button', { name: 'Previous' }).click();
    await expect(flash).toContainText('1 / 3');
    expect(await slides(page)).toEqual([slideFrom(-16)]);

    // "Know it" ticks the term; the next one comes in going forward.
    await mockPosts(page, '/api/lexicon-know', [[200, { known: true, changed: true }]]);
    terms = terms.map(term => (term.id === EFFECT ? { ...term, known: true } : term));
    await page.getByRole('button', { name: 'Know it' }).click();
    await expect(flash).toContainText('1 / 2');
    expect(await slides(page)).toEqual([slideFrom(16)]);
  });

  test('a new slide cancels the last, so holding → never stacks them', async ({ page }) => {
    await holdSlides(page);
    await mountLexiconPage(page, () => data('no-ticks'));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('2 / 3');
    const earlier = await flash.evaluateHandle(el =>
      el.getAnimations().find(animation => animation.id === 'lxp-slide')!
    );
    await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('3 / 3');
    expect(await slides(page)).toEqual([slideFrom(16)]);
    expect(await earlier.evaluate(animation => animation.playState)).toBe('idle');
  });

  test('a held arrow key’s repeats move the card without a slide', async ({ page }) => {
    await holdSlides(page);
    await mountLexiconPage(page, () => data('no-ticks'));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    const repeat = (key: string) =>
      page.evaluate(k => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: k, repeat: true, bubbles: true, cancelable: true })
        );
      }, key);
    // The first keydown slides.
    await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('2 / 3');
    expect(await slides(page)).toEqual([slideFrom(16)]);
    // Its repeats move on at once, and end the slide still running.
    await repeat('ArrowRight');
    await expect(flash).toContainText('3 / 3');
    expect(await slides(page)).toEqual([]);
    await repeat('ArrowLeft');
    await expect(flash).toContainText('2 / 3');
    expect(await slides(page)).toEqual([]);
  });

  test('a module change shows its first card without a slide', async ({ page }) => {
    await holdSlides(page);
    const unknown = TERMS.map(term => ({ ...term, known: false }));
    await mountLexiconPage(page, () => data('student', unknown));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('2 / 3');
    expect(await slides(page)).toEqual([slideFrom(16)]);
    await page
      .getByRole('group', { name: 'Module' })
      .getByRole('button', { name: 'State' })
      .click();
    await expect(flash).toContainText('Effect');
    await expect(flash).toContainText('1 / 1');
    expect(await slides(page)).toEqual([]);
  });

  test('a refused "Know it" puts the card back without a slide', async ({ page }) => {
    await holdSlides(page);
    const unknown = TERMS.map(term => ({ ...term, known: false }));
    await mountLexiconPage(page, () => data('student', unknown));
    let answer!: () => void;
    const answered = new Promise<void>(resolve => (answer = resolve));
    await page.route('**/api/lexicon-know', async route => {
      await answered;
      await route.fulfill({
        status: 403,
        json: { error: 'This class is read-only', code: 'CLASSROOM_LOCKED' },
      });
    });
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    // The tick shows at once: the next card comes in going forward.
    await page.getByRole('button', { name: 'Know it' }).click();
    await expect(flash).toContainText('Hook');
    await expect(flash).toContainText('1 / 2');
    expect(await slides(page)).toEqual([slideFrom(16)]);
    answer();
    await expect(toast(page)).toContainText('This class is read-only');
    await expect(flash).toContainText('Effect');
    await expect(flash).toContainText('1 / 3');
    expect(await slides(page)).toEqual([]);
  });

  test('← from "All done" slides the last card in from the left; Start again, from the right', async ({
    page,
  }) => {
    await holdSlides(page);
    await mountLexiconPage(page, () => data('no-ticks'));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    for (let i = 0; i < 3; i += 1) await page.getByRole('button', { name: 'Next' }).click();
    await expect(flash).toContainText('All done');
    // "All done" itself comes in without a slide.
    expect(await slides(page)).toEqual([]);
    await page.keyboard.press('ArrowLeft');
    await expect(flash).toContainText('3 / 3');
    expect(await slides(page)).toEqual([slideFrom(-16)]);

    await page.getByRole('button', { name: 'Next' }).click();
    await expect(flash).toContainText('All done');
    await page.getByRole('button', { name: 'Start again' }).click();
    await expect(flash).toContainText('1 / 3');
    expect(await slides(page)).toEqual([slideFrom(16)]);
  });

  test('a flip runs no slide and fades the face in; a move keeps the face', async ({ page }) => {
    await holdSlides(page);
    await mountLexiconPage(page, () => data('no-ticks'));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    const face = () => flash.locator('.lxp-face').elementHandle();

    const before = await face();
    await flash.click();
    await expect(flash).toHaveAttribute('data-side', 'definition');
    expect(await slides(page)).toEqual([]);
    // A new face, so its fade runs again.
    const turned = await face();
    expect(await turned!.evaluate((el, old) => el !== old, before)).toBe(true);
    await page.keyboard.press('Space');
    await expect(flash).toHaveAttribute('data-side', 'term');
    expect(await slides(page)).toEqual([]);

    // The detector works: a move does slide, and the face stays put.
    const resting = await face();
    await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('2 / 3');
    expect(await slides(page)).toEqual([slideFrom(16)]);
    expect(await (await face())!.evaluate((el, old) => el === old, resting)).toBe(true);
  });

  test('under reduced motion a move runs no slide', async ({ page }) => {
    await holdSlides(page);
    await mountLexiconPage(page, () => data('no-ticks'));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('2 / 3');
    expect(await slides(page)).toEqual([slideFrom(16)]);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('3 / 3');
    expect(await slides(page)).toEqual([]);
    await page.keyboard.press('ArrowLeft');
    await expect(flash).toContainText('2 / 3');
    expect(await slides(page)).toEqual([]);
  });

  test('after → the card keeps focus: it is the same element, not a new one', async ({ page }) => {
    await mountLexiconPage(page, () => data('student'));
    await page.getByRole('button', { name: 'Study' }).click();
    const flash = page.locator('.lxp-flash');
    await flash.focus();
    const card = await flash.elementHandle();
    await page.keyboard.press('ArrowRight');
    await expect(flash).toContainText('2 / 2');
    await expect(flash).toBeFocused();
    expect(await flash.evaluate((el, old) => el === old, card)).toBe(true);
    await page.keyboard.press('ArrowLeft');
    await expect(flash).toContainText('1 / 2');
    await expect(flash).toBeFocused();
    expect(await flash.evaluate((el, old) => el === old, card)).toBe(true);
  });
});

test.describe('the address and the palette', () => {
  for (const hash of ['#%', '#term-%E0%A4', '#nothing']) {
    test(`a hash that names no term (${hash}) leaves the page as it is`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      await mountLexiconPage(page, () => data('student'), { hash });
      await expect(page.getByRole('heading', { name: 'Lexicon', level: 1 })).toBeVisible();
      await expect(page.locator('.lxp-entry')).toHaveCount(3);
      expect(errors).toEqual([]);
    });
  }

  test('a term’s hash jumps to its entry', async ({ page }) => {
    await mountLexiconPage(page, () => data('student'), { hash: `#term-${HOOK}` });
    await expect(page.locator(`#term-${HOOK}`)).toHaveClass(/is-target/);
  });

  for (const dark of [false, true]) {
    test(`every --lx-* colour the page reads is set (${dark ? 'dark' : 'light'})`, async ({
      page,
    }) => {
      await mountLexiconPage(page, () => data('owner'), { dark });
      const values = await page.locator('.lxp').evaluate(root => {
        const names = new Set<string>();
        for (const sheet of [...document.styleSheets]) {
          for (const rule of [...sheet.cssRules]) {
            for (const match of rule.cssText.matchAll(/var\((--lx-[a-z0-9-]+)/g)) {
              names.add(match[1]);
            }
          }
        }
        const style = getComputedStyle(root);
        return [...names].map(name => [name, style.getPropertyValue(name).trim()]);
      });
      expect(values.length).toBeGreaterThan(10);
      for (const [name, value] of values) expect(value, name).not.toBe('');
      const ink = Object.fromEntries(values)['--lx-ink'];
      expect(ink).toBe(dark ? 'rgba(255, 255, 255, 0.9)' : '#37352f');
    });
  }
});

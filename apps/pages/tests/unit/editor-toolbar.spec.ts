/**
 * The formatting toolbar of the real page editor: it opens on a double click
 * and stays open while its controls are used.
 *
 * It used to be handed an inline component (`() => <FormattingToolbar />`), a
 * new component type on every render of the editor. In a classroom with live
 * editing the editor re-renders as focus moves to the toolbar (the click
 * itself blurs the editor), so React rebuilt the toolbar between the pointer
 * going down and coming up: the click never landed and the toolbar closed.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';

import { mountEditor } from '../helpers/editorHarness.ts';

/**
 * Double click a word, found by its own position, and wait until it is the
 * selection and the toolbar is up. Checking the selection matters: a visible
 * toolbar alone can be the closing copy of the last one (it fades out over
 * 250 ms), and double clicks repeated at one spot within ProseMirror's 500 ms
 * window select the paragraph, then nothing.
 */
const openToolbar = async (page: Page, word = 'Double') => {
  const point = await page.evaluate(word => {
    const node = [...document.querySelectorAll('.bn-inline-content')]
      .flatMap(el => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        while (walker.nextNode()) nodes.push(walker.currentNode as Text);
        return nodes;
      })
      .find(text => text.data.includes(word))!;
    const range = document.createRange();
    const start = node.data.indexOf(word);
    range.setStart(node, start);
    range.setEnd(node, start + word.length);
    const rect = range.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, word);
  await page.mouse.dblclick(point.x, point.y);
  await expect
    .poll(() => page.evaluate(() => getSelection()?.toString()), {
      message: 'the word is selected',
    })
    .toBe(word);
  await expect(page.locator('.bn-toolbar')).toBeVisible();
};

/**
 * Whether the toolbar is on the page for the whole of `ms`, checked every few
 * milliseconds. With the bug it closed about 260 ms after the click.
 */
const toolbarStaysOpen = (page: Page, ms = 600) =>
  page.evaluate(
    ms =>
      new Promise<boolean>(resolve => {
        const end = performance.now() + ms;
        const check = () => {
          if (!document.querySelector('.bn-toolbar')) return resolve(false);
          if (performance.now() >= end) return resolve(true);
          setTimeout(check, 10);
        };
        check();
      }),
    ms
  );

const paragraph = (page: Page, word: string) =>
  page.locator('.bn-block-content', { hasText: word });

type Check = (page: Page, control: Locator) => Promise<void>;
type Expectation =
  | { word?: string; before?: Check; after: Check }
  /** Disabled where the toolbar is opened; the reason is the value. */
  | { disabled: string };

const marks = (tag: string): Expectation => ({
  after: page => expect(page.locator(`.bn-block-content ${tag}:has-text("Double")`)).toHaveCount(1),
});

const aligns = (alignment: string): Expectation => ({
  after: page =>
    expect(paragraph(page, 'Double')).toHaveAttribute('data-text-alignment', alignment),
});

/** The control opens its menu or popover (holding `content`); Escape closes it. */
const opens = (content: (menu: Locator) => Locator): Expectation => ({
  after: async (page, control) => {
    await expect(control).toHaveAttribute('aria-expanded', 'true');
    const menu = page.locator(`[id="${await control.getAttribute('aria-controls')}"]`);
    await expect(menu).toBeVisible();
    await expect(content(menu).first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  },
});

/**
 * What each control of the toolbar must do. A control missing here fails the
 * test, so a control BlockNote adds is not passed over unchecked.
 */
const CONTROLS: Record<string, Expectation> = {
  blockTypeSelect: opens(menu => menu.getByText('Heading 1')),
  bold: marks('strong'),
  italic: marks('em'),
  underline: marks('u'),
  strike: marks('s'),
  // Left is the default, so it is tried on the right-aligned second paragraph.
  alignTextLeft: {
    word: 'Another',
    before: async (page, control) => {
      await expect(paragraph(page, 'Another')).toHaveAttribute('data-text-alignment', 'right');
      await expect(control).toHaveAttribute('aria-pressed', 'false');
    },
    after: async (page, control) => {
      await expect(paragraph(page, 'Another')).not.toHaveAttribute('data-text-alignment');
      await expect(control).toHaveAttribute('aria-pressed', 'true');
    },
  },
  alignTextCenter: aligns('center'),
  alignTextRight: aligns('right'),
  colors: opens(menu => menu.getByText('Background')),
  // Both act on the selected block's place in the tree, and the double-clicked
  // paragraph is the first block (nothing before it to nest under) and is not
  // nested (nothing to unnest from).
  nestBlock: { disabled: 'the first block has no block before it to nest under' },
  unnestBlock: { disabled: 'the first block is not nested' },
  createLink: opens(menu => menu.locator('input[name="url"]')),
};

for (const live of [false, true]) {
  test.describe(live ? 'with live editing' : 'without live editing', () => {
    test('the toolbar is not rebuilt when the editor re-renders', async ({ page }) => {
      await mountEditor(page, { live });
      await openToolbar(page);
      await page.evaluate(() => {
        (document.querySelector('.bn-toolbar') as HTMLElement & { __kept?: boolean }).__kept = true;
        (window as unknown as { __rerender: () => void }).__rerender();
      });
      await page.waitForFunction(
        () => document.querySelector('.site-article')?.getAttribute('data-renders') === '1'
      );
      const kept = await page.evaluate(
        () =>
          (document.querySelector('.bn-toolbar') as (HTMLElement & { __kept?: boolean }) | null)
            ?.__kept ?? false
      );
      expect(kept, 'the same toolbar element is still on the page').toBe(true);
    });

    test('a toolbar control applies its style and the toolbar stays open', async ({ page }) => {
      await mountEditor(page, { live });
      await openToolbar(page);
      await page.locator('.bn-toolbar [data-test="bold"]').click();
      expect(await toolbarStaysOpen(page), 'the toolbar stays open').toBe(true);
      await expect(page.locator('.bn-block-content strong')).toHaveCount(1);
    });

    test('two controls in a row apply both styles without selecting again', async ({ page }) => {
      await mountEditor(page, { live });
      await openToolbar(page);
      await page.locator('.bn-toolbar [data-test="bold"]').click();
      expect(await toolbarStaysOpen(page), 'the toolbar stays open after bold').toBe(true);
      await page.locator('.bn-toolbar [data-test="italic"]').click();
      expect(await toolbarStaysOpen(page), 'the toolbar stays open after italic').toBe(true);
      await expect(page.locator('.bn-block-content strong:has-text("Double")')).toHaveCount(1);
      await expect(page.locator('.bn-block-content em:has-text("Double")')).toHaveCount(1);
    });
  });
}

test('every control of the toolbar does its job and leaves it open', async ({ page }) => {
  await mountEditor(page, { live: true });
  await openToolbar(page);
  // A hovered control's tooltip is drawn inside the toolbar too; it is no control.
  const names = await page
    .locator('.bn-toolbar > :not(.mantine-Tooltip-tooltip)')
    .evaluateAll(controls =>
      controls.map(
        (control, i) =>
          control.getAttribute('data-test') ??
          (i === 0 && control.getAttribute('aria-haspopup') === 'menu'
            ? 'blockTypeSelect'
            : `unnamed control ${i}`)
      )
    );
  expect(
    names.filter(name => !(name in CONTROLS)),
    'every control has an expectation'
  ).toEqual([]);

  let exercised = 0;
  for (const name of names) {
    const expected = CONTROLS[name];
    // A fresh editor for each control: no menu, mark or selection is left over
    // from the one before.
    await mountEditor(page, { live: true });
    await openToolbar(page, 'word' in expected ? expected.word : undefined);
    // By name, not position: a hovered control's tooltip is inserted among
    // the toolbar's children and moves the ones after it along.
    const control = page.locator(
      name === 'blockTypeSelect'
        ? '.bn-toolbar > [aria-haspopup="menu"]:not([data-test])'
        : `.bn-toolbar > [data-test="${name}"]`
    );
    await expect(control, name).toHaveCount(1);
    if ('disabled' in expected) {
      await expect(control, `${name} is disabled: ${expected.disabled}`).toBeDisabled();
      continue;
    }
    await expected.before?.(page, control);
    await control.click();
    expect(await toolbarStaysOpen(page), `the toolbar stays open after ${name}`).toBe(true);
    await expected.after(page, control);
    exercised++;
  }
  expect(exercised, 'controls clicked and checked').toBeGreaterThanOrEqual(10);
});

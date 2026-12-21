/**
 * The block comment button (`CommentsHost`) shows for a mouse hovering a
 * block, and for a touch or a pen only after a tap on the block itself.
 *
 * A tap on iOS sends a mousemove before its click, and Safari drops the
 * click when that mousemove changes the page, so a button drawn on mousemove
 * made a link in a page take two taps. Chromium does not drop the click, so
 * these specs check the gate (what each kind of pointer draws), not Safari.
 */
import { expect, test, type Page } from '@playwright/test';

import { mountEditor } from '../helpers/editorHarness.ts';

test.use({ hasTouch: true });

const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const BLOCKS = [
  {
    id: 'with-link',
    type: 'paragraph',
    props: {},
    content: [
      text('Read '),
      { type: 'link', href: 'https://example.com/', content: [text('the guide')] },
      text(' first.'),
    ],
    children: [],
  },
  {
    id: 'plain',
    type: 'paragraph',
    props: {},
    content: [text('A plain paragraph with nothing to click in it.')],
    children: [],
  },
];

const button = (page: Page) => page.locator('.pg-comment-block-button');

/** The centre of `selector`'s box, in viewport pixels. */
async function centre(page: Page, selector: string) {
  const box = (await page.locator(selector).first().boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Every pointermove's pointerType and every mousemove, from now on. */
async function recordMoves(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __moves: string[] }).__moves = seen;
    document.addEventListener('pointermove', e => seen.push(`pointer:${e.pointerType}`), true);
    document.addEventListener('mousemove', () => seen.push('mouse'), true);
  });
}
const moves = (page: Page) =>
  page.evaluate(() => (window as unknown as { __moves: string[] }).__moves);

test.beforeEach(async ({ page }) => {
  // The link may be followed: nothing leaves the harness.
  await page.context().route('https://example.com/**', route => route.fulfill({ body: '' }));
  await mountEditor(page, { blocks: BLOCKS, comments: true });
  // The pointer starts outside the editor.
  await page.mouse.move(1, 1);
  await expect(button(page)).toHaveCount(0);
});

test('a mouse over a block shows its comment button, and leaving hides it', async ({ page }) => {
  const at = await centre(page, '.bn-block[data-id="plain"] .bn-inline-content');
  await page.mouse.move(at.x, at.y);
  await expect(button(page)).toHaveCount(1);
  await page.mouse.move(1, 1);
  await expect(button(page)).toHaveCount(0);
});

test('a tap on a link reaches the link with no comment button drawn, though the tap sends a mousemove', async ({
  page,
}) => {
  await recordMoves(page);
  const before = page.url();
  // The click reaching the link (window, capture phase: before any handler
  // of the page's own), and whether a button was drawn at any point of the
  // tap: drawing one is what makes Safari drop the click.
  await page.evaluate(() => {
    const clicks: { onLink: boolean; buttons: number }[] = [];
    (window as unknown as { __clicks: typeof clicks }).__clicks = clicks;
    const drawn = { ever: false };
    (window as unknown as { __drawn: typeof drawn }).__drawn = drawn;
    new MutationObserver(() => {
      if (document.querySelector('.pg-comment-block-button')) drawn.ever = true;
    }).observe(document.body, { childList: true, subtree: true });
    window.addEventListener(
      'click',
      e =>
        clicks.push({
          onLink: Boolean((e.target as Element).closest('a[href]')),
          buttons: document.querySelectorAll('.pg-comment-block-button').length,
        }),
      true
    );
  });
  const at = await centre(page, '.bn-block[data-id="with-link"] a');
  await page.touchscreen.tap(at.x, at.y);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __clicks: unknown[] }).__clicks))
    .toEqual([{ onLink: true, buttons: 0 }]);
  // The tap's own mousemove, which a mousemove listener would have acted on.
  expect(await moves(page)).toContain('mouse');
  expect(await moves(page)).not.toContain('pointer:mouse');
  // Still the harness's own document (the editor follows no link on a tap).
  expect(page.url()).toBe(before);
  await page.waitForTimeout(200);
  expect(
    await page.evaluate(() => (window as unknown as { __drawn: { ever: boolean } }).__drawn.ever)
  ).toBe(false);
});

test("a bare mousemove, which iOS sends before a tap's click, draws no comment button", async ({
  page,
}) => {
  await page.evaluate(() => {
    const target = document.querySelector('.bn-block[data-id="with-link"] a')!;
    target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
  });
  await page.waitForTimeout(200);
  await expect(button(page)).toHaveCount(0);
});

test('a touch moving over a block shows no comment button', async ({ page }) => {
  // A finger dragging across the page: pointermoves of type touch.
  await page.evaluate(() => {
    const target = document.querySelector('.bn-block[data-id="plain"] .bn-inline-content')!;
    for (let i = 0; i < 3; i++)
      target.dispatchEvent(
        new PointerEvent('pointermove', { pointerType: 'touch', bubbles: true, isPrimary: true })
      );
  });
  await page.waitForTimeout(200);
  await expect(button(page)).toHaveCount(0);
});

test('a pen hovering a block shows no comment button', async ({ page }) => {
  await recordMoves(page);
  const at = await centre(page, '.bn-block[data-id="plain"] .bn-inline-content');
  const cdp = await page.context().newCDPSession(page);
  for (const dx of [0, 4, 8]) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: at.x + dx,
      y: at.y,
      pointerType: 'pen',
    });
  }
  await expect.poll(() => moves(page)).toContain('pointer:pen');
  await page.waitForTimeout(200);
  await expect(button(page)).toHaveCount(0);
});

test('a tap on a block (not on a link) shows its button, and a tap on that starts a block thread', async ({
  page,
}) => {
  const at = await centre(page, '.bn-block[data-id="plain"] .bn-inline-content');
  await page.touchscreen.tap(at.x, at.y);
  await expect(button(page)).toHaveCount(1);
  const on = await centre(page, '.pg-comment-block-button');
  await page.touchscreen.tap(on.x, on.y);
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __startedThreads: unknown[] }).__startedThreads)
    )
    .toEqual([{ blockId: 'plain', quote: null, quoteOccurrence: 0 }]);
});

/** Show the plain block's button with a tap, as a touch reader does. */
async function tapPlain(page: Page) {
  const at = await centre(page, '.bn-block[data-id="plain"] .bn-inline-content');
  await page.touchscreen.tap(at.x, at.y);
  await expect(button(page)).toHaveCount(1);
}

test('a tap on a link hides a button a tap showed', async ({ page }) => {
  await tapPlain(page);
  const at = await centre(page, '.bn-block[data-id="with-link"] a');
  await page.touchscreen.tap(at.x, at.y);
  await expect(button(page)).toHaveCount(0);
});

test('a tap off every block hides a button a tap showed', async ({ page }) => {
  await tapPlain(page);
  // A point inside the comments host's root but in no block (the editor's
  // empty space below its last block).
  const off = await page.evaluate(() => {
    const root = document.querySelector('.pg-comments-anchor')!.parentElement!;
    const box = root.getBoundingClientRect();
    const x = box.left + box.width / 2;
    for (let y = box.bottom - 2; y > box.top; y -= 4) {
      const hit = document.elementFromPoint(x, y);
      if (hit && root.contains(hit) && !hit.closest('.bn-block-outer[data-id]')) return { x, y };
    }
    return null;
  });
  expect(off).not.toBeNull();
  await page.touchscreen.tap(off!.x, off!.y);
  await expect(button(page)).toHaveCount(0);
});

test('a touch the browser cancels (a scroll, a long press) leaves no touch behind for a later click', async ({
  page,
}) => {
  await page.evaluate(() => {
    const target = document.querySelector('.bn-block[data-id="plain"] .bn-inline-content')!;
    const pointer = { pointerType: 'touch', bubbles: true, isPrimary: true };
    target.dispatchEvent(new PointerEvent('pointerdown', pointer));
    target.dispatchEvent(new PointerEvent('pointercancel', pointer));
    // A click with no pointer type of its own (a browser whose clicks carry none).
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await page.waitForTimeout(200);
  await expect(button(page)).toHaveCount(0);
});

test("the last pointer down wins over the click's own type, which iOS Safari reports as mouse after a tap", async ({
  page,
}) => {
  // What iOS Safari 27 sends for a tap (seen in the Simulator): pointerdown
  // "touch", then a click whose pointerType is "mouse".
  await page.evaluate(() => {
    const target = document.querySelector('.bn-block[data-id="plain"] .bn-inline-content')!;
    target.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }));
    target.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', bubbles: true }));
    target.dispatchEvent(new PointerEvent('click', { pointerType: 'mouse', bubbles: true }));
  });
  await expect(button(page)).toHaveCount(1);
});

test("with no pointer down before it, a click's own touch type shows the button", async ({
  page,
}) => {
  await page.evaluate(() => {
    const target = document.querySelector('.bn-block[data-id="plain"] .bn-inline-content')!;
    target.dispatchEvent(new PointerEvent('click', { pointerType: 'touch', bubbles: true }));
  });
  await expect(button(page)).toHaveCount(1);
});

/** The plain block's content box. */
const plainContent = (page: Page) =>
  page.locator('.bn-block-outer[data-id="plain"] > .bn-block > .bn-block-content');

test('a scroll hides a button a tap showed: the window, or any scrolling box', async ({ page }) => {
  // Room to scroll the window.
  await page.addStyleTag({ content: 'body { min-height: 3000px; }' });
  await tapPlain(page);
  await page.waitForTimeout(500);
  await page.evaluate(() => window.scrollBy(0, 40));
  await expect(button(page)).toHaveCount(0);
  // A box of the page scrolling (its scroll event does not bubble).
  await page.evaluate(() => window.scrollTo(0, 0));
  await tapPlain(page);
  await page.waitForTimeout(500);
  await page.evaluate(() =>
    document.querySelector('.site-article')!.dispatchEvent(new Event('scroll'))
  );
  await expect(button(page)).toHaveCount(0);
});

test('a scroll right after the tap (the editor scrolling its caret into view) leaves the button', async ({
  page,
}) => {
  await page.addStyleTag({ content: 'body { min-height: 3000px; }' });
  await tapPlain(page);
  await page.evaluate(() => window.scrollBy(0, 40));
  await page.waitForTimeout(200);
  await expect(button(page)).toHaveCount(1);
});

test("a scroll leaves a mouse's button as it was", async ({ page }) => {
  await page.addStyleTag({ content: 'body { min-height: 3000px; }' });
  const at = await centre(page, '.bn-block[data-id="plain"] .bn-inline-content');
  await page.mouse.move(at.x, at.y);
  await expect(button(page)).toHaveCount(1);
  await page.evaluate(() =>
    document.querySelector('.site-article')!.dispatchEvent(new Event('scroll'))
  );
  await page.waitForTimeout(200);
  await expect(button(page)).toHaveCount(1);
});

test('a thread arriving on the block takes the place of a button a tap showed', async ({
  page,
}) => {
  await tapPlain(page);
  // Another reader's thread, delivered live: the block gets its bubble.
  await page.evaluate(() =>
    (
      window as unknown as { __publishCounts: (counts: Record<string, number>) => void }
    ).__publishCounts({ plain: 1 })
  );
  await expect(page.locator('.bn-block-outer[data-id="plain"].pg-comment-block')).toHaveCount(1);
  await expect(button(page)).toHaveCount(0);
});

test('a button a tap showed follows its block when the page above it grows', async ({ page }) => {
  await tapPlain(page);
  const offset = async () => {
    const content = (await plainContent(page).boundingBox())!;
    const shown = (await button(page).boundingBox())!;
    return { content: content.y, button: shown.y - content.y };
  };
  const before = await offset();
  // The block above grows (an image loading, a toggle opening): no pointer
  // moves, no width changes, and the editor's host, held at its minimum
  // height, does not grow (only the editor's blocks do).
  // (A stylesheet: the editor puts back its own DOM when that is changed.)
  await page.addStyleTag({
    content:
      '.bn-block-outer[data-id="with-link"] > .bn-block > .bn-block-content { padding-top: 120px; }',
  });
  await expect.poll(async () => (await offset()).content).toBeGreaterThan(before.content + 100);
  await expect.poll(async () => (await offset()).button).toBeCloseTo(before.button, 0);
  await expect(button(page)).toHaveCount(1);
});

test('a button a tap showed goes with its block', async ({ page }) => {
  await tapPlain(page);
  // The caret to the block's start, then Backspace joins it to the block
  // above: no pointer event, and the shown block is gone.
  await page.evaluate(() => {
    const text = document.querySelector(
      '.bn-block[data-id="plain"] .bn-inline-content'
    )!.firstChild!;
    const editor = document.querySelector('.bn-editor') as HTMLElement;
    editor.focus();
    document.getSelection()!.collapse(text, 0);
  });
  // Home as well: wherever in the (one-line) block the caret landed, it is
  // now at its start, even if the editor had not read the selection yet.
  await page.keyboard.press('Home');
  await page.keyboard.press('Backspace');
  await expect(page.locator('.bn-block-outer[data-id="plain"]')).toHaveCount(0);
  await expect(button(page)).toHaveCount(0);
});

test.describe('in the reader', () => {
  const READER_BLOCKS = [
    {
      id: 'heading',
      type: 'heading',
      props: { level: 2, checkable: true },
      content: [text('A section to tick')],
      children: [],
    },
    ...BLOCKS,
  ];

  test.beforeEach(async ({ page }) => {
    await mountEditor(page, { blocks: READER_BLOCKS, comments: true, reader: true });
    await page.mouse.move(1, 1);
  });

  test('one tap on a link reaches it (the reader follows links), with no button drawn', async ({
    page,
  }) => {
    const drawn = { ever: false };
    await page.exposeFunction('__buttonDrawn', () => (drawn.ever = true));
    await page.evaluate(() => {
      new MutationObserver(() => {
        if (document.querySelector('.pg-comment-block-button'))
          (window as unknown as { __buttonDrawn: () => void }).__buttonDrawn();
      }).observe(document.body, { childList: true, subtree: true });
    });
    const at = await centre(page, '.bn-block[data-id="with-link"] a');
    // The reader opens a link in a new tab.
    const opened = page.context().waitForEvent('page');
    await page.touchscreen.tap(at.x, at.y);
    expect((await opened).url()).toBe('https://example.com/');
    expect(drawn.ever).toBe(false);
    await expect(button(page)).toHaveCount(0);
  });

  test("a tap on a section's tick box ticks it and hides a button a tap showed", async ({
    page,
  }) => {
    await tapPlain(page);
    const box = await centre(page, '.pg-section-check');
    await page.touchscreen.tap(box.x, box.y);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __toggled: string[] }).__toggled))
      .toEqual(['heading']);
    await expect(button(page)).toHaveCount(0);
  });
});

test.describe('a block with a control in its top-right corner', () => {
  const CODE_BLOCKS = [
    {
      id: 'code',
      type: 'codeBlock',
      props: { language: 'javascript' },
      content: [text('const answer = 42;')],
      children: [],
    },
    ...BLOCKS,
  ];
  const tapCode = async (page: Page) => {
    const at = await centre(page, '.bn-block[data-id="code"] code');
    await page.touchscreen.tap(at.x, at.y);
  };

  test.beforeEach(async ({ page }) => {
    await mountEditor(page, { blocks: CODE_BLOCKS, comments: true });
    await page.mouse.move(1, 1);
    await expect(page.locator('.bn-block[data-id="code"] .bn-copy-toggle')).toHaveCount(1);
  });

  test('in the corner layout, a tap on a code block shows no button over its Copy control', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 680, height: 900 });
    await expect(page.locator('[data-comment-bubbles="inside"]')).toHaveCount(1);
    await tapCode(page);
    await page.waitForTimeout(200);
    await expect(button(page)).toHaveCount(0);
    // Other blocks still get one.
    await tapPlain(page);
  });

  test('with the button in the margin, a tap on a code block shows it there', async ({ page }) => {
    await expect(page.locator('[data-comment-bubbles="outside"]')).toHaveCount(1);
    await tapCode(page);
    await expect(button(page)).toHaveCount(1);
  });
});

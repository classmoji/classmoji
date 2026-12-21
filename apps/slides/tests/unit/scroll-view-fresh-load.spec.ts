/**
 * A phone's scroll view, with the installed reveal.js engine in a real
 * browser:
 *
 *  - a deck opened again in the same tab starts at its first slide. reveal
 *    stores the scroll view's position in session storage as it scrolls and
 *    puts it back whenever its scroll view starts, so on its own a deck
 *    scrolled to its second slide once opens there the next time (in the
 *    reader's frame: the second slide, part of the first above it). The
 *    viewer forgets that position before reveal starts
 *    (`forgetRevealScrollPosition`);
 *  - turned sideways (the slide view), moved on a slide and turned upright,
 *    the scroll view shows every slide: reveal leaves `hidden` on the slides
 *    the slide view hid, and global.css's rule keeps Tailwind's preflight from
 *    hiding them (scroll-view-hidden.spec.ts has the cascade itself);
 *  - and it shows the slide the slide view was on. As its scroll view
 *    starts, reveal scrolls to that slide, then puts back the scroll position
 *    it last stored in this tab, and the scroll event that follows marks
 *    current the slide at the top of it. The viewer scrolls to the slide
 *    view's slide as the scroll view starts, and once more two frames on
 *    unless the reader has scrolled or its deck was replaced
 *    (`onScrollViewStart`, `carrySlideIntoScrollView`), on a bare deck and
 *    on one as the viewer has it (a navbar, a vertical stack, hash and
 *    history on).
 *
 * The page holds Tailwind's preflight in its layer, the installed reveal.css
 * and reveal.js, and global.css's rule as global.css holds it.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';

import {
  carrySlideIntoScrollView,
  forgetRevealScrollPosition,
  onScrollViewStart,
  scrollToSlidePage,
  showSlideInScrollView,
  slideAt,
} from '../../app/utils/scrollViewHash.ts';

test.use({ channel: 'chrome' });

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const PREFLIGHT = readFileSync(require.resolve('tailwindcss/preflight.css'), 'utf8');
const REVEAL_CSS = readFileSync(require.resolve('reveal.js/reveal.css'), 'utf8');
const REVEAL_JS = readFileSync(
  path.join(path.dirname(require.resolve('reveal.js/reveal.css')), 'reveal.js'),
  'utf8'
);
const GLOBAL_CSS = readFileSync(path.resolve(here, '../../app/styles/global.css'), 'utf8');
const OWN_RULE = (() => {
  const rule =
    /@layer [\w-]+ \{\s*\.reveal-scroll \.scroll-page section\[hidden\] \{[^}]*\}\s*\}/.exec(
      GLOBAL_CSS
    );
  if (!rule) throw new Error('global.css has no rule for the scroll view’s hidden slides');
  return rule[0];
})();

const ORIGIN = 'https://cm-scroll-view.test';
const SLIDES = ['One', 'Two', 'Three', 'Four'];
const PHONE = { width: 390, height: 844 };
const SIDEWAYS = { width: 844, height: 390 };

const DOCUMENT = `<!DOCTYPE html><html><head>
<style>@layer theme, base, components, utilities;
@layer base {
${PREFLIGHT}
}
${REVEAL_CSS}
${OWN_RULE}</style>
<script src="/reveal.js"></script>
</head><body>
<div class="reveal"><div class="slides">${SLIDES.map(t => `<section><h2>${t}</h2></section>`).join('')}</div></div>
</body></html>`;

async function openDeckPage(page: Page, viewport: { width: number; height: number }) {
  await page.route(`${ORIGIN}/**`, routed =>
    new URL(routed.request().url()).pathname === '/reveal.js'
      ? routed.fulfill({ contentType: 'text/javascript', body: REVEAL_JS })
      : routed.fulfill({ contentType: 'text/html', body: DOCUMENT })
  );
  await page.setViewportSize(viewport);
  await page.goto(`${ORIGIN}/deck`);
}

/** Start reveal as the viewer does (the options that bear on this), and let it settle. */
async function startReveal(page: Page) {
  await page.evaluate(async () => {
    const Reveal = (window as unknown as { Reveal: new (options: object) => unknown }).Reveal;
    const deck = new Reveal({ hash: false, center: true, transition: 'none' }) as {
      initialize(): Promise<void>;
    };
    (window as unknown as { deck: unknown }).deck = deck;
    await deck.initialize();
  });
  await page.waitForTimeout(300);
}

/** The scroll view's state: whether it is on, and the index of the page at its top. */
const scrollState = (page: Page) =>
  page.evaluate(() => {
    const viewport = document.querySelector('.reveal-viewport')!;
    const pages = [...document.querySelectorAll('.scroll-page')];
    const top = viewport.getBoundingClientRect().top;
    return {
      scrollView: viewport.classList.contains('reveal-scroll'),
      topPage: pages.findIndex(p => p.getBoundingClientRect().bottom > top + 1),
    };
  });

/** Scroll to the second slide's page and let reveal store the position, then open the deck again. */
async function scrollToSecondSlideAndReopen(page: Page) {
  await startReveal(page);
  expect(await scrollState(page)).toEqual({ scrollView: true, topPage: 0 });
  await page.evaluate(() => {
    const viewport = document.querySelector('.reveal-viewport')!;
    viewport.scrollTop = (document.querySelectorAll('.scroll-page')[1] as HTMLElement).offsetTop;
  });
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('reveal-scroll-top')))
    .not.toBeNull();
  expect(await scrollState(page)).toEqual({ scrollView: true, topPage: 1 });
  await page.reload();
}

test('reveal on its own opens a deck again where its scroll view was left (the premise)', async ({
  page,
}) => {
  await openDeckPage(page, PHONE);
  await scrollToSecondSlideAndReopen(page);
  await startReveal(page);
  expect(await scrollState(page)).toEqual({ scrollView: true, topPage: 1 });
});

// MUTATION: make forgetRevealScrollPosition remove nothing (or drop its call
// before reveal starts) → the deck opens at its second slide; this fails.
test('with the stored position forgotten first, a deck opened again starts at its first slide', async ({
  page,
}) => {
  await openDeckPage(page, PHONE);
  await scrollToSecondSlideAndReopen(page);
  await page.evaluate(`(${forgetRevealScrollPosition.toString()})()`);
  await startReveal(page);
  expect(await scrollState(page)).toEqual({ scrollView: true, topPage: 0 });
});

// MUTATION: call it after reveal starts, or before an await that lets a
// stored position back in first → this fails.
test('the viewer forgets it right before reveal starts, in the same turn', () => {
  const source = readFileSync(path.resolve(here, '../../app/components/RevealSlides.tsx'), 'utf8');
  const forget = source.indexOf('forgetRevealScrollPosition();');
  const start = source.indexOf('new Reveal(deckRef.current');
  expect(forget).toBeGreaterThan(-1);
  expect(start).toBeGreaterThan(forget);
  expect(source.slice(forget, start)).not.toMatch(/\bawait\b/);
  expect(source.match(/new Reveal\(/g)).toHaveLength(1);
});

// MUTATION: take global.css's rule out of `@layer base` → the slides the
// slide view hid stay `display: none` in the scroll view; this fails.
test('sideways, a slide on, then upright: the scroll view shows every slide', async ({ page }) => {
  await openDeckPage(page, SIDEWAYS);
  await startReveal(page);
  await page.evaluate(() =>
    (window as unknown as { deck: { slide(h: number): void } }).deck.slide(2)
  );
  const hiddenBefore = await page.evaluate(() =>
    [...document.querySelectorAll('.slides section')].map(s => s.hasAttribute('hidden'))
  );
  // The slide view hid every slide but the current one.
  expect(hiddenBefore).toEqual([true, true, false, true]);

  await page.setViewportSize(PHONE);
  await expect.poll(async () => (await scrollState(page)).scrollView).toBe(true);
  const sections = await page.evaluate(() =>
    [...document.querySelectorAll('.scroll-page section')].map(s => ({
      hidden: s.hasAttribute('hidden'),
      display: getComputedStyle(s).display,
    }))
  );
  expect(sections.some(s => s.hidden)).toBe(true);
  expect(sections.map(s => s.display)).toEqual(['block', 'block', 'block', 'block']);
});

// MUTATION: drop the viewer's `carrySlideIntoScrollView` (or its stop on
// unmount, or its live check) → this fails.
test("the viewer shows the slide view's slide as the scroll view starts, and stops on unmount", () => {
  const source = readFileSync(path.resolve(here, '../../app/components/RevealSlides.tsx'), 'utf8');
  const start = source.indexOf('await deck.initialize();');
  const watch = source.indexOf(
    'stopScrollViewStart = carrySlideIntoScrollView(deck, () => revealRef.current === deck);'
  );
  expect(start).toBeGreaterThan(-1);
  expect(watch).toBeGreaterThan(start);
  expect(source).toContain('stopScrollViewStart?.();');
});

/** The slide view's slide to the top as the scroll view starts (`onScrollViewStart`, without the viewer's second scroll). */
const watchScrollViewStart = (page: Page) =>
  page.evaluate(`(() => {
    const onScrollViewStart = ${onScrollViewStart.toString()};
    const scrollToSlidePage = ${scrollToSlidePage.toString()};
    const slideAt = ${slideAt.toString()};
    const deck = window.deck;
    onScrollViewStart(deck, ({ h, v }) =>
      scrollToSlidePage(deck.getViewportElement(), slideAt(deck.getSlidesElement(), h, v))
    );
  })()`);

/** Upright, scrolled down and back to the first slide (reveal stores that position), then sideways and on to the second slide, then upright again. */
async function turnSidewaysMoveOnAndBack(page: Page, watch = false) {
  await startReveal(page);
  if (watch) await watchScrollViewStart(page);
  await page.evaluate(() => {
    const viewport = document.querySelector('.reveal-viewport')!;
    viewport.scrollTop = (document.querySelectorAll('.scroll-page')[2] as HTMLElement).offsetTop;
  });
  await expect
    .poll(() => page.evaluate(() => Number(sessionStorage.getItem('reveal-scroll-top'))))
    .toBeGreaterThan(0);
  await page.evaluate(() => {
    document.querySelector('.reveal-viewport')!.scrollTop = 0;
  });
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('reveal-scroll-top')))
    .toBe('0');
  expect(await scrollState(page)).toEqual({ scrollView: true, topPage: 0 });

  await page.setViewportSize(SIDEWAYS);
  await expect.poll(async () => (await scrollState(page)).scrollView).toBe(false);
  await page.evaluate(() =>
    (window as unknown as { deck: { slide(h: number): void } }).deck.slide(1)
  );
  await page.setViewportSize(PHONE);
  await expect.poll(async () => (await scrollState(page)).scrollView).toBe(true);
  await page.waitForTimeout(300);
}

test('reveal on its own shows the position it stored, not the slide the slide view was on (the premise)', async ({
  page,
}) => {
  await openDeckPage(page, PHONE);
  await turnSidewaysMoveOnAndBack(page);
  expect(await scrollState(page)).toEqual({ scrollView: true, topPage: 0 });
});

// MUTATION: make onScrollViewStart call nothing (or call `onStart` when the
// scroll view ends) → the first slide shows; this fails.
test('sideways, on to the second slide, then upright: the scroll view shows the second slide', async ({
  page,
}) => {
  await openDeckPage(page, PHONE);
  await turnSidewaysMoveOnAndBack(page, true);
  expect(await scrollState(page)).toEqual({ scrollView: true, topPage: 1 });
  // The slide reveal holds as current is the one shown.
  expect(
    await page.evaluate(
      () => (window as unknown as { deck: { getIndices(): { h: number } } }).deck.getIndices().h
    )
  ).toBe(1);
});

// MUTATION: leave out taking the scroll view's slide as the slide view
// starts → the first slide shows; this fails.
test('upright on the third slide, sideways and upright again with no move: the third slide', async ({
  page,
}) => {
  await openDeckPage(page, PHONE);
  await startReveal(page);
  await watchScrollViewStart(page);
  await page.evaluate(() => {
    const viewport = document.querySelector('.reveal-viewport')!;
    viewport.scrollTop = (document.querySelectorAll('.scroll-page')[2] as HTMLElement).offsetTop;
  });
  await expect.poll(async () => (await scrollState(page)).topPage).toBe(2);
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { deck: { getIndices(): { h: number } } }).deck.getIndices().h
      )
    )
    .toBe(2);
  await page.setViewportSize(SIDEWAYS);
  await expect.poll(async () => (await scrollState(page)).scrollView).toBe(false);
  await page.setViewportSize(PHONE);
  await expect.poll(async () => (await scrollState(page)).scrollView).toBe(true);
  await page.waitForTimeout(300);
  expect(await scrollState(page)).toEqual({ scrollView: true, topPage: 2 });
});

/**
 * The viewer's deck as it stands: under a navbar (the padding atop
 * `.reveal-container`, the container joining the page flow in the scroll
 * view, as global.css has it), a vertical stack, and reveal's hash and
 * history on. reveal snaps the scroll view to a page's top (`scrollSnap`, the
 * viewer keeps its default), so the page shown is the one at the viewport's
 * top, whatever the navbar offset `showSlideInScrollView` takes off.
 */
const NAVBAR = 56;
const VIEWER_DOCUMENT = `<!DOCTYPE html><html><head>
<style>@layer theme, base, components, utilities;
@layer base {
${PREFLIGHT}
}
${REVEAL_CSS}
${OWN_RULE}
.reveal-container { position: fixed; inset: 0; padding-top: ${NAVBAR}px; }
.reveal-container .reveal { height: 100%; }
.reveal-scroll .reveal-container { position: static; inset: auto; height: auto; }
.reveal-scroll .reveal-container .reveal { height: auto; }</style>
<script src="/reveal.js"></script>
</head><body><div class="reveal-container">
<div class="reveal"><div class="slides">
<section><h2>One</h2></section>
<section><section><h2>Two</h2></section><section><h2>Two, below</h2></section></section>
<section><h2>Three</h2></section>
<section><h2>Four</h2></section>
</div></div></div>
</body></html>`;

/** The slides of the viewer's deck as the scroll view's pages hold them: h/v. */
const PAGES = ['0/0', '1/0', '1/1', '2/0', '3/0'];

async function openViewerDeck(page: Page) {
  await page.route(`${ORIGIN}/**`, routed =>
    new URL(routed.request().url()).pathname === '/reveal.js'
      ? routed.fulfill({ contentType: 'text/javascript', body: REVEAL_JS })
      : routed.fulfill({ contentType: 'text/html', body: VIEWER_DOCUMENT })
  );
  await page.setViewportSize(PHONE);
  await page.goto(`${ORIGIN}/deck`);
  await page.evaluate(async () => {
    const Reveal = (window as unknown as { Reveal: new (options: object) => unknown }).Reveal;
    const deck = new Reveal({ hash: true, history: true, center: true, transition: 'none' }) as {
      initialize(): Promise<void>;
    };
    (window as unknown as { deck: unknown }).deck = deck;
    await deck.initialize();
  });
  await page.waitForTimeout(300);
}

/**
 * As the viewer does (`carrySlideIntoScrollView`), its deck live while
 * `window.live` is not false. `then`, run as the scroll view starts right
 * after it (a later observer of the same change), is what happens next.
 */
const carry = (page: Page, then = '') =>
  page.evaluate(`(() => {
    ${slideAt.toString()}
    ${scrollToSlidePage.toString()}
    ${showSlideInScrollView.toString()}
    ${onScrollViewStart.toString()}
    ${carrySlideIntoScrollView.toString()}
    const deck = window.deck;
    carrySlideIntoScrollView(deck, () => window.live !== false);
    let scrollView = deck.isScrollView();
    new MutationObserver(() => {
      const now = deck.isScrollView();
      if (now && !scrollView) { ${then} }
      scrollView = now;
    }).observe(deck.getViewportElement(), { attributes: true, attributeFilter: ['class'] });
  })()`);

/** The scroll view's page at its top. */
const topPage = async (page: Page) => (await scrollState(page)).topPage;

/** Scroll the scroll view so page `index` starts right under the navbar. */
const scrollToPage = (index: number) => `{
  const viewport = document.querySelector('.reveal-viewport');
  const page = document.querySelectorAll('.scroll-page')[${index}];
  viewport.scrollTop += page.getBoundingClientRect().top - viewport.getBoundingClientRect().top - ${NAVBAR};
}`;

/** Upright on the first slide (reveal stores that position), sideways and down the stack to `Two, below`, then upright again. */
async function downTheStackSideways(page: Page) {
  await page.evaluate(scrollToPage(3));
  await expect
    .poll(() => page.evaluate(() => Number(sessionStorage.getItem('reveal-scroll-top'))))
    .toBeGreaterThan(0);
  await page.evaluate(() => {
    document.querySelector('.reveal-viewport')!.scrollTop = 0;
  });
  // reveal stores where its scroll view settles on the first slide.
  await expect
    .poll(() => page.evaluate(() => Number(sessionStorage.getItem('reveal-scroll-top'))))
    .toBeLessThanOrEqual(NAVBAR);
  await expect.poll(() => topPage(page)).toBe(0);
  await page.setViewportSize(SIDEWAYS);
  await expect.poll(async () => (await scrollState(page)).scrollView).toBe(false);
  await page.evaluate(() =>
    (window as unknown as { deck: { slide(h: number, v: number): void } }).deck.slide(1, 1)
  );
  await page.setViewportSize(PHONE);
  await expect.poll(async () => (await scrollState(page)).scrollView).toBe(true);
  await page.waitForTimeout(300);
}

const indices = (page: Page) =>
  page.evaluate(() => {
    const { h, v } = (
      window as unknown as { deck: { getIndices(): { h: number; v: number } } }
    ).deck.getIndices();
    return `${h}/${v}`;
  });

test.describe("the viewer's deck: a navbar, a vertical stack, hash and history on", () => {
  test('reveal on its own shows the position it stored (the premise)', async ({ page }) => {
    await openViewerDeck(page);
    await downTheStackSideways(page);
    expect(await topPage(page)).toBe(0);
    expect(await indices(page)).toBe('0/0');
  });

  // MUTATION: make carrySlideIntoScrollView scroll to nothing → the first
  // slide shows; this fails.
  test('down the stack sideways, then upright: that slide', async ({ page }) => {
    await openViewerDeck(page);
    await carry(page);
    await downTheStackSideways(page);
    expect(await topPage(page)).toBe(PAGES.indexOf('1/1'));
    expect(await indices(page)).toBe('1/1');
  });

  // What moves the scroll position as the scroll view settles, in Chrome,
  // leaves the snapped page in place (scroll anchoring, snap retention), so
  // this moves it itself, a frame on and not by the reader.
  // MUTATION: drop the second scroll, or make it one frame on → the slide is
  // left where it was moved; this fails.
  test('moved a frame on, not by the reader: that slide again two frames on', async ({ page }) => {
    await openViewerDeck(page);
    await carry(page, `requestAnimationFrame(() => ${scrollToPage(3)});`);
    await downTheStackSideways(page);
    expect(await topPage(page)).toBe(PAGES.indexOf('1/1'));
    expect(await indices(page)).toBe('1/1');
  });

  // MUTATION: drop the "unless the reader scrolled" check, or stop watching
  // the wheel or touch moves → the reader's scroll is undone two frames on;
  // this fails.
  for (const gesture of ['wheel', 'touchmove']) {
    test(`the reader scrolling (${gesture}) as the scroll view starts: where they scrolled to`, async ({
      page,
    }) => {
      await openViewerDeck(page);
      await carry(page, `${scrollToPage(3)} window.dispatchEvent(new Event('${gesture}'));`);
      await downTheStackSideways(page);
      expect(await topPage(page)).toBe(3);
      expect(await indices(page)).toBe('2/0');
    });
  }

  // A touch that scrolls nothing still holds the second scroll back, so the
  // slide shows from the first. MUTATION: drop the first scroll → the first
  // slide shows; this fails.
  test('a touch that scrolls nothing as the scroll view starts: that slide', async ({ page }) => {
    await openViewerDeck(page);
    await carry(page, `window.dispatchEvent(new Event('touchmove'));`);
    await downTheStackSideways(page);
    expect(await topPage(page)).toBe(PAGES.indexOf('1/1'));
    expect(await indices(page)).toBe('1/1');
  });

  // MUTATION: drop the live check before the second scroll → a replaced
  // deck is scrolled again two frames on; this fails.
  test('a deck the viewer replaced as the scroll view starts: not scrolled again', async ({
    page,
  }) => {
    await openViewerDeck(page);
    await carry(page, `window.live = false; ${scrollToPage(3)}`);
    await downTheStackSideways(page);
    expect(await topPage(page)).toBe(3);
  });

  // MUTATION: drop the live check before the first scroll → this fails.
  test('a deck the viewer replaced before: never scrolled', async ({ page }) => {
    await openViewerDeck(page);
    await carry(page);
    await page.evaluate(() => {
      (window as unknown as { live: boolean }).live = false;
    });
    await downTheStackSideways(page);
    expect(await topPage(page)).toBe(0);
  });
});

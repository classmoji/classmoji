/**
 * A phone's scroll view shows every slide, the ones reveal.js marked
 * `hidden` in the slide view included.
 *
 * reveal.js puts `hidden` on every slide but the current one in the slide
 * view; a phone turned sideways, swiped to another slide and turned upright
 * again keeps it on the slides of the scroll view. Tailwind's preflight hides
 * `[hidden]` with `!important` in the `base` layer, and an important
 * declaration in a layer beats an unlayered one, so reveal.js's own
 * `display: block !important` for the scroll view's slides lost and those
 * slides were blank. global.css answers it in that same layer.
 *
 * In a real browser, with the installed Tailwind preflight (in its layer),
 * the installed reveal.css (unlayered, as global.css imports it) and the
 * slides app's rule as global.css holds it.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

test.use({ channel: 'chrome' });

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const PREFLIGHT = readFileSync(require.resolve('tailwindcss/preflight.css'), 'utf8');
const REVEAL = readFileSync(require.resolve('reveal.js/reveal.css'), 'utf8');
const GLOBAL_CSS = readFileSync(path.resolve(here, '../../app/styles/global.css'), 'utf8');

/**
 * global.css's rule for the scroll view's hidden slides, as it stands there:
 * with the `@layer` block around it when it has one.
 */
const OWN_RULE = (() => {
  const layered =
    /@layer [\w-]+ \{\s*\.reveal-scroll \.scroll-page section\[hidden\] \{[^}]*\}\s*\}/.exec(
      GLOBAL_CSS
    );
  const bare = /\.reveal-scroll \.scroll-page section\[hidden\] \{[^}]*\}/.exec(GLOBAL_CSS);
  const rule = layered ?? bare;
  if (!rule) throw new Error('global.css has no rule for the scroll view’s hidden slides');
  return rule[0];
})();

/** The scroll view's markup as reveal.js 6 builds it, two slides, the second `hidden`. */
const BODY = `
<div class="reveal-viewport reveal-scroll">
  <div class="reveal">
    <div class="slides">
      <div class="scroll-page"><div class="scroll-page-sticky"><div class="scroll-page-content">
        <section id="current">One</section>
      </div></div></div>
      <div class="scroll-page"><div class="scroll-page-sticky"><div class="scroll-page-content">
        <section id="left-hidden" hidden aria-hidden="true">Two</section>
      </div></div></div>
    </div>
  </div>
</div>`;

const displayOf = async (
  page: import('@playwright/test').Page,
  css: string,
  id: string
): Promise<string> => {
  await page.setContent(
    `<!DOCTYPE html><html><head><style>${css}</style></head><body>${BODY}</body></html>`
  );
  return page.locator(`#${id}`).evaluate(el => getComputedStyle(el).display);
};

const LAYERS = '@layer theme, base, components, utilities;';

test('without the rule, preflight’s layered [hidden] beats reveal.js: the slide is blank', async ({
  page,
}) => {
  const css = `${LAYERS}\n@layer base {\n${PREFLIGHT}\n}\n${REVEAL}`;
  expect(await displayOf(page, css, 'current')).toBe('block');
  expect(await displayOf(page, css, 'left-hidden')).toBe('none');
});

// MUTATION: put the rule outside `@layer base` (unlayered) → preflight still
// wins and the slide stays blank; this fails.
test('with global.css’s rule, a slide left hidden by the slide view shows in the scroll view', async ({
  page,
}) => {
  const css = `${LAYERS}\n@layer base {\n${PREFLIGHT}\n}\n${REVEAL}\n${OWN_RULE}`;
  expect(await displayOf(page, css, 'current')).toBe('block');
  expect(await displayOf(page, css, 'left-hidden')).toBe('block');
});

test('outside the scroll view a hidden slide stays hidden', async ({ page }) => {
  const css = `${LAYERS}\n@layer base {\n${PREFLIGHT}\n}\n${REVEAL}\n${OWN_RULE}`;
  await page.setContent(
    `<!DOCTYPE html><html><head><style>${css}</style></head><body>${BODY.replace(
      'reveal-viewport reveal-scroll',
      'reveal-viewport'
    )}</body></html>`
  );
  expect(await page.locator('#left-hidden').evaluate(el => getComputedStyle(el).display)).toBe(
    'none'
  );
});

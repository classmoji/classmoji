/**
 * The lexicon's term mark (`styles.term`, the term id), drawn by the real
 * reader (the island the class site, the in-app reader and the MCP's page
 * render mount).
 *
 * The term is the first mark in every schema, so a term over bold or linked
 * text draws as ONE `span.lx-term` around them, not one per run. With no card
 * for its id in the payload (here: no `terms` at all) the span is all there
 * is: no underline, no card (`reader-lexicon-card.spec.ts` has the cards).
 */
import { test, expect } from '@playwright/test';

import { mountReader, siteIslandData } from '../helpers/readerHarness.ts';

const TERM = '0b6d7a52-3c1e-4d8f-9a2b-6f1e2d3c4b5a';
const LINKED = '7c9e1f20-5a4b-4c3d-8e2f-1a0b9c8d7e6f';

const BLOCKS = [
  {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'A ', styles: {} },
      { type: 'text', text: 'pure ', styles: { term: TERM } },
      { type: 'text', text: 'function', styles: { term: TERM, bold: true } },
      { type: 'text', text: ' and ', styles: {} },
      {
        type: 'link',
        href: 'https://react.dev/reference/react/useState',
        content: [{ type: 'text', text: 'useState', styles: { term: LINKED } }],
      },
      { type: 'text', text: ' and ', styles: {} },
      { type: 'text', text: 'useEffect', styles: { term: TERM, code: true } },
    ],
  },
];

for (const surface of ['site', 'app', 'render'] as const) {
  test(`a term draws as one plain span around its text (${surface})`, async ({ page }) => {
    const data = { ...siteIslandData(BLOCKS), surface };
    await mountReader(page, BLOCKS, { data });

    const terms = page.locator('span.lx-term');
    await expect(terms).toHaveCount(3);

    // A term over plain and bold text: one span around both.
    const first = page.locator(`span.lx-term[data-term-id="${TERM}"]`, { hasText: 'pure' });
    await expect(first).toHaveCount(1);
    await expect(first).toHaveText('pure function');
    await expect(first.locator('strong')).toHaveText('function');

    // A term inside a link keeps the link and its id.
    const linked = page.locator(`span.lx-term[data-term-id="${LINKED}"]`);
    await expect(linked).toHaveText('useState');
    expect(
      await linked.evaluate(span =>
        Boolean(span.closest('a[href]') ?? span.querySelector('a[href]'))
      )
    ).toBe(true);

    // A term and inline code share text.
    const coded = page.locator(`span.lx-term[data-term-id="${TERM}"]`, { hasText: 'useEffect' });
    await expect(coded.locator('code')).toHaveText('useEffect');

    // No underline.
    expect(await first.evaluate(span => getComputedStyle(span).textDecorationLine)).toBe('none');
  });
}

/**
 * The agent-edit preview's mark on toggle blocks, in a real browser (the
 * reader island, blocknote-overrides.css and the generated stylesheet).
 *
 * Since BlockNote 0.56 a toggle's chevron sits in a frame beside the block's
 * content instead of inside it. The mark must still look as it did: the
 * tinted bar starts in the gutter left of the chevron and covers it, the
 * chevron stays visible on top, and the text does not move.
 */
import { test, expect, type Page } from '@playwright/test';

import { previewHighlightCss } from '~/components/preview/previewHighlight.ts';
import { mountReader } from '../helpers/readerHarness.ts';

const text = (value: string) => [{ type: 'text', text: value, styles: {} }];
const BLOCKS = [
  { id: 'p', type: 'paragraph', props: {}, content: text('Plain paragraph'), children: [] },
  {
    id: 'th',
    type: 'heading',
    props: { level: 2, isToggleable: true },
    content: text('Toggle heading'),
    children: [{ id: 'th-c', type: 'paragraph', props: {}, content: text('child'), children: [] }],
  },
  {
    id: 'tl',
    type: 'toggleListItem',
    props: {},
    content: text('Toggle list'),
    children: [{ id: 'tl-c', type: 'paragraph', props: {}, content: text('child'), children: [] }],
  },
];

type Box = { left: number; right: number; top: number; bottom: number };

function geometry(page: Page, id: string) {
  return page.evaluate(id => {
    const block = document.querySelector(`.bn-block[data-id="${id}"]`)!;
    const box = (el: Element | null): Box | null => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    };
    const content = block.querySelector('.bn-block-content')!;
    const chevron = block.querySelector(':scope > .bn-toggle-frame > .bn-toggle-button');
    const chevronBox = box(chevron);
    const onTop = chevronBox
      ? (() => {
          const hit = document.elementFromPoint(
            (chevronBox.left + chevronBox.right) / 2,
            (chevronBox.top + chevronBox.bottom) / 2
          );
          return !!hit && !!chevron && chevron.contains(hit);
        })()
      : null;
    return {
      text: box(content.querySelector('.bn-inline-content')),
      content: box(content),
      chevron: chevronBox,
      chevronOnTop: onTop,
      tint: getComputedStyle(content).backgroundColor,
    };
  }, id);
}

test('a marked toggle heading and toggle list item look as before', async ({ page }) => {
  await mountReader(page, BLOCKS);
  const before = {
    p: await geometry(page, 'p'),
    th: await geometry(page, 'th'),
    tl: await geometry(page, 'tl'),
  };

  const css = previewHighlightCss(
    { changed: ['th', 'p'], added: ['tl'], removed: 0 },
    'preview-highlight'
  );
  await page.evaluate(css => {
    document.body.classList.add('preview-highlight');
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
  }, css);

  for (const id of ['p', 'th', 'tl'] as const) {
    const after = await geometry(page, id);
    // The text stays where it was.
    expect(after.text!.left, `${id}: text`).toBeCloseTo(before[id].text!.left, 0);
    // The mark is drawn.
    expect(after.tint, `${id}: tint`).not.toBe('rgba(0, 0, 0, 0)');
    if (id === 'p') continue;
    // It reaches into the gutter left of the chevron, which stays visible.
    expect(after.content!.left, `${id}: mark starts left of the chevron`).toBeLessThan(
      after.chevron!.left - 4
    );
    expect(after.chevron!.left, `${id}: chevron`).toBeCloseTo(before[id].chevron!.left, 0);
    expect(after.chevronOnTop, `${id}: chevron on top`).toBe(true);
  }
});

test('a marked bullet, numbered or check row keeps its marker clear of its text', async ({
  page,
}) => {
  // A bullet's and a number's marker is drawn absolutely in a 32px gutter the
  // row reserves with its own padding (blocknote-overrides.css). The mark's
  // padding replaced that gutter, so the text slid under the marker.
  const item = (id: string, type: string, props: Record<string, unknown> = {}) => ({
    id,
    type,
    props,
    content: text(`${type} ${id}`),
    children: [],
  });
  // A centred or right-aligned row whose text wraps is as wide as the column;
  // the mark's negative margin must not move it.
  const wrapped = (id: string, type: string, props: Record<string, unknown>) => ({
    ...item(id, type, props),
    content: text(
      `${type} ${id}, long enough to wrap onto a second line so the row fills the column `.repeat(3)
    ),
  });
  const ids = ['b', 'n', 'k', 'bc', 'nr', 'bcw', 'brw', 'nrw'];
  await mountReader(page, [
    item('b', 'bulletListItem'),
    item('n', 'numberedListItem'),
    item('k', 'checkListItem', { checked: true }),
    item('bc', 'bulletListItem', { textAlignment: 'center' }),
    item('nr', 'numberedListItem', { textAlignment: 'right' }),
    wrapped('bcw', 'bulletListItem', { textAlignment: 'center' }),
    wrapped('brw', 'bulletListItem', { textAlignment: 'right' }),
    wrapped('nrw', 'numberedListItem', { textAlignment: 'right' }),
  ]);
  // BlockNote transitions every marker (`.bn-block-content::before`); read
  // where each one lands, not a frame of its move.
  await page.addStyleTag({ content: '.bn-block-content::before { transition: none !important; }' });
  const measure = () =>
    page.evaluate(
      ids =>
        Object.fromEntries(
          ids.map(id => {
            const content = document.querySelector(
              `.bn-block[data-id="${id}"] > .bn-block-content`
            )!;
            const textBox = content.querySelector('.bn-inline-content')!.getBoundingClientRect();
            const input = content.querySelector('input');
            const before = getComputedStyle(content, '::before');
            const markerLeft = input
              ? input.getBoundingClientRect().left
              : content.getBoundingClientRect().left + parseFloat(before.left);
            const markerRight = input
              ? input.getBoundingClientRect().right
              : markerLeft + parseFloat(before.width);
            return [
              id,
              {
                text: textBox.left,
                textHeight: textBox.height,
                markerLeft,
                markerRight,
                tint: getComputedStyle(content).backgroundColor,
              },
            ];
          })
        ),
      ids
    );
  const before = await measure();
  const css = previewHighlightCss(
    { changed: ['b', 'k', 'bc', 'bcw', 'brw'], added: ['n', 'nr', 'nrw'], removed: 0 },
    'preview-highlight'
  );
  await page.evaluate(css => {
    document.body.classList.add('preview-highlight');
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
  }, css);
  const after = await measure();
  // The long rows wrap (two lines or more).
  for (const id of ['bcw', 'brw', 'nrw'])
    expect(before[id].textHeight, `${id}: wraps`).toBeGreaterThan(40);

  for (const id of ids) {
    expect(after[id].tint, `${id}: tint`).not.toBe('rgba(0, 0, 0, 0)');
    // Neither the marker nor the text moves, and the text stays clear of it.
    expect(after[id].text, `${id}: text`).toBeCloseTo(before[id].text, 0);
    expect(after[id].markerLeft, `${id}: marker`).toBeCloseTo(before[id].markerLeft, 0);
    expect(after[id].text - after[id].markerRight, `${id}: gap`).toBeGreaterThanOrEqual(0);
  }
});

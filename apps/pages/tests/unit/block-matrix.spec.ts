/**
 * Every block type in the page schema, once, through the real reader in both
 * themes: nothing throws, every block draws, nothing overflows the page, and
 * the shapes the text restyle touched keep their geometry.
 *
 * The fixture (`tests/matrix/blocks.ts`) holds the default blocks, the custom
 * blocks, and the heading variants (toggle, colored, checkable). A block type
 * added to the schema without an entry there is the gap this exists to catch:
 * `the fixture holds every block type the schema has` below reads the
 * reader's own schema and fails until the fixture has it.
 */
import { expect, test, type Page } from '@playwright/test';

import { viewerSchema } from '~/components/viewer/viewerBlocks.tsx';
import { mountReader } from '../helpers/readerHarness.ts';
import { b, everyBlock, h, li, p, table, text } from '../matrix/blocks.ts';

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="200"><rect width="360" height="200" fill="#9db7e8"/></svg>';

/** The `data-content-type` / `data-node-type` of every block the page draws. */
const typesOnPage = (page: Page) =>
  page.evaluate(() => {
    const types = new Set<string>();
    for (const el of document.querySelectorAll('[data-content-type]'))
      types.add(el.getAttribute('data-content-type')!);
    if (document.querySelector('[data-node-type="columnList"]')) types.add('columnList');
    return [...types].sort();
  });

/** What `everyBlock()` holds, by block type (the document's own `type`s). */
const typesInFixture = (blocks: unknown[]): string[] => {
  const types = new Set<string>();
  const visit = (list: unknown[]) => {
    for (const block of list as Array<{ type: string; children?: unknown[] }>) {
      types.add(block.type);
      if (block.children) visit(block.children);
    }
  };
  visit(blocks);
  return [...types].sort();
};

for (const dark of [false, true]) {
  test.describe(dark ? 'dark' : 'light', () => {
    test('every block type draws, with no errors and no sideways overflow', async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(String(e).slice(0, 200)));
      await page.route('https://cdn.example.com/**', r =>
        r.fulfill({ contentType: 'image/svg+xml', body: SVG })
      );
      await page.route('https://example.com/**', r =>
        r.fulfill({ contentType: 'text/html', body: '<p>embedded</p>' })
      );
      const blocks = everyBlock();
      await page.setViewportSize({ width: 900, height: 900 });
      await mountReader(page, blocks, { width: 760 });
      await page.evaluate(d => {
        if (d) document.documentElement.classList.add('dark');
      }, dark);

      expect(errors).toEqual([]);
      const drawn = await typesOnPage(page);
      // Every block type the fixture holds is on the page (a column list is a
      // node type, not a content type).
      for (const type of typesInFixture(blocks)) {
        if (type === 'column' || type === 'columnList') continue;
        expect(drawn, `block type ${type} was not drawn`).toContain(type);
      }
      expect(drawn).toContain('columnList');
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth
      );
      expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0);
    });
  });
}

test('the fixture holds every block type the schema has', async () => {
  // The reader's own schema (the one this matrix renders with; page-schema
  // parity pins it to the editor's and the server's), so a block type added to
  // the schema fails here until the fixture has it.
  const schemaTypes = Object.keys(viewerSchema.blockSchema).sort();
  // Not vacuous: the schema has the default blocks, the custom ones and the
  // multi-column pair.
  expect(schemaTypes).toEqual(
    expect.arrayContaining([
      'paragraph',
      'table',
      'terminal',
      'lockedSection',
      'columnList',
      'column',
    ])
  );
  const missing = schemaTypes.filter(type => !typesInFixture(everyBlock()).includes(type));
  expect(missing, 'block types the fixture does not hold').toEqual([]);
});

test('every list type starts its text the same distance in', async ({ page }) => {
  await mountReader(
    page,
    [
      li('bulletListItem', 'Bullet'),
      li('numberedListItem', 'Numbered'),
      li('checkListItem', 'Check', [], { checked: false }),
      li('toggleListItem', 'Toggle', [p('child')]),
    ].map((block, i) => ({ ...block, id: 'l' + i })),
    { width: 700 }
  );
  const lefts = await page.evaluate(() =>
    [0, 1, 2, 3].map(i => {
      const outer = document.querySelector(`.bn-block-outer[data-id="l${i}"]`)!;
      const inline = outer.querySelector('.bn-inline-content') as HTMLElement;
      return Math.round(inline.getBoundingClientRect().left - outer.getBoundingClientRect().left);
    })
  );
  // 32px: the marker (a dot, a numbered circle, a tick box, a chevron) and its gap.
  expect(lefts).toEqual([32, 32, 32, 32]);
});

for (const dark of [false, true]) {
  test(`a check box is the numbered circle's gray, centered on the same line (${dark ? 'dark' : 'light'})`, async ({
    page,
  }) => {
    await mountReader(
      page,
      [
        li('numberedListItem', 'Numbered'),
        li('checkListItem', 'Check', [], { checked: false }),
        li('checkListItem', 'Ticked', [], { checked: true }),
      ].map((block, i) => ({ ...block, id: 'k' + i })),
      { width: 700 }
    );
    await page.evaluate(d => {
      if (d) document.documentElement.classList.add('dark');
    }, dark);
    // The theme colors transition; wait them out.
    await page.waitForTimeout(600);
    const m = await page.evaluate(() => {
      const outer = (i: number) => document.querySelector(`.bn-block-outer[data-id="k${i}"]`)!;
      const circle = getComputedStyle(outer(0).querySelector('.bn-block-content')!, '::before');
      const box = (i: number) => outer(i).querySelector('input') as HTMLInputElement;
      const rect = (el: Element) => el.getBoundingClientRect();
      const inline = (i: number) => outer(i).querySelector('.bn-inline-content')!;
      // Each marker's centre, measured from the middle of its own first line of text.
      const line = (i: number) =>
        rect(inline(i)).top + parseFloat(getComputedStyle(inline(i)).lineHeight) / 2;
      const boxCenter = rect(box(1)).top + rect(box(1)).height / 2 - line(1);
      const content = outer(0).querySelector('.bn-block-content')!;
      const circleCenter =
        rect(content).top +
        parseFloat(getComputedStyle(content).paddingTop) +
        2.8 +
        parseFloat(circle.height) / 2 -
        line(0);
      return {
        circleBg: circle.backgroundColor,
        circleSize: parseFloat(circle.width),
        bg: [1, 2].map(i => getComputedStyle(box(i)).backgroundColor),
        size: [1, 2].map(i => rect(box(i)).width),
        centerGap: Math.abs(boxCenter - circleCenter),
        tick: getComputedStyle(box(2)).backgroundImage.startsWith('url('),
        none: getComputedStyle(box(1)).backgroundImage,
      };
    });
    expect(m.bg).toEqual([m.circleBg, m.circleBg]);
    // Rounded square at 18px reads as the 20px circle.
    expect(m.size).toEqual([18, 18]);
    expect(m.circleSize).toBe(20);
    expect(m.centerGap).toBeLessThan(1);
    expect(m.tick).toBe(true);
    expect(m.none).toBe('none');
  });
}

/** BlockNote transitions every marker and block colour; read where they land. */
const NO_TRANSITIONS =
  '*, *::before, *::after { transition: none !important; animation: none !important; }';

test('a centred or right-aligned list item keeps its marker beside its text', async ({ page }) => {
  // The marker is drawn absolutely at the row's left (so a click right of the
  // text lands at its end); an aligned row shrinks to its marker and text and
  // moves instead, so the marker travels with the text as it did in the flow.
  const rows = [
    li('bulletListItem', 'Left bullet'),
    li('numberedListItem', 'Left number'),
    li('bulletListItem', 'Centred bullet', [], { textAlignment: 'center' }),
    li('numberedListItem', 'Centred number', [], { textAlignment: 'center' }),
    li('bulletListItem', 'Right bullet', [], { textAlignment: 'right' }),
    li('numberedListItem', 'Right number', [], { textAlignment: 'right' }),
  ].map((block, i) => ({ ...block, id: 'a' + i }));
  await mountReader(page, rows, { width: 700 });
  await page.addStyleTag({ content: NO_TRANSITIONS });
  const m = await page.evaluate(() =>
    [0, 1, 2, 3, 4, 5].map(i => {
      const block = document.querySelector(`.bn-block[data-id="a${i}"]`)!;
      const row = block.querySelector(':scope > .bn-block-content')!;
      const marker = getComputedStyle(row, '::before');
      const r = row.getBoundingClientRect();
      const b = block.getBoundingClientRect();
      return {
        gap: Math.round(
          row.querySelector('.bn-inline-content')!.getBoundingClientRect().left -
            (r.left + parseFloat(marker.left))
        ),
        position: marker.position,
        leftOffset: Math.round(r.left - b.left),
        centreOffset: Math.round((r.left + r.right) / 2 - (b.left + b.right) / 2),
        rightOffset: Math.round(b.right - r.right),
      };
    })
  );
  // The text starts 32px right of its marker on every row.
  expect(m.map(row => row.gap)).toEqual([32, 32, 32, 32, 32, 32]);
  // The marker stays out of the flow on every row.
  expect(m.every(row => row.position === 'absolute')).toBe(true);
  // Left rows start at the left; centred rows sit in the middle, right rows at the right.
  expect([m[0].leftOffset, m[1].leftOffset]).toEqual([0, 0]);
  expect(Math.abs(m[2].centreOffset)).toBeLessThanOrEqual(1);
  expect(Math.abs(m[3].centreOffset)).toBeLessThanOrEqual(1);
  expect([m[4].rightOffset, m[5].rightOffset]).toEqual([0, 0]);
  expect(m[2].leftOffset).toBeGreaterThan(100);
});

test('a number of three or more digits widens its marker and stays clear of its text', async ({
  page,
}) => {
  // Two digits fit the 20px circle; more widen it into a pill, which grows
  // right to 6px short of the text and then to the left.
  const rows = [
    { ...li('numberedListItem', 'One'), id: 'w1' },
    p(''),
    { ...li('numberedListItem', 'Ninety-nine', [], { start: 99 }), id: 'w99' },
    { ...li('numberedListItem', 'One hundred'), id: 'w100' },
    p(''),
    {
      ...li('numberedListItem', 'One thousand', [
        { ...li('numberedListItem', 'Nested ten thousand', [], { start: 10000 }), id: 'w10000' },
      ], { start: 1000 }),
      id: 'w1000',
    },
  ];
  await mountReader(page, rows, { width: 700 });
  await page.addStyleTag({ content: NO_TRANSITIONS });
  const m = await page.evaluate(() =>
    Object.fromEntries(
      ['w1', 'w99', 'w100', 'w1000', 'w10000'].map(id => {
        const row = document.querySelector(`.bn-block[data-id="${id}"] > .bn-block-content`)!;
        const marker = getComputedStyle(row, '::before');
        const shift =
          marker.transform === 'none' ? 0 : new DOMMatrixReadOnly(marker.transform).m41;
        const rowLeft = row.getBoundingClientRect().left;
        const left = rowLeft + parseFloat(marker.left) + shift;
        const text = row.querySelector('.bn-inline-content')!.getBoundingClientRect().left;
        return [
          id,
          {
            number: marker.content,
            width: parseFloat(marker.width),
            height: parseFloat(marker.height),
            left: left - rowLeft,
            gap: text - (left + parseFloat(marker.width)),
            text: text - rowLeft,
          },
        ];
      })
    )
  );
  expect(m.w100.number).toBe('"100"');
  expect(m.w10000.number).toBe('"10000"');
  for (const id of ['w1', 'w99']) {
    expect(m[id].width, id).toBe(20);
    expect(m[id].left, id).toBeCloseTo(0, 1);
  }
  // Wider, same height, and the text never moves or meets it.
  expect(m.w100.width).toBeGreaterThan(20);
  expect(m.w1000.width).toBeGreaterThan(m.w100.width);
  expect(m.w10000.width).toBeGreaterThan(m.w1000.width);
  for (const id of ['w1', 'w99', 'w100', 'w1000', 'w10000']) {
    expect(m[id].height, id).toBe(20);
    expect(m[id].text, id).toBe(32);
    expect(m[id].gap, id).toBeGreaterThanOrEqual(6 - 0.01);
  }
  // Three digits start where the circle does; four grow to the left.
  expect(m.w100.left).toBeGreaterThan(-1);
  expect(m.w1000.left).toBeLessThan(-1);
});

for (const dark of [false, true]) {
  test(`table rows: one line between rows, header columns too, author colours kept (${dark ? 'dark' : 'light'})`, async ({
    page,
  }) => {
    await mountReader(
      page,
      [
        table({ label: 'Head' }),
        table({ label: 'Plain', headerRows: 0 }),
        table({ label: 'Side', headerRows: 0, headerCols: 1, coloredCell: 'red' }),
      ],
      { width: 700 }
    );
    await page.evaluate(d => {
      if (d) document.documentElement.classList.add('dark');
    }, dark);
    await page.addStyleTag({ content: NO_TRANSITIONS });
    const cell = (label: string) => page.locator('th, td', { hasText: new RegExp(`^${label}$`) });
    const read = () =>
      page.evaluate(() => {
        const cells = [...document.querySelectorAll('th, td')];
        const byText = (t: string) => cells.find(c => c.textContent === t)!;
        const style = (t: string) => getComputedStyle(byText(t));
        return {
          // Every cell's top border width, by its text.
          tops: Object.fromEntries(
            cells.map(c => [c.textContent, getComputedStyle(c).borderTopWidth])
          ),
          images: Object.fromEntries(
            cells.map(c => [c.textContent, getComputedStyle(c).backgroundImage])
          ),
          // Every cell's top border colour, by its text.
          topColors: Object.fromEntries(
            cells.map(c => [c.textContent, getComputedStyle(c).borderTopColor])
          ),
          red: style('Side R1 C1').backgroundColor,
          sideIsTh: byText('Side R1 C0').tagName === 'TH',
        };
      });

    const rest = await read();
    expect(rest.sideIsTh, 'the fixture has a header column').toBe(true);
    // (c) A table with no header row: no line on its first row, so its top
    // is the table's own border alone.
    for (const c of ['C0', 'C1', 'C2']) expect(rest.tops[`Plain R0 ${c}`]).toBe('0px');
    // (b) Lines between rows, on header-column `th` cells as on `td`.
    for (const label of ['Head', 'Plain', 'Side'])
      for (const r of ['R1', 'R2'])
        for (const c of ['C0', 'C1', 'C2'])
          expect(rest.tops[`${label} ${r} ${c}`], `${label} ${r} ${c}`).toBe('1px');
    for (const c of ['C0', 'C1', 'C2']) expect(rest.tops[`Head R0 ${c}`]).toBe('0px');
    // The line is the theme's colour, the header column's `th` the same as
    // its row's `td`.
    const line = dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.12)';
    for (const r of ['R1', 'R2']) {
      expect(rest.topColors[`Side ${r} C0`], `Side ${r} C0 (th)`).toBe(rest.topColors[`Side ${r} C2`]);
      expect(rest.topColors[`Side ${r} C2`], `Side ${r} C2`).toBe(line);
    }

    // Hover a body row of the header-column table.
    await cell('Side R1 C2').hover();
    const hovered = await read();
    // (a) The author's colour survives the hover.
    expect(hovered.red).toBe(rest.red);
    expect(hovered.red).not.toBe('rgba(0, 0, 0, 0)');
    // (b) The whole row is tinted, its `th` as its `td`, the red cell too.
    const tint = hovered.images['Side R1 C2'];
    expect(tint).toMatch(/gradient/);
    expect(hovered.images['Side R1 C0']).toBe(tint);
    expect(hovered.images['Side R1 C1']).toBe(tint);
    expect(hovered.images['Side R2 C0']).toBe('none');

    // A header row is never tinted.
    await cell('Head R0 C1').hover();
    const header = await read();
    for (const c of ['C0', 'C1', 'C2']) expect(header.images[`Head R0 ${c}`]).toBe('none');
  });
}

for (const dark of [false, true]) {
  test(`an H5 or H6 is muted unless the author coloured it (${dark ? 'dark' : 'light'})`, async ({
    page,
  }) => {
    await mountReader(
      page,
      [
        h(5, 'Plain five'),
        b('heading', { level: 5, textColor: 'red' }, [text('Red five')]),
        h(6, 'Plain six'),
        b('heading', { level: 6, textColor: 'blue' }, [text('Blue six')]),
        b('paragraph', { textColor: 'red' }, [text('Red paragraph')]),
        b('paragraph', { textColor: 'blue' }, [text('Blue paragraph')]),
        p('Plain paragraph'),
        // A raw colour kept from pasted HTML: BlockNote stores it but paints
        // only its named colours, so nothing colours these.
        b('heading', { level: 5, textColor: 'rgb(200, 30, 30)' }, [text('Raw five')]),
        b('heading', { level: 6, textColor: '#123456' }, [text('Raw six')]),
      ].map((block, i) => ({ ...block, id: 'c' + i })),
      { width: 700 }
    );
    await page.evaluate(d => {
      if (d) document.documentElement.classList.add('dark');
    }, dark);
    await page.addStyleTag({ content: NO_TRANSITIONS });
    const read = () =>
      page.evaluate(() =>
        [0, 1, 2, 3, 4, 5, 6, 7, 8].map(i => {
          const content = document.querySelector(`.bn-block[data-id="c${i}"] > .bn-block-content`)!;
          return {
            attr: content.getAttribute('data-text-color'),
            color: getComputedStyle(content.querySelector('.bn-inline-content')!).color,
          };
        })
      );
    const m = await read();
    const [plain5, red5, plain6, blue6, redP, blueP, plainP, raw5, raw6] = m.map(r => r.color);
    expect(red5).toBe(redP);
    expect(blue6).toBe(blueP);
    // Without a colour they are the muted label colour, not the body's.
    expect(plain5).not.toBe(plainP);
    expect(plain6).toBe(plain5);
    // The raw value does reach the attribute, and the heading stays muted.
    expect(m[7].attr).toBe('rgb(200, 30, 30)');
    expect(m[8].attr).toBe('#123456');
    expect(raw5).toBe(plain5);
    expect(raw6).toBe(plain5);
  });
}

/** WCAG contrast of two `rgb()` colours. */
const contrast = (a: string, b: string) => {
  const lum = (rgb: string) => {
    const [r, g, bl] = rgb
      .match(/[\d.]+/g)!
      .slice(0, 3)
      .map(Number)
      .map(v => v / 255)
      .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

for (const [dark, edgeColor] of [
  [false, 'rgb(135, 146, 162)'],
  [true, 'rgb(106, 112, 124)'],
] as const) {
  test(`an empty check box has an edge that shows on the page (${dark ? 'dark' : 'light'})`, async ({
    page,
  }) => {
    await mountReader(
      page,
      [li('checkListItem', 'Empty', [], { checked: false })].map(block => ({ ...block, id: 'e0' })),
      { width: 700 }
    );
    await page.evaluate(d => {
      if (d) document.documentElement.classList.add('dark');
    }, dark);
    await page.addStyleTag({ content: NO_TRANSITIONS });
    const edge = await page.evaluate(() => {
      const s = getComputedStyle(document.querySelector('.bn-block[data-id="e0"] input')!);
      // The page the box sits on: the first painted background up from it
      // (the dark page is the site's `html.dark body` rule; a light page
      // paints nothing and shows the white canvas).
      let page = 'rgb(255, 255, 255)';
      for (let el: Element | null = document.querySelector('.bn-block[data-id="e0"]'); el; el = el.parentElement) {
        const bg = getComputedStyle(el).backgroundColor;
        if (bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
          page = bg;
          break;
        }
      }
      return { width: s.borderTopWidth, style: s.borderTopStyle, color: s.borderTopColor, page };
    });
    expect(edge.width).toBe('1px');
    expect(edge.style).toBe('solid');
    // This theme's edge (opaque) and this theme's page.
    expect(edge.color).toBe(edgeColor);
    expect(edge.page).toBe(dark ? 'rgb(25, 25, 25)' : 'rgb(255, 255, 255)');
    // At least 3:1 against that page (WCAG's non-text contrast).
    expect(contrast(edge.color, edge.page)).toBeGreaterThanOrEqual(3);
  });
}

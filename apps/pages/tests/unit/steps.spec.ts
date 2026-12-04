/**
 * Steps: the generated CSS (pure), and the real reader's DOM for a page of
 * step headings.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { stepLayout } from '@classmoji/page-schema/sections';

import { stepSideMenuShift } from '~/components/editor/AlignedSideMenuController.tsx';
import { previewHighlightCss } from '~/components/preview/previewHighlight.ts';
import { stepStylesheet } from '~/utils/stepStyles.ts';
import { mountReader, siteIslandData } from '../helpers/readerHarness.ts';

const text = (value: string) => [{ type: 'text', text: value, styles: {} }];
const heading = (id: string, level: number, step?: boolean) => ({
  id,
  type: 'heading',
  props: { level, ...(step ? { step: true } : {}) },
  content: text(id),
  children: [],
});
const paragraph = (id: string) => ({
  id,
  type: 'paragraph',
  props: {},
  content: text(id),
  children: [],
});
const css = (blocks: unknown[]) => stepStylesheet(stepLayout(blocks));

test.describe('stepStylesheet', () => {
  test('a document without steps has no CSS', () => {
    expect(css([heading('a', 1), paragraph('p')])).toBe('');
    expect(css([heading('a', 3, true)])).toBe('');
  });

  test('numbers each step, indents its section and draws the line between steps only', () => {
    const out = css([
      paragraph('intro'),
      heading('s1', 1, true),
      paragraph('a'),
      heading('s2', 1, true),
      paragraph('b'),
    ]);
    // The number is drawn on a plain heading and on a toggle heading, whose
    // content sits in BlockNote's frame.
    for (const [id, number] of [
      ['s1', 1],
      ['s2', 2],
    ] as const) {
      expect(out).toContain(
        `[data-id="${id}"] > .bn-block > .bn-block-content[data-content-type="heading"]::before, `
      );
      expect(out).toContain(
        `[data-id="${id}"] > .bn-block > .bn-toggle-frame > .bn-toggle-slot > .bn-block-content[data-content-type="heading"]::before { content: "${number}"; content: "${number}" / "Step ${number}";`
      );
    }
    // Every block in a section is indented 46px.
    for (const id of ['s1', 'a', 's2', 'b']) {
      expect(out).toMatch(new RegExp(`\\[data-id="${id}"\\] \\{ padding-left: 46px`));
    }
    // The first step has a line below it (a section block carries a full-height slice);
    // the last has none.
    expect(out).toMatch(/\[data-id="a"\] \{[^}]*background-size: 1.5px 100%/);
    expect(out).not.toMatch(/\[data-id="b"\] \{[^}]*background-image/);
    // The second step has a slice above its circle.
    expect(out).toMatch(/\[data-id="s2"\] \{[^}]*background-position: 14.25px 0px/);
    // A block that draws a slice prints it with background graphics off; one without does not ask to.
    expect(out).toMatch(/\[data-id="a"\] \{[^}]*print-color-adjust: exact/);
    expect(out).not.toMatch(/\[data-id="b"\] \{[^}]*print-color-adjust/);
  });

  test('an H2 step inside an H1 step is indented twice and draws its own line one level in', () => {
    const out = css([heading('a', 1, true), heading('a1', 2, true), heading('a2', 2, true)]);
    expect(out).toMatch(/\[data-id="a1"\] \{ padding-left: 92px/);
    expect(out).toMatch(/\[data-id="a2"\] \{ padding-left: 92px/);
    // a1's line sits one indent in (46 + 14.25).
    expect(out).toMatch(/\[data-id="a1"\] \{[^}]*60.25px/);
  });

  test('a step at the top of a list takes no extra padding; one below it takes a fixed gap', () => {
    const out = css([heading('first', 1, true), paragraph('p'), heading('second', 1, true)]);
    expect(out).not.toContain('[data-id="first"] > .bn-block {');
    expect(out).toContain('[data-id="second"] > .bn-block { padding-top: 48px !important; }');
  });

  test('ids with quotes cannot break out of the selector', () => {
    const out = css([{ ...heading('x"] { color: red } [data-id="y', 1, true) }]);
    expect(out).not.toContain('[data-id="x"] {');
    expect(out).toContain('x\\"]');
  });

  test('ids with line breaks, tags, quotes and backslashes stay inside their selector', async ({
    page,
  }) => {
    for (const odd of ODD_IDS) {
      const out = css(oddPage(odd));
      // One rule per line, whatever the ids hold.
      expect(out, JSON.stringify(odd)).not.toMatch(/[\r\f]/);
      for (const line of out.split('\n')) expect(line).toMatch(/^\.page-editor .*\}$/);
      expect(out).not.toContain('<');

      // Parsed by Chromium: as many rules as the same page with a plain id in
      // its place, every one a `.page-editor` rule, and the rules naming only
      // the plain ids identical, in order.
      const [oddRules, plainRules] = [
        await parseSelectors(page, out),
        await parseSelectors(page, css(oddPage('PLAIN'))),
      ];
      expect(oddRules.length, JSON.stringify(odd)).toBe(plainRules.length);
      expect(oddRules.every(selector => selector.startsWith('.page-editor '))).toBe(true);
      const others = (rules: string[], prefix: string) =>
        rules.filter(selector => !selector.includes(`data-id="${prefix}`));
      expect(others(oddRules, odd.slice(0, 2))).toEqual(others(plainRules, 'PLAIN'));
    }
  });
});

/** Block ids are document data: odd ones, with line breaks, tags, quotes and backslashes. */
const ODD_IDS = [
  'lf\n] {} body { color: rgb(255, 0, 0) } [x=',
  'cr\r] {} body { color: rgb(255, 0, 0) } [x=',
  'ff\f] {} body { color: rgb(255, 0, 0) } [x=',
  'tag</style><style>body { color: rgb(255, 0, 0) }',
  'quote"] {} body { color: rgb(255, 0, 0) } [x="',
  'slash\\"] {} body { color: rgb(255, 0, 0) } [x=\\',
];

/** Three steps; the second heading and the paragraph after it carry `odd` ids. */
const oddPage = (odd: string) => [
  heading('s1', 1, true),
  paragraph('a'),
  { ...heading(odd, 1, true), content: text('odd') },
  { ...paragraph(odd + '-p'), content: text('odd body') },
  heading('s3', 1, true),
  paragraph('b'),
];

/** The selectors of `sheet` as Chromium parses it. */
const parseSelectors = (page: Page, sheet: string) =>
  page.evaluate(source => {
    const parsed = new CSSStyleSheet();
    parsed.replaceSync(source);
    return [...parsed.cssRules].map(rule => (rule as CSSStyleRule).selectorText ?? '');
  }, sheet);

test.describe('steps in the reader', () => {
  const load = (page: Page, blocks: unknown[]) => mountReader(page, blocks, { width: 760 });

  /** The `content` of a heading's `::before`, by heading text. */
  const circle = (page: Page, label: string) =>
    page.evaluate(label => {
      const el = [
        ...document.querySelectorAll('.bn-block-content[data-content-type="heading"]'),
      ].find(e => e.textContent === label)!;
      return getComputedStyle(el, '::before').content;
    }, label);

  test('draws a numbered circle on each step heading and none elsewhere', async ({ page }) => {
    await load(page, [
      heading('one', 1, true),
      paragraph('a'),
      heading('two', 1, true),
      heading('plain', 2),
      heading('deep', 3, true),
    ]);
    expect(await circle(page, 'one')).toBe('"1" / "Step 1"');
    expect(await circle(page, 'two')).toBe('"2" / "Step 2"');
    // No number (a heading may carry an empty pseudo-element from other rules).
    expect(await circle(page, 'plain')).not.toMatch(/\d/);
    // H3 carries the prop but is not a step.
    expect(await circle(page, 'deep')).not.toMatch(/\d/);
  });

  test('printed, the line keeps its colour; what is inside a step prints as outside one', async ({
    page,
  }) => {
    await load(page, [
      heading('one', 1, true),
      { ...paragraph('a'), props: { backgroundColor: 'yellow' } },
      heading('two', 1, true),
    ]);
    await page.emulateMedia({ media: 'print' });
    const adjust = await page.evaluate(() => {
      const outer = document.querySelector('.bn-block-outer[data-id="a"]')!;
      const content = outer.querySelector('.bn-block-content')!;
      return [outer, outer.firstElementChild!, content].map(
        el => getComputedStyle(el).printColorAdjust
      );
    });
    expect(adjust).toEqual(['exact', 'economy', 'economy']);
  });

  test('a screen reader hears "Step N" before each step heading, nested steps their own', async ({
    page,
  }) => {
    await load(page, [
      paragraph('intro'),
      heading('Install', 1, true),
      heading('Configure', 1, true),
      heading('Edit', 2, true),
      heading('Save', 2, true),
      heading('Plain', 1),
    ]);
    const tree = await page.locator('.page-editor').ariaSnapshot();
    const lines = tree.split('\n').map(line => line.trim());
    const before = (name: string) =>
      lines[lines.findIndex(l => l.startsWith(`- heading "${name}"`)) - 1];
    expect(before('Install')).toBe('- text: Step 1');
    expect(before('Configure')).toBe('- text: Step 2');
    expect(before('Edit')).toBe('- text: Step 1');
    expect(before('Save')).toBe('- text: Step 2');
    // A plain heading has nothing read before it.
    expect(before('Plain')).not.toMatch(/Step/);
  });

  test('indents a step and its section by the circle, and joins steps with a line', async ({
    page,
  }) => {
    await load(page, [
      heading('one', 1, true),
      paragraph('a'),
      heading('two', 1, true),
      paragraph('b'),
    ]);
    const read = (label: string) =>
      page.evaluate(label => {
        const content = [...document.querySelectorAll('.bn-block-content')].find(
          e => e.textContent === label
        )!;
        const outer = content.closest('.bn-block-outer') as HTMLElement;
        const cs = getComputedStyle(outer);
        return { pad: cs.paddingLeft, image: cs.backgroundImage !== 'none' };
      }, label);
    expect(await read('one')).toEqual({ pad: '46px', image: true });
    expect(await read('a')).toEqual({ pad: '46px', image: true });
    expect(await read('two')).toEqual({ pad: '46px', image: true });
    // The last step's section draws no line below it.
    expect((await read('b')).pad).toBe('46px');
    expect((await read('b')).image).toBe(false);
  });

  test('the circle is centred on the heading text and sits at the page margin', async ({
    page,
  }) => {
    await load(page, [paragraph('intro'), heading('one', 1, true), paragraph('a')]);
    const { circleCentre, textCentre, circleLeft, textLeft } = await page.evaluate(() => {
      const content = [...document.querySelectorAll('.bn-block-content')].find(
        e => e.textContent === 'one'
      ) as HTMLElement;
      const rect = content.getBoundingClientRect();
      const cs = getComputedStyle(content, '::before');
      const top = parseFloat(cs.top);
      return {
        circleCentre: rect.top + top + parseFloat(cs.height) / 2,
        // The heading's first line (the box also holds BlockNote's 3px of bottom padding).
        textCentre: rect.top + parseFloat(getComputedStyle(content).lineHeight) / 2,
        circleLeft: rect.left + parseFloat(cs.left),
        textLeft: rect.left,
      };
    });
    expect(Math.abs(circleCentre - textCentre)).toBeLessThan(1);
    // 46px left of the text: the circle starts where the page's text column starts.
    expect(textLeft - circleLeft).toBe(46);
  });

  test('odd block ids: every step keeps its circle, and the page its colour', async ({ page }) => {
    for (const odd of ODD_IDS.slice(0, 3)) {
      await load(page, oddPage(odd));
      const read = await page.evaluate(() => ({
        colour: getComputedStyle(document.body).color,
        numbers: [
          ...document.querySelectorAll('.bn-block-content[data-content-type="heading"]'),
        ].map(el => getComputedStyle(el, '::before').content),
        pad: getComputedStyle(
          [...document.querySelectorAll('.bn-block-outer')].find(
            el => el.querySelector('.bn-block-content')?.textContent === 'odd body'
          )!
        ).paddingLeft,
      }));
      expect(read.colour, JSON.stringify(odd)).not.toBe('rgb(255, 0, 0)');
      // The odd step is drawn too: its escaped id still matches its block.
      expect(read.numbers.map(c => /\d+/.exec(c)?.[0])).toEqual(['1', '2', '3']);
      expect(read.pad).toBe('46px');
    }
  });

  test('a page with no steps gets no step stylesheet', async ({ page }) => {
    await load(page, [heading('one', 1), paragraph('a')]);
    expect(await page.locator('[data-testid="step-styles"]').count()).toBe(0);
  });
});

test.describe('the guide line beside a nested list', () => {
  const item = (id: string, type: string, children: unknown[] = []) => ({
    id,
    type,
    props: {},
    content: text(id),
    children,
  });

  for (const type of ['bulletListItem', 'numberedListItem']) {
    test(`${type}: centred under the parent's marker, in the steps line's style`, async ({
      page,
    }) => {
      await mountReader(page, [item('parent', type, [item('child', type)])], { width: 700 });
      const read = await page.evaluate(() => {
        const parent = [...document.querySelectorAll('.bn-block-content')].find(e =>
          e.textContent?.startsWith('parent')
        ) as HTMLElement;
        const childOuter = document.querySelector(
          '.bn-block-group .bn-block-group > .bn-block-outer'
        ) as HTMLElement;
        const guide = getComputedStyle(childOuter, '::before');
        const root = document.querySelector('.page-editor') as HTMLElement;
        return {
          // The marker's centre line: 10px into the parent's content.
          marker: parent.getBoundingClientRect().left + 10,
          line:
            childOuter.getBoundingClientRect().left +
            parseFloat(guide.left) +
            parseFloat(guide.borderLeftWidth) / 2,
          // The declared width (a 1.5px border is snapped to a device pixel when computed at 1x).
          width: (() => {
            for (const sheet of [...document.styleSheets]) {
              for (const rule of [...sheet.cssRules]) {
                if (
                  rule instanceof CSSStyleRule &&
                  rule.selectorText.includes(':not(:has(.bn-toggle-wrapper)) .bn-block-group') &&
                  rule.selectorText.includes('[data-prev-depth-changed])::before') &&
                  rule.style.borderLeft.includes('var(--st-line')
                )
                  return /^[\d.]+px/.exec(rule.style.borderLeft)?.[0] ?? null;
              }
            }
            return null;
          })(),
          colour: guide.borderLeftColor,
          steps: getComputedStyle(root).getPropertyValue('--st-line').trim(),
        };
      });
      expect(Math.abs(read.line - read.marker)).toBeLessThan(0.5);
      expect(read.width).toBe('1.5px');
      // `--st-line` is the app's `--line` (#dfe4ee in the light theme).
      expect(read.steps.toLowerCase()).toBe('#dfe4ee');
      expect(read.colour).toBe('rgb(223, 228, 238)');
    });

    for (const textAlignment of ['center', 'right']) {
      test(`${type}: a ${textAlignment}-aligned parent, whose marker moves with its text, draws no line`, async ({
        page,
      }) => {
        const parent = { ...item('parent', type, [item('child', type)]), props: { textAlignment } };
        await mountReader(page, [parent, item('other', type, [item('kid', type)])], {
          width: 700,
        });
        const colours = await page.evaluate(() =>
          ['child', 'kid'].map(
            id =>
              getComputedStyle(
                document.querySelector(`.bn-block-outer[data-id="${id}"]`)!,
                '::before'
              ).borderLeftColor
          )
        );
        // The aligned parent's child has none; a left-aligned parent's keeps it.
        expect(colours).toEqual(['rgba(0, 0, 0, 0)', 'rgb(223, 228, 238)']);
      });
    }
  }

  test('a toggle list item, a toggle heading and a block holding a toggle draw none, as in BlockNote', async ({
    page,
  }) => {
    const toggleHeading = {
      ...item('th', 'heading', [item('th-kid', 'paragraph')]),
      props: { level: 2, isToggleable: true },
    };
    await mountReader(
      page,
      [
        item('tl', 'toggleListItem', [item('tl-kid', 'paragraph')]),
        toggleHeading,
        item('holder', 'bulletListItem', [
          item('holder-kid', 'bulletListItem'),
          item('inner-toggle', 'toggleListItem'),
        ]),
        item('cl', 'checkListItem', [item('cl-kid', 'paragraph')]),
        item('bl', 'bulletListItem', [item('bl-kid', 'bulletListItem')]),
      ],
      { width: 700 }
    );
    const lines = await page.evaluate(() =>
      ['tl-kid', 'th-kid', 'holder-kid', 'cl-kid', 'bl-kid'].map(id => {
        const guide = getComputedStyle(
          document.querySelector(`.bn-block-outer[data-id="${id}"]`)!,
          '::before'
        );
        return guide.borderLeftStyle === 'none' ? 'none' : guide.borderLeftColor;
      })
    );
    expect(lines).toEqual(['none', 'none', 'none', 'rgb(223, 228, 238)', 'rgb(223, 228, 238)']);
  });
});

test.describe("the agent-edit preview's mark on a step", () => {
  test('the circle stays on the step line, for an H1 and a nested H2', async ({ page }) => {
    const blocks = [
      heading('s1', 1, true),
      paragraph('p1'),
      heading('a1', 2, true),
      paragraph('pa1'),
      heading('a2', 2, true),
      heading('s2', 1, true),
    ];
    await mountReader(page, blocks, { width: 700 });
    const marks = previewHighlightCss({ changed: ['s1'], added: ['a1'], removed: 0 }, 'marked');
    await page.evaluate(marks => {
      document.querySelector('.site-article')!.classList.add('marked');
      const style = document.createElement('style');
      style.textContent = marks;
      document.head.appendChild(style);
    }, marks);
    // Each step's circle centre against the x of the line on its own outer block.
    const offsets = () =>
      page.evaluate(() =>
        ['s1', 'a1', 'a2'].map(id => {
          const outer = document.querySelector(`.bn-block-outer[data-id="${id}"]`) as HTMLElement;
          const content = outer.querySelector(':scope > .bn-block > .bn-block-content')!;
          const circle = getComputedStyle(content, '::before');
          const centre =
            content.getBoundingClientRect().left +
            parseFloat(circle.left) +
            parseFloat(circle.width) / 2;
          const xs = getComputedStyle(outer).backgroundPositionX.split(',').map(parseFloat);
          const line = outer.getBoundingClientRect().left + Math.max(...xs) + 0.75;
          return Math.round(centre - line);
        })
      );
    // Polled: BlockNote's `.bn-block-content::before` transitions every property (0.2s).
    await expect.poll(offsets).toEqual([0, 0, 0]);
  });

  test('with the check inside the heading (narrow page), the check and text keep their place', async ({
    page,
  }) => {
    const step = (id: string) => ({
      ...heading(id, 1, true),
      props: { level: 1, step: true, checkable: true },
    });
    const blocks = [step('m'), paragraph('pm'), step('u'), paragraph('pu')];
    const data = siteIslandData(blocks);
    data.payload.readerSections = {
      ...data.payload.readerSections,
      signedIn: true,
      member: true,
      showChecks: true,
      canCheck: true,
    };
    await page.setViewportSize({ width: 420, height: 700 });
    await mountReader(page, blocks, { width: 400, data });
    expect(await page.locator('[data-section-checks="inline"]').count()).toBeGreaterThan(0);
    const marks = previewHighlightCss({ changed: ['m'], added: [], removed: 0 }, 'marked');
    await page.evaluate(marks => {
      document.querySelector('.site-article')!.classList.add('marked');
      const style = document.createElement('style');
      style.textContent = marks;
      document.head.appendChild(style);
    }, marks);
    // The check box and the first letter, from the block's outer edge: the same marked or not.
    const places = () =>
      page.evaluate(() =>
        ['m', 'u'].map(id => {
          const outer = document.querySelector(`.bn-block-outer[data-id="${id}"]`)!;
          const left = outer.getBoundingClientRect().left;
          const box = outer.querySelector('.pg-section-check-box')!.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(outer.querySelector('h1')!);
          return [
            Math.round(box.left - left),
            Math.round(range.getBoundingClientRect().left - left),
          ];
        })
      );
    await expect
      .poll(async () => {
        const [marked, unmarked] = await places();
        return JSON.stringify(marked) === JSON.stringify(unmarked);
      })
      .toBe(true);
  });
});

test.describe("the agent-edit preview's mark on a checkable heading, check inside it (narrow page)", () => {
  /** Mount `blocks` 400px wide for a member who can tick, then mark `marked`. */
  const mountMarked = async (page: Page, blocks: unknown[], marked: string[]) => {
    const data = siteIslandData(blocks);
    data.payload.readerSections = {
      ...data.payload.readerSections,
      signedIn: true,
      member: true,
      showChecks: true,
      canCheck: true,
    };
    await page.setViewportSize({ width: 420, height: 800 });
    await mountReader(page, blocks, { width: 400, data });
    expect(await page.locator('[data-section-checks="inline"]').count()).toBeGreaterThan(0);
    const marks = previewHighlightCss({ changed: marked, added: [], removed: 0 }, 'marked');
    await page.evaluate(marks => {
      document.querySelector('.site-article')!.classList.add('marked');
      const style = document.createElement('style');
      style.textContent = marks;
      document.head.appendChild(style);
    }, marks);
  };
  /** From the block's outer edge: the check's hit area, the chevron, the first letter, the circle. */
  const places = (page: Page, ids: string[]) =>
    page.evaluate(
      ids =>
        ids.map(id => {
          const outer = document.querySelector(`.bn-block-outer[data-id="${id}"]`)!;
          const left = outer.getBoundingClientRect().left;
          const at = (el: Element | null) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return [Math.round(r.left - left), Math.round(r.right - left)];
          };
          const content = outer.querySelector('.bn-block-content[data-content-type="heading"]')!;
          const range = document.createRange();
          range.selectNodeContents(outer.querySelector('h1, h2')!);
          const circle = parseFloat(getComputedStyle(content, '::before').left);
          return {
            check: at(outer.querySelector('.pg-section-check')),
            chevron: at(outer.querySelector('.bn-toggle-button')),
            text: Math.round(range.getBoundingClientRect().left - left),
            circle: Number.isNaN(circle)
              ? null
              : Math.round(content.getBoundingClientRect().left + circle - left),
          };
        }),
      ids
    );

  test('a checkable heading that is not a step: the check and text keep their place', async ({
    page,
  }) => {
    const checkable = (id: string) => ({
      ...heading(id, 2),
      props: { level: 2, checkable: true },
    });
    await mountMarked(page, [checkable('m'), paragraph('pm'), checkable('u')], ['m']);
    // Polled: a stylesheet added after the mount can take a frame to apply.
    await expect
      .poll(async () => {
        const [marked, unmarked] = await places(page, ['m', 'u']);
        return JSON.stringify(marked) === JSON.stringify(unmarked) && marked.check !== null;
      })
      .toBe(true);
  });

  test('a coloured toggle heading: the check, chevron and text move together; a circle stays put', async ({
    page,
  }) => {
    const coloured = (id: string, step: boolean) => ({
      ...heading(id, step ? 1 : 2),
      props: {
        level: step ? 1 : 2,
        isToggleable: true,
        checkable: true,
        backgroundColor: 'blue',
        ...(step ? { step: true } : {}),
      },
      children: [paragraph(`${id}-kid`)],
    });
    const blocks = [
      coloured('m', false),
      paragraph('p1'),
      coloured('u', false),
      paragraph('p2'),
      coloured('ms', true),
      paragraph('p3'),
      coloured('us', true),
    ];
    await mountMarked(page, blocks, ['m', 'ms']);
    // Relative to the first letter: the same marked or not, and the check clear of the chevron.
    const relative = (p: Awaited<ReturnType<typeof places>>[number]) => ({
      check: p.check!.map(x => x - p.text),
      chevron: p.chevron!.map(x => x - p.text),
    });
    // Polled: BlockNote's `.bn-block-content::before` transitions every property (0.2s).
    await expect
      .poll(async () => {
        const [m, u, ms, us] = await places(page, ['m', 'u', 'ms', 'us']);
        return {
          plain: JSON.stringify(relative(m)) === JSON.stringify(relative(u)),
          step: JSON.stringify(relative(ms)) === JSON.stringify(relative(us)),
          clear: [m, ms].every(p => p.check![1] <= p.chevron![0]),
          // The mark keeps a coloured toggle heading's text 12px left, as before.
          textShift: [m.text - u.text, ms.text - us.text],
          circle: ms.circle === us.circle,
        };
      })
      .toEqual({ plain: true, step: true, clear: true, textShift: [-12, -12], circle: true });
  });
});

test.describe('a heading that is both a step and checkable', () => {
  const read = (page: Page, level: number, editor: boolean) =>
    page.evaluate(
      ({ level, editor }) => {
        const content = document.querySelector('.bn-block-content') as HTMLElement;
        const mark = content.querySelector(
          editor ? '.pg-checkable-badge' : '.pg-section-check'
        ) as HTMLElement;
        const box = mark.getBoundingClientRect();
        const circle = getComputedStyle(content, '::before');
        const content_ = content.getBoundingClientRect();
        const circleLeft = content_.left + parseFloat(circle.left);
        const circleTop = content_.top + parseFloat(circle.top);
        return {
          gap: circleLeft - box.right,
          circleHasNumber: /\d/.test(circle.content),
          boxCentre: box.top + box.height / 2,
          circleCentre: circleTop + parseFloat(circle.height) / 2,
          level,
        };
      },
      { level, editor }
    );

  const mount = async (page: Page, level: number, surface: 'reader' | 'editor') => {
    const blocks = [heading('h', level, true)];
    (blocks[0].props as Record<string, unknown>).checkable = true;
    const generated = stepStylesheet(stepLayout(blocks));
    const files = ['blocknote-overrides.css', 'page-sections.css'].map(f =>
      readFileSync(new URL(`../../app/styles/${f}`, import.meta.url), 'utf-8')
    );
    const mark =
      surface === 'editor'
        ? '<span class="pg-checkable-badge"></span>'
        : '<button class="pg-section-check"></button>';
    await page.setContent(
      `<style>${files.join('\n')}</style><style>${generated}</style>` +
        `<div class="bn-editor ${surface === 'reader' ? 'pg-reader-sections' : ''}" contenteditable="${surface === 'editor'}">` +
        `<div class="page-editor ${surface === 'reader' ? 'pg-reader-sections' : ''}" style="margin-left:140px">` +
        `<div class="bn-block-group"><div class="bn-block-outer" data-id="h"><div class="bn-block">` +
        `<div class="bn-block-content" data-content-type="heading" data-level="${level}" data-step="true" data-checkable="true"><h${level}>Title</h${level}>${mark}</div>` +
        `</div></div></div></div></div>`
    );
  };

  for (const level of [1, 2]) {
    test(`H${level}: the reader's tick box sits 8px left of the circle, on its centre line`, async ({
      page,
    }) => {
      await mount(page, level, 'reader');
      const r = await read(page, level, false);
      expect(r.circleHasNumber).toBe(true);
      expect(r.gap).toBeCloseTo(8, 0);
      expect(Math.abs(r.boxCentre - r.circleCentre)).toBeLessThan(1);
    });

    test(`H${level}: the editor's badge sits 8px left of the circle`, async ({ page }) => {
      await mount(page, level, 'editor');
      const r = await read(page, level, true);
      expect(r.gap).toBeCloseTo(8, 0);
      expect(Math.abs(r.boxCentre - r.circleCentre)).toBeLessThan(1);
    });
  }
});

test.describe('steps around every kind of block', () => {
  const load = (page: Page, blocks: unknown[]) => mountReader(page, blocks, { width: 760 });
  const list = (
    id: string,
    type: string,
    t: string,
    props: object = {},
    children: unknown[] = []
  ) => ({
    id,
    type,
    props,
    content: text(t),
    children,
  });

  test('a toggle heading that is a step gets its number and its indent', async ({ page }) => {
    await load(page, [
      heading('a', 1, true),
      {
        ...heading('t', 1, true),
        props: { level: 1, step: true, isToggleable: true },
        children: [paragraph('kid')],
      },
      heading('c', 1, true),
    ]);
    const numbers = await page.evaluate(() =>
      [...document.querySelectorAll('.bn-block-outer[data-id]')]
        .filter(o => o.querySelector(':scope > .bn-block [data-content-type="heading"]'))
        .map(o => {
          const content = o.querySelector('[data-content-type="heading"]') as HTMLElement;
          return [
            o.getAttribute('data-id'),
            getComputedStyle(content, '::before').content,
            getComputedStyle(o).paddingLeft,
          ];
        })
    );
    expect(numbers).toEqual([
      ['a', '"1" / "Step 1"', '46px'],
      ['t', '"2" / "Step 2"', '46px'],
      ['c', '"3" / "Step 3"', '46px'],
    ]);
  });

  test('a column list inside a step takes the indent and carries the line', async ({ page }) => {
    const columns = {
      id: 'cols',
      type: 'columnList',
      props: {},
      children: [
        { id: 'c1', type: 'column', props: { width: 1 }, children: [paragraph('left')] },
        { id: 'c2', type: 'column', props: { width: 1 }, children: [paragraph('right')] },
      ],
    };
    await load(page, [heading('a', 1, true), columns, heading('b', 1, true)]);
    const read = await page.evaluate(() => {
      const el = document.querySelector('[data-id="cols"]') as HTMLElement;
      const cs = getComputedStyle(el);
      return { pad: cs.paddingLeft, display: cs.display, line: cs.backgroundImage !== 'none' };
    });
    // Indented with the step, still a flex row of columns, and the line runs through it.
    expect(read).toEqual({ pad: '46px', display: 'flex', line: true });
  });
});

test.describe('the editor side menu beside a step', () => {
  test('moves out past the circle for an H1 or H2 step, and for nothing else', () => {
    expect(stepSideMenuShift(heading('a', 1, true))).toBe(46);
    expect(stepSideMenuShift(heading('a', 2, true))).toBe(46);
    expect(stepSideMenuShift(heading('a', 1))).toBe(0);
    expect(stepSideMenuShift(heading('a', 3, true))).toBe(0);
    expect(stepSideMenuShift(paragraph('p'))).toBe(0);
    expect(stepSideMenuShift(undefined)).toBe(0);
  });
});

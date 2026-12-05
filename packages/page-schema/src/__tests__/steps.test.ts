import { describe, expect, it } from 'vitest';

import { headingLevel, isStepHeading, stepLayout } from '../sections.ts';
import { validatePageBlocks } from '../validateContent.ts';

const heading = (id: string, level: number, step?: boolean, children: unknown[] = []) => ({
  id,
  type: 'heading',
  props: { level, ...(step === undefined ? {} : { step }) },
  content: [{ type: 'text', text: id, styles: {} }],
  children,
});
const para = (id: string) => ({ id, type: 'paragraph', props: {}, content: [], children: [] });

describe('isStepHeading', () => {
  it('is a heading with step true at level 1 or 2', () => {
    expect(isStepHeading(heading('a', 1, true))).toBe(true);
    expect(isStepHeading(heading('a', 2, true))).toBe(true);
  });

  it('ignores the prop on a deeper heading, a plain heading and other blocks', () => {
    expect(isStepHeading(heading('a', 3, true))).toBe(false);
    expect(isStepHeading(heading('a', 6, true))).toBe(false);
    expect(isStepHeading(heading('a', 1))).toBe(false);
    expect(isStepHeading(heading('a', 1, false))).toBe(false);
    expect(isStepHeading({ ...para('p'), props: { step: true } })).toBe(false);
  });

  it('needs level 1 or 2 as the heading is drawn: no level, or one that is no level, is an H1', () => {
    for (const level of [3, 4, 6])
      expect(isStepHeading(heading('a', level, true)), String(level)).toBe(false);
    for (const level of ['2', '2 ', '02'])
      expect(isStepHeading({ ...heading('a', 1, true), props: { level, step: true } }), level).toBe(
        true
      );
    expect(isStepHeading({ ...heading('a', 1, true), props: { step: true } })).toBe(true);
    // Drawn as H1s, so they are H1 steps.
    for (const level of [0, -3, 1.5, 2.0001, 7])
      expect(isStepHeading(heading('a', level, true)), String(level)).toBe(true);
    expect(stepLayout([heading('z', 0, true), heading('h', 1.5, true)]).get('h')).toMatchObject({
      level: 1,
      number: 2,
    });
  });
});

describe('a step heading without an id', () => {
  it('is not drawn, and ends its run like a plain heading of its level', () => {
    const { id: _id, ...noId } = heading('x', 1, true);
    const layout = stepLayout([
      heading('s1', 1, true),
      para('a'),
      noId,
      para('b'),
      heading('s2', 1, true),
    ]);
    expect([...layout.keys()]).toEqual(['s1', 's2']);
    // s1's section stops at it, with no line down from s1; s2 starts again at 1.
    expect(layout.get('s1')).toMatchObject({ ids: ['s1', 'a'], hasNext: false });
    expect(layout.get('s2')).toMatchObject({ number: 1, hasPrev: false });
  });

  it('another block without an id is left out of its step’s ids', () => {
    const { id: _id, ...noId } = para('n');
    const layout = stepLayout([heading('s1', 1, true), noId, para('a')]);
    expect(layout.get('s1')?.ids).toEqual(['s1', 'a']);
  });
});

describe('stepLayout', () => {
  it('numbers consecutive step headings and gives each its section', () => {
    const layout = stepLayout([
      para('intro'),
      heading('s1', 1, true),
      para('a'),
      para('b'),
      heading('s2', 1, true),
      para('c'),
      heading('s3', 1, true),
    ]);
    expect([...layout.keys()]).toEqual(['s1', 's2', 's3']);
    expect(layout.get('s1')).toMatchObject({
      number: 1,
      ids: ['s1', 'a', 'b'],
      hasPrev: false,
      hasNext: true,
      firstInList: false,
    });
    expect(layout.get('s2')).toMatchObject({
      number: 2,
      ids: ['s2', 'c'],
      hasPrev: true,
      hasNext: true,
    });
    expect(layout.get('s3')).toMatchObject({
      number: 3,
      ids: ['s3'],
      hasPrev: true,
      hasNext: false,
    });
  });

  it('starts again at 1 after a plain heading of the same level', () => {
    const layout = stepLayout([
      heading('s1', 2, true),
      heading('s2', 2, true),
      heading('plain', 2),
      heading('s3', 2, true),
    ]);
    expect(layout.get('s1')).toMatchObject({ number: 1, firstInList: true });
    expect(layout.get('s2')?.number).toBe(2);
    expect(layout.get('s3')).toMatchObject({ number: 1, hasPrev: false });
    expect(layout.get('s2')?.hasNext).toBe(false);
  });

  it('keeps a run going through deeper headings and ends it at a higher one', () => {
    const layout = stepLayout([
      heading('s1', 2, true),
      heading('sub', 3),
      heading('s2', 2, true),
      heading('chapter', 1),
      heading('s3', 2, true),
    ]);
    expect(layout.get('s1')?.ids).toEqual(['s1', 'sub']);
    expect(layout.get('s2')?.number).toBe(2);
    expect(layout.get('s3')?.number).toBe(1);
    expect(layout.get('s2')?.hasNext).toBe(false);
  });

  it('counts an H2 step inside an H1 step as one level in, with its own run', () => {
    const layout = stepLayout([
      heading('a', 1, true),
      heading('a1', 2, true),
      heading('a2', 2, true),
      heading('b', 1, true),
      heading('b1', 2, true),
    ]);
    expect(layout.get('a')).toMatchObject({ number: 1, depth: 1, ids: ['a', 'a1', 'a2'] });
    expect(layout.get('a1')).toMatchObject({ number: 1, depth: 2 });
    expect(layout.get('a2')).toMatchObject({ number: 2, depth: 2 });
    expect(layout.get('b1')).toMatchObject({ number: 1, depth: 2 });
    expect(layout.get('b')?.number).toBe(2);
  });

  it("numbers steps inside a block's children within their own list", () => {
    const layout = stepLayout([
      heading('s1', 1, true),
      { ...para('wrap'), children: [heading('t1', 2, true), heading('t2', 2, true)] },
    ]);
    expect(layout.get('t1')).toMatchObject({ number: 1, firstInList: true });
    expect(layout.get('t2')?.number).toBe(2);
    expect(layout.get('s1')?.number).toBe(1);
  });

  it('skips headings without an id and non-step headings, and survives junk', () => {
    expect(stepLayout(undefined).size).toBe(0);
    expect(stepLayout([null, 3, { type: 'heading', props: { level: 1, step: true } }]).size).toBe(
      0
    );
    expect(stepLayout([heading('x', 1)]).size).toBe(0);
    expect(stepLayout([heading('x', 3, true)]).size).toBe(0);
  });
});

describe('heading levels', () => {
  const withLevel = (id: string, level: unknown, step = true) => ({
    id,
    type: 'heading',
    props: { level, step },
    content: [],
    children: [],
  });

  it('reads a level as the heading is drawn: 1 to 6, written loosely or not; 1 otherwise', () => {
    expect(headingLevel({ type: 'heading', props: {} })).toBe(1);
    expect(headingLevel({ type: 'heading' })).toBe(1);
    for (const level of [1, 2, 3, 4, 5, 6]) expect(headingLevel(withLevel('h', level))).toBe(level);
    for (const level of ['2', 2.0, '2 ', ' 2', '02', '2.0'])
      expect(headingLevel(withLevel('h', level)), String(level)).toBe(2);
    for (const level of [0, -1, -1e9, 1.5, 7, 'x', '', null, true, NaN, Infinity, -Infinity, [2]])
      expect(headingLevel(withLevel('h', level)), String(level)).toBe(1);
    expect(headingLevel(para('p'))).toBeNull();
  });

  it('a heading with any stored level costs nothing, even a hugely negative one', () => {
    const blocks = [
      withLevel('neg', -1e9, false),
      heading('s1', 1, true),
      withLevel('neg2', -1e9, false),
      heading('s2', 1, true),
    ];
    const start = performance.now();
    const layout = stepLayout(blocks);
    expect(performance.now() - start).toBeLessThan(50);
    expect([...layout.keys()]).toEqual(['s1', 's2']);
  });

  it('a heading whose stored level is no level is an H1: it ends the runs, as an H1 does', () => {
    for (const level of [0, -1e9, 1.5, 'x', null, NaN, Infinity, 7, [2]]) {
      const layout = stepLayout([
        heading('s1', 1, true),
        heading('a1', 2, true),
        withLevel('odd', level, false),
        heading('a2', 2, true),
        heading('s2', 1, true),
      ]);
      expect([...layout.keys()], String(level)).toEqual(['s1', 'a1', 'a2', 's2']);
      // A plain H1: s1's and a1's sections end at it, and both runs start again.
      expect(layout.get('s1'), String(level)).toMatchObject({ ids: ['s1', 'a1'], hasNext: false });
      expect(layout.get('a1'), String(level)).toMatchObject({ ids: ['a1'], hasNext: false });
      expect(layout.get('a2'), String(level)).toMatchObject({ number: 1, hasPrev: false });
      expect(layout.get('s2'), String(level)).toMatchObject({ number: 1, hasPrev: false });
    }
  });

  it('a level written loosely counts as that level, a step included', () => {
    for (const level of ['2 ', ' 2', '02', '2.0']) {
      const layout = stepLayout([
        heading('s1', 1, true),
        heading('a1', 2, true),
        withLevel('a2', level, true),
        para('x'),
        heading('s2', 1, true),
      ]);
      expect(layout.get('a2'), level).toMatchObject({ level: 2, number: 2, hasPrev: true });
      expect(layout.get('s1')?.ids, level).toEqual(['s1', 'a1', 'a2', 'x']);
      expect(layout.get('s2')?.number, level).toBe(2);
    }
  });

  it('lays out any stored levels exactly as the same document with the levels it is drawn at', () => {
    const LEVELS: unknown[] = [1, 2, 3, 6, '2', '2 ', '02', ' 1', 0, 1.5, 7, 'x', null, [2]];
    let seed = 3;
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    for (let doc = 0; doc < 300; doc++) {
      const stored = Array.from({ length: 4 + rand(14) }, (_, i) =>
        rand(3) === 0
          ? para(`p${i}`)
          : withLevel(`h${i}`, LEVELS[rand(LEVELS.length)], rand(3) !== 0)
      );
      const drawn = stored.map(block =>
        block.type === 'heading'
          ? { ...block, props: { ...block.props, level: headingLevel(block) } }
          : block
      );
      expect([...stepLayout(stored)], `doc ${doc}`).toEqual([...stepLayout(drawn)]);
    }
  });

  it('the level written as a digit string is that level', () => {
    const layout = stepLayout([heading('s1', 2, true), withLevel('s2', '2')]);
    expect(layout.get('s2')).toMatchObject({ level: 2, number: 2 });
  });

  it('numbers documents with real levels exactly as before', () => {
    // The layout before levels were checked, for documents whose levels are all 1 to 6.
    const previous = (blocks: unknown[]) => {
      const out = new Map<string, { number: number; ids: string[]; hasNext: boolean }>();
      const visit = (list: unknown[]) => {
        const counter: number[] = [];
        const prev: Array<{ hasNext: boolean } | undefined> = [];
        list.forEach((raw, i) => {
          const block = raw as {
            id: string;
            type: string;
            props: { level: number; step?: boolean };
          };
          if (block.type === 'heading') {
            const level = block.props.level;
            for (let l = level + 1; l <= 6; l++) {
              counter[l] = 0;
              prev[l] = undefined;
            }
            if (block.props.step === true && level <= 2) {
              counter[level] = (counter[level] ?? 0) + 1;
              const info = { number: counter[level], ids: [block.id], hasNext: false };
              if (prev[level]) prev[level]!.hasNext = true;
              prev[level] = info;
              for (let j = i + 1; j < list.length; j++) {
                const next = list[j] as typeof block;
                if (next.type === 'heading' && next.props.level <= level) break;
                info.ids.push(next.id);
              }
              out.set(block.id, info);
            } else {
              counter[level] = 0;
              prev[level] = undefined;
            }
          }
        });
      };
      visit(blocks);
      return out;
    };
    // Deterministic pseudo-random documents.
    // mulberry32: deterministic, and every bit of it varies.
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    for (let doc = 0; doc < 200; doc++) {
      const blocks = Array.from({ length: 4 + rand(14) }, (_, i) =>
        rand(3) === 0 ? para(`p${i}`) : heading(`h${i}`, 1 + rand(6), rand(3) !== 0)
      );
      const now = stepLayout(blocks);
      const before = previous(blocks);
      expect([...now.keys()]).toEqual([...before.keys()]);
      for (const [id, info] of before) expect(now.get(id), `doc ${doc} ${id}`).toMatchObject(info);
    }
  });
});

describe('duplicate ids', () => {
  it('the first step heading with an id keeps it; a later one is not a step and ends its run', () => {
    const layout = stepLayout([
      heading('dup', 1, true),
      para('a'),
      { ...para('wrap'), children: [heading('s1', 1, true), heading('dup', 1, true)] },
      heading('s2', 1, true),
    ]);
    expect(layout.get('dup')).toMatchObject({ number: 1, ids: ['dup', 'a', 'wrap'] });
    expect(layout.get('s2')?.number).toBe(2);
    expect(layout.get('s1')).toMatchObject({ number: 1, hasNext: false });
  });

  it('a step inside a locked body does not renumber a visible heading with its id', () => {
    const blocks = [
      heading('v', 1, true),
      {
        id: 'L',
        type: 'lockedSection',
        props: { title: 'Locked' },
        content: [],
        children: [heading('x1', 1, true), heading('x2', 1, true), heading('v', 1, true)],
      },
    ];
    expect(stepLayout(blocks).get('v')?.number).toBe(1);
  });
});

describe('step depth', () => {
  // The depth pass as it was (quadratic): the steps whose `ids` hold the heading's id.
  const previousDepth = (steps: ReturnType<typeof stepLayout>) => {
    const out = new Map<string, number>();
    for (const [id] of steps) {
      let depth = 0;
      for (const other of steps.values()) if (other.ids.includes(id)) depth += 1;
      out.set(id, depth);
    }
    return out;
  };

  it('counts by id, as the drawing does: a block elsewhere that repeats the id counts', () => {
    const layout = stepLayout([heading('a', 1, true), para('x'), heading('b', 1, true), para('a')]);
    expect(layout.get('a')?.depth).toBe(2);
    expect(layout.get('b')?.depth).toBe(1);
  });

  it('matches the previous pass on generated documents (odd ids, levels and nesting)', () => {
    let seed = 11;
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const LEVELS: unknown[] = [1, 1, 2, 2, 2, 3, 4, 6, '1', '2', 0, 1.5, 7, 'x', null];
    // A small pool, so ids repeat; sometimes none, or not a string.
    const id = (): unknown => {
      const roll = rand(12);
      if (roll === 0) return undefined;
      if (roll === 1) return 7;
      return `b${rand(30)}`;
    };
    const list = (depth: number): unknown[] =>
      Array.from({ length: rand(depth === 0 ? 16 : 6) }, () => block(depth));
    const block = (depth: number): unknown => {
      const kids = () => (depth < 3 && rand(4) === 0 ? list(depth + 1) : []);
      switch (rand(10)) {
        case 0:
          return rand(2) ? null : 'junk';
        case 1:
          return { id: id(), type: 'paragraph', children: kids() };
        case 2:
          return { id: id(), type: 'toggleListItem', props: {}, children: kids() };
        case 3:
          return {
            id: id(),
            type: 'columnList',
            children: [
              { id: id(), type: 'column', children: depth < 3 ? list(depth + 1) : [] },
              { id: id(), type: 'column', children: depth < 3 ? list(depth + 1) : [] },
            ],
          };
        case 4:
          return { id: id(), type: 'lockedSection', props: { title: 'L' }, children: kids() };
        default: {
          const props: Record<string, unknown> = { step: rand(4) !== 0 };
          if (rand(8) !== 0) props.level = LEVELS[rand(LEVELS.length)];
          return { id: id(), type: 'heading', ...(rand(20) ? { props } : {}), children: kids() };
        }
      }
    };
    let deep = 0;
    for (let doc = 0; doc < 3000; doc++) {
      const layout = stepLayout(list(0));
      const expected = previousDepth(layout);
      for (const [stepId, info] of layout) {
        expect(info.depth, `doc ${doc} ${stepId}`).toBe(expected.get(stepId));
        if (info.depth > 1) deep += 1;
      }
    }
    // The generator does reach nested steps and repeated ids.
    expect(deep).toBeGreaterThan(100);
  });

  it('stays fast with many steps in one section', () => {
    const blocks = [
      heading('top', 1, true),
      ...Array.from({ length: 50_000 }, (_, i) => heading(`s${i}`, 2, true)),
    ];
    const start = performance.now();
    const layout = stepLayout(blocks);
    expect(performance.now() - start).toBeLessThan(500);
    expect(layout.size).toBe(50_001);
    expect(layout.get('s49999')).toMatchObject({ depth: 2, number: 50_000 });
    expect(layout.get('top')?.depth).toBe(1);
  });
});

describe('step headings and the content rules', () => {
  it('a document with step headings is valid, and so is one with the prop on an H3', () => {
    expect(validatePageBlocks([heading('a', 1, true), para('p'), heading('b', 2, true)])).toEqual(
      []
    );
    expect(validatePageBlocks([heading('c', 3, true)])).toEqual([]);
  });
});

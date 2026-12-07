import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { extractText, KNOWN_BLOCK_TYPES } from '../index.ts';
import {
  ALL_BLOCKS,
  EXPECTED_ABSENT,
  EXPECTED_REFERENCES,
  EXPECTED_TEXT,
} from './fixtures/allBlocks.ts';

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');

const blocknote = (json: unknown, title?: string) =>
  extractText({ kind: 'blocknote', json: json as string | unknown[] }, title ? { title } : {});

/**
 * `collectText` as it stands at `apps/mcp/src/tools/pageContent.ts:69-82`, and
 * its only caller `blockPreview` (:85-90), which passes `block.content`.
 *
 * Kept here verbatim so the acceptance criterion is a test rather than a claim:
 * the blocks this extractor exists for come out of the old one as ''.
 */
function legacyCollectText(node: unknown, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) legacyCollectText(item, out);
    return;
  }
  const record = node as Record<string, unknown>;
  if (typeof record.text === 'string') out.push(record.text);
  for (const key of ['content', 'rows', 'cells']) {
    if (record[key]) legacyCollectText(record[key], out);
  }
}

function legacyPreview(block: unknown): string {
  const parts: string[] = [];
  legacyCollectText((block as { content?: unknown }).content, parts);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

describe('extractText — blocknote', () => {
  it('covers every block type in the editor schema', () => {
    const present = new Set(
      ALL_BLOCKS.flatMap(function types(block: unknown): string[] {
        const node = block as { type?: string; children?: unknown[] };
        return [node.type ?? '', ...(node.children ?? []).flatMap(types)];
      })
    );
    for (const type of KNOWN_BLOCK_TYPES) {
      expect(present, `fixture is missing a ${type} block`).toContain(type);
    }
    expect(KNOWN_BLOCK_TYPES).toHaveLength(23);
  });

  it('carries the text out of every block type that has its own words', () => {
    const { ok, text } = blocknote(ALL_BLOCKS);
    expect(ok).toBe(true);
    for (const expected of EXPECTED_TEXT) {
      expect(text, `missing ${expected}`).toContain(expected);
    }
  });

  it('recurses children — columnList → column → heading/paragraph', () => {
    const { text } = blocknote(ALL_BLOCKS);
    expect(text).toContain('COLUMN_HEADING_TEXT');
    expect(text).toContain('COLUMN_PARAGRAPH_TEXT');
    expect(text).toContain('BULLET_NESTED_TEXT');
    expect(text).toContain('TOGGLE_CHILD_TEXT');
  });

  it('reads prop-carried text — terminal, profile, image, file, video', () => {
    const { text } = blocknote(ALL_BLOCKS);
    expect(text).toContain('TERMINAL_CODE npm run dev');
    expect(text).toContain('TERMINAL_TITLE');
    expect(text).toContain('PROFILE_NAME');
    expect(text).toContain('IMAGE_CAPTION');
    expect(text).toContain('FILE_NAME.pdf');
    expect(text).toContain('VIDEO_CAPTION');
  });

  it('never emits formatting props, asset URLs or ids', () => {
    const { text } = blocknote(ALL_BLOCKS);
    for (const noise of EXPECTED_ABSENT) {
      expect(text, `leaked ${noise}`).not.toContain(noise);
    }
  });

  it('separates blocks with a newline so a heading does not run into the next paragraph', () => {
    const { text } = blocknote(ALL_BLOCKS);
    expect(text).toContain('HEADING_TEXT\nPARAGRAPH_TEXT');
    expect(text).not.toContain('HEADING_TEXTPARAGRAPH_TEXT');
    // Table rows are lines too.
    expect(text).toContain('TABLE_HEAD_A TABLE_HEAD_B\nTABLE_CELL_A TABLE_CELL_B');
  });

  it('a locked section gives its title and nothing below it, references included', () => {
    const { text, references } = blocknote(ALL_BLOCKS);
    expect(text).toContain('LOCKED_TITLE_TEXT');
    expect(text).not.toContain('LOCKED_BODY_TEXT');
    expect(text).not.toContain('LOCKED_NESTED');
    expect(text).not.toContain('LOCKED_TERMINAL');
    expect(references).not.toContainEqual({ kind: 'page', id: 'LOCKED_PAGELINK_TARGET_ID' });

    // Nested in a column; the title is trimmed and no other prop is read.
    const page = [
      {
        id: 'cols',
        type: 'columnList',
        children: [
          {
            id: 'col',
            type: 'column',
            children: [
              {
                id: 'L',
                type: 'lockedSection',
                props: { title: ' Solution part 1 ', textColor: 'red' },
                children: [
                  {
                    id: 'L-p',
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'the answer is 42', styles: {} }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ];
    expect(blocknote(page).text).toBe('Solution part 1');

    // Only the title prop: inline content on a locked section is not read.
    const odd = [
      {
        id: 'L2',
        type: 'lockedSection',
        props: {},
        content: [{ type: 'text', text: 'NOT_A_TITLE', styles: {} }],
        children: [],
      },
    ];
    expect(blocknote(odd).text).toBe('');
  });

  it('a checkable heading extracts like any heading', () => {
    const heading = (props: Record<string, unknown>) => [
      {
        id: 'h',
        type: 'heading',
        props: { level: 2, ...props },
        content: [{ type: 'text', text: 'Step 1', styles: {} }],
        children: [],
      },
    ];
    expect(blocknote(heading({ checkable: true }))).toEqual(blocknote(heading({})));
    expect(blocknote(heading({ checkable: true })).text).toBe('Step 1');
  });

  it('a step heading starts with its number as the reader draws it', () => {
    const h = (id: string, level: number, label: string, props: Record<string, unknown> = {}) => ({
      id,
      type: 'heading',
      props: { level, ...props },
      content: [{ type: 'text', text: label, styles: {} }],
      children: [],
    });
    const p = (id: string, label: string) => ({
      id,
      type: 'paragraph',
      props: {},
      content: [{ type: 'text', text: label, styles: {} }],
      children: [],
    });
    const column = (id: string, children: unknown[]) => ({
      id,
      type: 'column',
      props: {},
      children,
    });
    const page = [
      h('s1', 1, 'Install', { step: true }),
      p('a', 'Get the tools.'),
      h('s2', 1, 'Configure', { step: true, checkable: true }),
      h('s2a', 2, 'Edit the file', { step: true }),
      h('s2b', 2, 'Save it', { step: true }),
      // The prop on an H3 is not a step.
      h('deep', 3, 'Deep heading', { step: true }),
      // A column is a list of its own.
      {
        id: 'cols',
        type: 'columnList',
        props: {},
        children: [column('c1', [h('cs', 2, 'In a column', { step: true })])],
      },
      // A locked body is never in this text.
      {
        id: 'lock',
        type: 'lockedSection',
        props: { title: 'Hint' },
        children: [h('ls', 1, 'Hidden step', { step: true })],
      },
      h('s3', 1, 'Run it', { step: true }),
      h('plain', 1, 'Plain heading'),
      h('s4', 1, 'Starts again', { step: true }),
    ];
    expect(blocknote(page).text).toBe(
      [
        '1. Install',
        'Get the tools.',
        '2. Configure',
        '1. Edit the file',
        '2. Save it',
        'Deep heading',
        '1. In a column',
        'Hint',
        '3. Run it',
        'Plain heading',
        '1. Starts again',
      ].join('\n')
    );
  });

  describe('step numbers and locked bodies', () => {
    const h = (id: string, level: number, label: string, step = true) => ({
      id,
      type: 'heading',
      props: { level, ...(step ? { step: true } : {}) },
      content: label ? [{ type: 'text', text: label, styles: {} }] : [],
      children: [],
    });
    const locked = (id: string, children: unknown[]) => ({
      id,
      type: 'lockedSection',
      props: { title: `Locked ${id}` },
      content: [],
      children,
    });
    /** Every locked body removed, written out here rather than with the library's redaction. */
    const withoutBodies = (blocks: unknown[]): unknown[] =>
      blocks.map(raw => {
        const block = raw as { type: string; children?: unknown[] };
        if (block.type === 'lockedSection') return { ...block, children: [] };
        return Array.isArray(block.children)
          ? { ...block, children: withoutBodies(block.children) }
          : block;
      });

    it('a step inside a locked body never changes a visible number, even with the same id', () => {
      const page = [
        h('v', 1, 'Visible'),
        locked('L', [h('x1', 1, 'Hidden A'), h('x2', 1, 'Hidden B'), h('v', 1, 'Hidden C')]),
        h('w', 1, 'Next'),
      ];
      expect(blocknote(page).text).toBe(['1. Visible', 'Locked L', '2. Next'].join('\n'));
    });

    it('an empty step gives no line, and the next step still counts it', () => {
      const page = [h('a', 1, 'First'), h('e', 1, ''), h('b', 1, 'Third')];
      expect(blocknote(page).text).toBe(['1. First', '3. Third'].join('\n'));
      expect(blocknote([h('e', 1, '   ')]).text).toBe('');
    });

    it('the text of any document is the text of the document without its locked bodies', () => {
      // mulberry32: deterministic, and every bit of it varies.
      let seed = 11;
      const rand = (n: number) => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % n;
      };
      // A small id pool, so ids repeat inside and outside locked bodies.
      const id = () => `id${rand(6)}`;
      const block = (depth: number): unknown => {
        const pick = rand(depth > 1 ? 3 : 4);
        if (pick === 0)
          return {
            id: id(),
            type: 'paragraph',
            props: {},
            content: [{ type: 'text', text: `p${rand(100)}`, styles: {} }],
            children: [],
          };
        if (pick === 3)
          return locked(
            id(),
            Array.from({ length: 1 + rand(5) }, () => block(depth + 1))
          );
        return h(id(), 1 + rand(3), rand(5) === 0 ? '' : `t${rand(100)}`, rand(4) !== 0);
      };
      for (let doc = 0; doc < 300; doc++) {
        const page = Array.from({ length: 3 + rand(10) }, () => block(0));
        expect(blocknote(page), `doc ${doc}`).toEqual(blocknote(withoutBodies(page)));
      }
    });
  });

  it('a student check list item extracts like any check list item (no per-reader state)', () => {
    const item = (props: Record<string, unknown>) => [
      {
        id: 'i',
        type: 'checkListItem',
        props: { checked: true, ...props },
        content: [{ type: 'text', text: 'Install Node', styles: {} }],
        children: [],
      },
    ];
    expect(blocknote(item({ personal: true }))).toEqual(blocknote(item({})));
    expect(blocknote(item({ personal: true })).text).toBe('Install Node');
  });

  it('prepends the title when one is given', () => {
    const { text } = blocknote(ALL_BLOCKS, 'Assessment Schedule');
    expect(text.split('\n')[0]).toBe('Assessment Schedule');
  });

  it('reports no notes for a page', () => {
    expect(blocknote(ALL_BLOCKS).notes).toBe('');
  });

  it('accepts both stored shapes — the { blocks } wrapper and a bare array', () => {
    const wrapped = blocknote({ blocks: ALL_BLOCKS, coverImage: { url: 'x', position: 50 } });
    const bare = blocknote(ALL_BLOCKS);
    const asString = blocknote(JSON.stringify({ blocks: ALL_BLOCKS }));
    expect(wrapped.text).toBe(bare.text);
    expect(asString.text).toBe(bare.text);
  });

  it('treats an absent document as empty and an unreadable one as a failure', () => {
    for (const absent of [null, undefined, '', '   ']) {
      expect(blocknote(absent)).toEqual({ ok: true, text: '', notes: '', references: [] });
    }
    for (const broken of ['not json', '[', '{', {}, 42, { blocks: 'nope' }]) {
      expect(() => blocknote(broken)).not.toThrow();
      const result = blocknote(broken);
      expect(result.ok, `for ${JSON.stringify(broken) ?? String(broken)}`).toBe(false);
      expect(result.text).toBe('');
      expect(result.error).toMatch(/could not be parsed/);
    }
  });

  it("the OLD collectText yields '' for exactly the blocks this extractor exists for", () => {
    const byId = (id: string) => ALL_BLOCKS.find(b => (b as { id?: string }).id === id);
    for (const id of ['b-terminal', 'b-navgrid', 'b-columnlist', 'b-profile', 'b-image']) {
      expect(legacyPreview(byId(id)), `${id} unexpectedly had content`).toBe('');
    }
    const { text } = blocknote(ALL_BLOCKS);
    expect(text).not.toBe('');
    expect(text).toContain('TERMINAL_CODE npm run dev');
    expect(text).toContain('COLUMN_HEADING_TEXT');
  });
});

describe('extractText — cross-references never enter the text', () => {
  it('returns pageLink and navGrid targets in references, not their labels in text', () => {
    const { text, references } = blocknote(ALL_BLOCKS);

    expect(references).toEqual(EXPECTED_REFERENCES);

    // Targets only. Labels, titles and ids all stay out of the embedded text.
    expect(text).not.toContain('PAGELINK_TITLE');
    expect(text).not.toContain('NAVGRID_PAGE_TITLE');
    expect(text).not.toContain('NAVGRID_EXTERNAL_LABEL');
    expect(text).not.toContain('Schedule');
    // The JSON envelope itself never lands in the index either.
    expect(text).not.toContain('"kind"');
    expect(text).not.toContain('pageId');
  });

  it('keeps a draft page title out of a published page that links to it', () => {
    // The containing page is published; the two things it points at are not.
    // This page's `is_draft` says nothing about theirs, so neither title may
    // ride along into a student-visible snippet.
    const page = [
      {
        id: 'p1',
        type: 'paragraph',
        props: {},
        content: [{ type: 'text', text: 'Everything you need is linked below.', styles: {} }],
        children: [],
      },
      {
        id: 'p2',
        type: 'pageLink',
        props: { pageId: 'draft-page-uuid', pageTitle: 'Exam 2 Solutions' },
        children: [],
      },
      {
        id: 'p3',
        type: 'navGrid',
        props: {
          entries: JSON.stringify([
            { kind: 'page', pageId: 'other-draft-uuid', title: 'Unreleased Final Project' },
          ]),
          columns: 2,
        },
        children: [],
      },
    ];

    const { ok, text, references } = blocknote(page, 'Course Home');

    expect(ok).toBe(true);
    expect(text).toBe('Course Home\nEverything you need is linked below.');
    expect(text).not.toContain('Exam 2 Solutions');
    expect(text).not.toContain('Unreleased Final Project');
    expect(references).toEqual([
      { kind: 'page', id: 'draft-page-uuid' },
      { kind: 'page', id: 'other-draft-uuid' },
    ]);
  });

  it('drops an entry whose URL cannot be made safe', () => {
    const page = [
      {
        id: 'n1',
        type: 'navGrid',
        props: {
          entries: JSON.stringify([
            { kind: 'external', url: 'javascript:alert(1)', label: 'Click me' },
          ]),
        },
        children: [],
      },
    ];
    const { text, references } = blocknote(page);
    expect(references).toEqual([]);
    expect(text).toBe('');
  });
});

/**
 * Whole pages, in the shape a content repo stores them — the `{ blocks }`
 * wrapper, the real prop names, the real nesting — for an invented course.
 *
 * `allBlocks.ts` holds the block table to its word one type at a time. These
 * two prove the same walker survives a document laid out by a person: a page
 * whose entire staff list is reachable only through `columnList → column →
 * profile.props`, and a page whose one outbound link must leave its target
 * behind in `references` and its label nowhere at all.
 */
describe('extractText — blocknote, whole pages', () => {
  it('pulls profile names out of a columnList page', () => {
    const { text } = blocknote(fixture('sample-page-home.content.json'), 'Intro to Widgets');

    expect(text.split('\n')[0]).toBe('Intro to Widgets');
    // Every one of these is a `profile` block nested two deep inside a
    // columnList: prop-carried text behind a children recursion.
    expect(text).toContain('Ada Lamplight');
    expect(text).toContain('Head Coach');
    expect(text).toContain('Teaching Assistant');
    // Six profiles, three columns apiece across TWO columnLists: every one
    // arrives, so the recursion runs on each list and not merely the first.
    expect(text.match(/Teaching Assistant/g)).toHaveLength(5);
    // A heading that lives at the top level, to prove both paths run.
    expect(text).toContain('Staff Directory');
    expect(text).not.toContain('backgroundColor');
    expect(text).not.toContain('raw.githubusercontent.com');
  });

  it('keeps a pageLink target out of the text and in the references', () => {
    const { text, references } = blocknote(fixture('sample-page-prelab.content.json'));

    expect(text).not.toContain('Lab 4:  Widget Dashboard');
    expect(references).toEqual([{ kind: 'page', id: '9f2b41c6-70ad-4d38-a0c1-2b6e5c8d4411' }]);
    expect(text.length).toBeGreaterThan(200);
  });
});

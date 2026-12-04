/**
 * @vitest-environment jsdom
 *
 * A step heading moved past H2 stops being a step: BlockNote merges props on
 * a level change, and the Step switch is hidden past H2, so without this
 * H2 → H3 → H2 would bring the step back. Drives a real editor (the page
 * schema), locally and through Yjs.
 */
import { BlockNoteEditor } from '@blocknote/core';
import { withCollaboration } from '@blocknote/core/yjs';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { FRAGMENT } from '../constants.ts';
import { createPageSchema } from '../schema.ts';
import { stepLayout } from '../sections.ts';
import { pageContentToYDoc } from '../server.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Editor = BlockNoteEditor<any, any, any>;
type AnyBlock = { id: string; type: string; props: Record<string, unknown> };

const text = (value: string) => [{ type: 'text', text: value, styles: {} }];
const heading = (id: string, value: string, props: Record<string, unknown> = {}) => ({
  id,
  type: 'heading',
  props: { level: 2, ...props },
  content: text(value),
  children: [],
});
const para = (id: string, value: string) => ({
  id,
  type: 'paragraph',
  content: text(value),
  children: [],
});

if (!window.localStorage) {
  const store = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
    },
  });
}

let editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors) editor._tiptapEditor.destroy();
  editors = [];
  document.body.innerHTML = '';
});

function attach(editor: Editor): Editor {
  const root = document.createElement('div');
  document.body.appendChild(root);
  editor.mount(root);
  editors.push(editor);
  return editor;
}

const mount = (initialContent: unknown[]) =>
  attach(
    BlockNoteEditor.create({
      schema: createPageSchema(),
      initialContent: initialContent as never,
    }) as Editor
  );

const blocks = (editor: Editor) => editor.document as unknown as AnyBlock[];
const props = (editor: Editor, id: string) => blocks(editor).find(block => block.id === id)!.props;
/** As BlockNote's Mod-Alt-<level> and the block menu do it. */
const setLevel = (editor: Editor, id: string, level: number) =>
  editor.updateBlock(id, { type: 'heading', props: { level } } as never);

const run = () => [
  heading('a', 'Alpha', { step: true }),
  para('p', 'Alpha body.'),
  heading('b', 'Bravo', { step: true }),
  heading('c', 'Charlie', { step: true }),
];

describe('a step heading moved past H2', () => {
  it('H2 → H3 clears `step` (no key left, as the Step switch’s off); back to H2 it stays plain', () => {
    const editor = mount(run());
    setLevel(editor, 'b', 3);
    expect(props(editor, 'b').level).toBe(3);
    expect('step' in props(editor, 'b')).toBe(false);
    setLevel(editor, 'b', 2);
    expect(props(editor, 'b').level).toBe(2);
    expect('step' in props(editor, 'b')).toBe(false);
    // b is a plain H2 now: it ends a's run, and c starts a new one.
    const layout = stepLayout(blocks(editor));
    expect(layout.has('b')).toBe(false);
    expect(layout.get('c')?.number).toBe(1);

    // The same as the switch turning the step off.
    const other = mount(run());
    other.updateBlock('b', { props: { step: undefined } } as never);
    expect(props(other, 'b')).toEqual(props(editor, 'b'));
  });

  it('H1 and H2 keep it: a step moved between them is still a step', () => {
    const editor = mount(run());
    setLevel(editor, 'b', 1);
    expect(props(editor, 'b')).toMatchObject({ level: 1, step: true });
    setLevel(editor, 'b', 2);
    expect(props(editor, 'b')).toMatchObject({ level: 2, step: true });
  });

  it('one undo takes the level and the step back', () => {
    const editor = mount(run());
    setLevel(editor, 'b', 3);
    editor.undo();
    expect(props(editor, 'b')).toMatchObject({ level: 2, step: true });
    expect(stepLayout(blocks(editor)).get('b')?.number).toBe(2);
  });

  it('a stored H3 that carries the prop is left as it is, loaded and while typing elsewhere', () => {
    const editor = mount([heading('h3', 'Deep', { level: 3, step: true }), para('p', 'Body')]);
    expect(props(editor, 'h3')).toMatchObject({ level: 3, step: true });
    editor.insertInlineContent('more ');
    editor.updateBlock('p', { content: 'Edited body' } as never);
    expect(props(editor, 'h3')).toMatchObject({ level: 3, step: true });
  });
});

describe('live (Yjs)', () => {
  function pair(initialContent: unknown[]) {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const seed = Y.encodeStateAsUpdate(pageContentToYDoc({ blocks: initialContent }));
    Y.applyUpdate(docA, seed);
    Y.applyUpdate(docB, seed);
    const own = { a: 0, b: 0 };
    docA.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'remote') return;
      own.a += 1;
      Y.applyUpdate(docB, update, 'remote');
    });
    docB.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'remote') return;
      own.b += 1;
      Y.applyUpdate(docA, update, 'remote');
    });
    const make = (doc: Y.Doc, name: string) =>
      attach(
        BlockNoteEditor.create(
          withCollaboration({
            schema: createPageSchema(),
            collaboration: {
              provider: undefined,
              fragment: doc.getXmlFragment(FRAGMENT),
              user: { name, color: '#000' },
            },
          } as never)
        ) as Editor
      );
    return { a: make(docA, 'a'), b: make(docB, 'b'), own, docA };
  }

  it('the other editor sees the step cleared and writes nothing of its own', () => {
    const { a, b, own, docA } = pair(run());
    own.a = 0;
    own.b = 0;
    setLevel(a, 'b', 3);
    expect(props(b, 'b').level).toBe(3);
    expect('step' in props(b, 'b')).toBe(false);
    expect(own.b).toBe(0);
    expect(own.a).toBeGreaterThan(0);
    // No `step` attribute stays on the heading in the shared document.
    expect(JSON.stringify(docA.getXmlFragment(FRAGMENT).toJSON())).not.toMatch(/step="true"/);
    // One undo takes both back, for both editors.
    a.undo();
    expect(props(a, 'b')).toMatchObject({ level: 2, step: true });
    expect(props(b, 'b')).toMatchObject({ level: 2, step: true });
  });

  it('a stored H3 step is not rewritten by either editor', () => {
    const { a, b, own } = pair([
      heading('h3', 'Deep', { level: 3, step: true }),
      para('p', 'Body'),
    ]);
    expect(own).toEqual({ a: 0, b: 0 });
    a.updateBlock('p', { content: 'Edited body' } as never);
    expect(own.b).toBe(0);
    expect(props(a, 'h3')).toMatchObject({ level: 3, step: true });
    expect(props(b, 'h3')).toMatchObject({ level: 3, step: true });
  });
});

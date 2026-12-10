import { createExtension } from '@blocknote/core';
import { Plugin, PluginKey, type EditorState, type Transaction } from 'prosemirror-state';

import { TERM_MARK } from './termMarks.ts';

/**
 * Paste and drop keep a term mark only for a term id this editor knows: one
 * of the class's terms it has loaded (`lexicon.terms`, and those written in
 * this visit), or one that has been in this editor's document at any moment
 * of this session (what the page opened with, a live peer's or an MCP
 * client's mark, a word cut a moment ago). So a drag, or a cut and paste
 * inside the page, keeps every mark it carries; a word copied from another
 * page of this class pastes as the term; any other id (another class's, one
 * this class does not have, or HTML from outside that only looks like a
 * term) pastes as its text alone. The editing schema reads
 * `span.lx-term[data-term-id]` (`EditorTermStyle`).
 *
 * One ProseMirror `transformPasted`: BlockNote's internal paste
 * (`blocknote/html`), its `text/html` path and drops (a block or text dragged
 * inside the editor included) all reach it.
 */

type PMNode = EditorState['doc'];
type PMFragment = PMNode['content'];
type PMSlice = ReturnType<PMNode['slice']>;
type PMMark = PMNode['marks'][number];

/** Whether a term id may stay on pasted text. */
export type IsKnownTerm = (id: unknown) => boolean;

/**
 * `fragment` with every term mark `isKnown` refuses taken off (the text
 * stays), or `fragment` itself when nothing changed. Rebuilt through
 * `Fragment.fromArray` so text left with the same marks joins up again.
 */
function keepKnownIn(fragment: PMFragment, isKnown: IsKnownTerm): PMFragment {
  let changed = false;
  const children: PMNode[] = [];
  fragment.forEach(node => {
    let next = node;
    if (node.isText) {
      const marks = node.marks.filter(
        mark => mark.type.name !== TERM_MARK || isKnown(mark.attrs.stringValue)
      );
      if (marks.length !== node.marks.length) next = node.mark(marks);
    } else if (node.content.size > 0) {
      const content = keepKnownIn(node.content, isKnown);
      if (content !== node.content) next = node.copy(content);
    }
    if (next !== node) changed = true;
    children.push(next);
  });
  if (!changed) return fragment;
  // prosemirror-model is not a dependency of this app: its classes are
  // reached through the instances in hand.
  const FragmentClass = fragment.constructor as unknown as {
    fromArray(nodes: readonly PMNode[]): PMFragment;
  };
  return FragmentClass.fromArray(children);
}

/** `slice` with the term marks `isKnown` refuses taken off. */
export function keepKnownTerms(slice: PMSlice, isKnown: IsKnownTerm): PMSlice {
  const content = keepKnownIn(slice.content, isKnown);
  if (content === slice.content) return slice;
  const SliceClass = slice.constructor as unknown as new (
    content: PMFragment,
    openStart: number,
    openEnd: number
  ) => PMSlice;
  return new SliceClass(content, slice.openStart, slice.openEnd);
}

function addTermId(mark: PMMark, into: Set<string>) {
  if (mark.type.name !== TERM_MARK) return;
  const id = mark.attrs.stringValue;
  if (typeof id === 'string' && id) into.add(id);
}

/** Every term id marked in `fragment`, added to `into`. */
export function collectTermIds(fragment: PMFragment, into: Set<string>) {
  fragment.descendants(node => {
    if (node.isText) for (const mark of node.marks) addTermId(mark, into);
    return true;
  });
}

/**
 * The term ids a transaction brings into the document: the content its
 * replace steps insert and the marks its mark steps add. Read off the steps:
 * a keystroke reads the few characters it types. A live peer's update is
 * the one large step, since y-prosemirror applies it as a replace of the
 * whole document. Step classes are duck-typed (prosemirror-transform is not
 * a dependency of this app).
 */
export function collectTransactionTermIds(tr: Transaction, into: Set<string>) {
  for (const step of tr.steps) {
    const { slice, mark } = step as unknown as { slice?: PMSlice; mark?: PMMark };
    if (slice?.content) collectTermIds(slice.content, into);
    if (mark?.type) addTermId(mark, into);
  }
}

const termPasteKey = new PluginKey<null>('lexiconTermPaste');

/**
 * The editor extension. `isKnown` is read at each paste, so terms defined
 * after the editor was made count. Ids seen in the document are kept for the
 * life of the editor and never dropped (a cut takes the mark out of the
 * document before the paste puts it back).
 */
export function termPasteExtension(isKnown: IsKnownTerm) {
  const seen = new Set<string>();
  const keep: IsKnownTerm = id => (typeof id === 'string' && seen.has(id)) || isKnown(id);
  return createExtension(() => ({
    key: 'lexiconTermPaste',
    prosemirrorPlugins: [
      new Plugin<null>({
        key: termPasteKey,
        state: {
          init: (_config, state) => {
            collectTermIds(state.doc.content, seen);
            return null;
          },
          apply: (tr, value) => {
            if (tr.docChanged) collectTransactionTermIds(tr, seen);
            return value;
          },
        },
        props: { transformPasted: slice => keepKnownTerms(slice, keep) },
      }),
    ],
  }))();
}

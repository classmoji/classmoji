import { createExtension } from '@blocknote/core';
import { Plugin, PluginKey, type EditorState } from 'prosemirror-state';

import { TERM_MARK } from './termMarks.ts';

/**
 * Paste keeps a term mark only for a term the editor has loaded: the
 * class's own (`lexicon.terms`). The editing schema reads
 * `span.lx-term[data-term-id]` (`EditorTermStyle`), so a word copied from a
 * page of this class pastes as the term; any other id (another class's, one
 * this class does not have, or HTML from outside that only looks like a term)
 * pastes as its text alone.
 *
 * One ProseMirror `transformPasted`: BlockNote's internal paste
 * (`blocknote/html`), its `text/html` path and drops all reach it.
 */

type PMNode = EditorState['doc'];
type PMFragment = PMNode['content'];
type PMSlice = ReturnType<PMNode['slice']>;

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

const termPasteKey = new PluginKey('lexiconTermPaste');

/**
 * The editor extension. `isKnown` is read at each paste, so terms defined
 * after the editor was made count. The page loader hands every editor every
 * term of the classroom; if that read failed, the list is empty and every
 * pasted mark goes (its text stays).
 */
export function termPasteExtension(isKnown: IsKnownTerm) {
  return createExtension(() => ({
    key: 'lexiconTermPaste',
    prosemirrorPlugins: [
      new Plugin({
        key: termPasteKey,
        props: { transformPasted: slice => keepKnownTerms(slice, isKnown) },
      }),
    ],
  }))();
}

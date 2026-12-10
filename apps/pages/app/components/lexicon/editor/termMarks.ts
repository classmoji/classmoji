import type { BlockNoteEditor } from '@blocknote/core';
import type { EditorState, Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import { LEXICON_LIMITS } from '@classmoji/utils';

/**
 * The term mark in the editor's ProseMirror document: what a Define can
 * apply to, the term at the cursor, and the other plain mentions of a term.
 *
 * Positions are read from the editor's state at the moment of use, never kept
 * across a save or a live peer's edit: a caller reads the selection again
 * when it applies (`rangeStill`).
 */

type PMNode = EditorState['doc'];
type PMMark = ReturnType<PMNode['resolve']>['marks'] extends () => readonly (infer M)[] ? M : never;

/** The part of a BlockNote editor this module uses. */
export interface TermMarkEditor {
  prosemirrorState: EditorState;
  transact: (callback: (tr: Transaction) => void) => void;
}

/**
 * The part of the page's BlockNote editor the lexicon controls use (the
 * page's editor, whatever its schema).
 */
export interface LexiconHostEditor extends TermMarkEditor {
  readonly prosemirrorView: EditorView | undefined;
  readonly isEditable: boolean;
  isFocused(): boolean;
  focus(): void;
  getExtension: BlockNoteEditor['getExtension'];
  onSelectionChange(callback: () => void): (() => void) | void;
  onChange(callback: () => void): (() => void) | void;
}

export const TERM_MARK = 'term';

/** Define from the keyboard: Cmd+Shift+D on a Mac, Ctrl+Shift+D elsewhere. */
export const DEFINE_SHORTCUT = 'Mod+Shift+D';

export function isDefineShortcut(event: KeyboardEvent): boolean {
  return (
    event.shiftKey && !event.altKey && (event.metaKey || event.ctrlKey) && event.code === 'KeyD'
  );
}

export interface TextRange {
  from: number;
  to: number;
  text: string;
}

export interface TermRange {
  id: string;
  from: number;
  to: number;
}

function termType(state: EditorState) {
  return state.schema.marks[TERM_MARK] ?? null;
}

function isCodeParent(node: PMNode): boolean {
  return Boolean(node.type.spec.code);
}

/**
 * The selection as a Define can mark it: text in ONE block that is not a code
 * block, with surrounding spaces left out, at most a term's length. Null for
 * anything else (an empty or cross-block selection, a code block, a node
 * selection).
 */
export function selectionForDefine(state: EditorState): TextRange | null {
  const { selection } = state;
  if (selection.empty) return null;
  const { $from, $to } = selection;
  if (!$from.parent.isTextblock || $from.parent !== $to.parent) return null;
  if (isCodeParent($from.parent)) return null;
  const raw = state.doc.textBetween(selection.from, selection.to, '\n', '\n');
  if (raw.includes('\n')) return null;
  const lead = raw.length - raw.trimStart().length;
  const trail = raw.length - raw.trimEnd().length;
  const text = raw.trim();
  if (!text || text.length > LEXICON_LIMITS.termMaxChars) return null;
  return { from: selection.from + lead, to: selection.to - trail, text };
}

/** The contiguous run of `mark` around `pos` inside its textblock. */
function markRunAt(state: EditorState, pos: number, mark: PMMark): { from: number; to: number } {
  const $pos = state.doc.resolve(pos);
  const parent = $pos.parent;
  const start = $pos.start();
  let from = -1;
  let to = -1;
  let offset = 0;
  let runFrom = -1;
  for (let index = 0; index < parent.childCount; index += 1) {
    const child = parent.child(index);
    const childFrom = start + offset;
    const childTo = childFrom + child.nodeSize;
    if (mark.isInSet(child.marks)) {
      if (runFrom < 0) runFrom = childFrom;
      if (childFrom <= pos && pos <= childTo) {
        from = runFrom;
        to = childTo;
      } else if (from >= 0 && to === childFrom) {
        to = childTo;
      }
    } else {
      if (from >= 0) break;
      runFrom = -1;
    }
    offset += child.nodeSize;
  }
  return from >= 0 ? { from, to } : { from: pos, to: pos };
}

/**
 * The term the selection is in: for an empty selection the term around the
 * cursor (or starting right after it), for a selection the term at its
 * start. Its whole run, as far as the same term id goes.
 */
export function termAtSelection(state: EditorState): TermRange | null {
  const type = termType(state);
  if (!type) return null;
  const { $from, empty } = state.selection;
  if (!$from.parent.isTextblock) return null;
  const inside = type.isInSet($from.marks());
  const after = $from.nodeAfter ? type.isInSet($from.nodeAfter.marks) : null;
  const before = empty && $from.nodeBefore ? type.isInSet($from.nodeBefore.marks) : null;
  const mark = inside ?? after ?? before;
  if (!mark) return null;
  const id = typeof mark.attrs.stringValue === 'string' ? mark.attrs.stringValue : '';
  if (!id) return null;
  const run = markRunAt(state, $from.pos, mark);
  if (run.from === run.to) return null;
  return { id, ...run };
}

/**
 * `expected` if the document still holds it: the selection when it is the
 * same text (a live peer's edits move it), else the stored range when the
 * same text is still there. Null when the text has changed.
 */
export function rangeStill(state: EditorState, expected: TextRange): TextRange | null {
  const now = selectionForDefine(state);
  if (now && now.text === expected.text) return now;
  const size = state.doc.content.size;
  if (expected.from < 0 || expected.to > size || expected.from >= expected.to) return null;
  try {
    const $from = state.doc.resolve(expected.from);
    const $to = state.doc.resolve(expected.to);
    if ($from.parent !== $to.parent || isCodeParent($from.parent)) return null;
  } catch {
    return null;
  }
  return state.doc.textBetween(expected.from, expected.to) === expected.text ? expected : null;
}

/** The run of term `id` still at `expected` (or at the cursor), else null. */
export function termRangeStill(state: EditorState, expected: TermRange): TermRange | null {
  const here = termAtSelection(state);
  if (here && here.id === expected.id) return here;
  const type = termType(state);
  if (!type || expected.to > state.doc.content.size || expected.from >= expected.to) return null;
  let found: TermRange | null = null;
  state.doc.nodesBetween(expected.from, expected.to, (node, pos) => {
    if (found || !node.isText) return;
    const mark = type.isInSet(node.marks);
    if (mark && mark.attrs.stringValue === expected.id) {
      const run = markRunAt(state, Math.max(pos, expected.from), mark);
      if (run.from < run.to) found = { id: expected.id, ...run };
    }
  });
  return found;
}

/** Mark `range` as term `termId` (replacing any other term there). */
export function applyTermMark(
  editor: TermMarkEditor,
  range: { from: number; to: number },
  termId: string
) {
  const type = termType(editor.prosemirrorState);
  if (!type) return false;
  editor.transact(tr => {
    tr.addMark(range.from, range.to, type.create({ stringValue: termId }));
  });
  return true;
}

/** Take the term mark off `range` (the text stays). */
export function removeTermMark(editor: TermMarkEditor, range: { from: number; to: number }) {
  const type = termType(editor.prosemirrorState);
  if (!type) return false;
  editor.transact(tr => {
    tr.removeMark(range.from, range.to, type);
  });
  return true;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The plain mentions of any of `names` in the document: whole words, any
 * case, in text that is not in a code block, not inline code and not already
 * a term. Longer names win where two overlap. `except` (the run just marked)
 * is never one.
 */
export function findMentions(
  state: EditorState,
  names: readonly string[],
  except: { from: number; to: number } | null = null
): { from: number; to: number }[] {
  const type = termType(state);
  const code = state.schema.marks.code ?? null;
  const cleaned = [...new Set(names.map(name => name.trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length
  );
  if (!type || cleaned.length === 0) return [];
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${cleaned.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}_])`,
    'giu'
  );
  const out: { from: number; to: number }[] = [];
  state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (isCodeParent(node)) return false;
    // The block's text, one character per position (a non-text inline node
    // stands in as one object character), with what each position may be.
    let text = '';
    const plain: boolean[] = [];
    node.forEach(child => {
      if (child.isText && child.text) {
        const ok = !type.isInSet(child.marks) && !(code && code.isInSet(child.marks));
        text += child.text;
        for (let i = 0; i < child.text.length; i += 1) plain.push(ok);
      } else {
        text += '￼'.repeat(child.nodeSize);
        for (let i = 0; i < child.nodeSize; i += 1) plain.push(false);
      }
    });
    const start = pos + 1;
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0;
      const length = match[0].length;
      let ok = true;
      for (let i = index; i < index + length; i += 1) {
        if (!plain[i]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const from = start + index;
      const to = from + length;
      if (except && from < except.to && to > except.from) continue;
      out.push({ from, to });
    }
    return false;
  });
  return out;
}

/** The names a term's mentions are found by: its name, then its other names. */
export function termNames(term: { term: string; aliases: readonly string[] }): string[] {
  return [term.term, ...term.aliases];
}

/**
 * How many plain mentions of `names` there are besides `except` (the text
 * marked, or about to be): what the Define panel's hint says and the offer
 * after a mark asks about, counted the one way.
 */
export function otherMentionCount(
  state: EditorState,
  names: readonly string[],
  except: { from: number; to: number } | null
): number {
  try {
    return findMentions(state, names, except).length;
  } catch {
    return 0;
  }
}

/** Mark every range in `ranges` as term `termId`, in one change. */
export function applyTermMarks(
  editor: TermMarkEditor,
  ranges: readonly { from: number; to: number }[],
  termId: string
): number {
  const type = termType(editor.prosemirrorState);
  if (!type || ranges.length === 0) return 0;
  editor.transact(tr => {
    for (const range of ranges)
      tr.addMark(range.from, range.to, type.create({ stringValue: termId }));
  });
  return ranges.length;
}

export interface MarkedWord {
  id: string;
  from: number;
  to: number;
  text: string;
}

/**
 * The marked words whose term id `resolves` does not know, in document order:
 * one entry per run of the same id (adjacent text nodes, bold in the middle
 * of a word say, are one word).
 */
export function unresolvedTermMarks(
  state: EditorState,
  resolves: (termId: string) => boolean
): MarkedWord[] {
  const type = termType(state);
  if (!type) return [];
  const out: MarkedWord[] = [];
  state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return true;
    const mark = type.isInSet(node.marks);
    const id = mark && typeof mark.attrs.stringValue === 'string' ? mark.attrs.stringValue : '';
    if (!mark || resolves(id)) return false;
    const last = out[out.length - 1];
    if (last && last.id === id && last.to === pos) {
      last.to = pos + node.nodeSize;
      last.text += node.text;
    } else {
      out.push({ id, from: pos, to: pos + node.nodeSize, text: node.text });
    }
    return false;
  });
  return out;
}

/**
 * Take the term mark off every word marked with an id `resolves` does not
 * know (the words stay), in one change. How many words it unmarked.
 */
export function removeUnresolvedTermMarks(
  editor: TermMarkEditor,
  resolves: (termId: string) => boolean
): number {
  const state = editor.prosemirrorState;
  const type = termType(state);
  const words = unresolvedTermMarks(state, resolves);
  if (!type || words.length === 0) return 0;
  editor.transact(tr => {
    for (const word of words) tr.removeMark(word.from, word.to, type);
  });
  return words.length;
}

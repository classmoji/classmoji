import { useCallback, useRef, useState, type ReactNode } from 'react';
import { addedTermMarks } from '@classmoji/utils';

import { ConfirmDialog } from '~/components/forms/ConfirmDialog.tsx';
import { listJoin } from '~/utils/listText.ts';
import type { LexiconCards } from '../types.ts';
import type { LexiconEditorValue } from './lexiconEditorContext.ts';
import {
  removeUnresolvedTermMarks,
  unresolvedTermMarks,
  type MarkedWord,
  type TermMarkEditor,
} from './termMarks.ts';

/**
 * What became of a save refused for a term mark:
 * - `removed`: the person took the marks of deleted terms off; save again.
 * - `declined`: they kept them; the page stays unsaved.
 * - `unavailable`: no such mark was found (the list could not be loaded or
 *   was not the whole list, this editor may not load it, or every mark in the
 *   document still names a term), so the server's sentence is all there is
 *   to show.
 */
export type StaleTermOutcome = 'removed' | 'declined' | 'unavailable';

const WORDS_NAMED = 5;

/** The marked words, quoted, as a sentence names them: at most five, then "and N more". */
export function namedWords(words: readonly MarkedWord[]): string {
  const unique = [...new Set(words.map(word => word.text.trim()).filter(Boolean))];
  const quoted = unique.slice(0, WORDS_NAMED).map(text => `“${text}”`);
  const more = unique.length - quoted.length;
  if (more > 0) return `${quoted.join(', ')} and ${more} more`;
  return listJoin(quoted);
}

/**
 * The term ids a save adds: the `term` values the editor's document carries
 * that `baseline` (the document the last successful save or load holds) does
 * not, by the server's own rule (`addedTermMarks`).
 */
function addedTermIds(document: unknown, baseline: unknown): Set<string> {
  return new Set(
    addedTermMarks(document, baseline).filter((value): value is string => typeof value === 'string')
  );
}

/**
 * Recover from a save refused for a term mark, given the editor's save
 * baseline (the block document the last successful save or load holds; null
 * when there is none yet).
 */
export type RecoverUnknownTerms = (baseline: unknown) => Promise<StaleTermOutcome>;

/**
 * After a save is refused for a term mark (a term deleted since the page was
 * opened): load the class's whole list again, find the words this save marks
 * anew (against `baseline`) with a term that is not in it, and ask whether to
 * take those marks off; older marks stay as they are, whatever they name.
 * When this save adds no such mark (or there is no baseline), every word
 * marked with a term not in the list is named instead: a save that merges
 * (or is sent as changes) is checked against the page as stored when it is
 * written, not against this baseline, so a mark the merge brings back can
 * refuse it too, and the person always gets a way to save. Nothing is
 * removed unless the whole list loaded and the person confirms; the words
 * themselves stay.
 */
export function useStaleTermRecovery(
  editor: TermMarkEditor & { readonly document: unknown },
  refresh: LexiconEditorValue['refresh']
): { recover: RecoverUnknownTerms; dialog: ReactNode } {
  const [words, setWords] = useState<MarkedWord[] | null>(null);
  const pending = useRef<{
    resolves: (termId: string) => boolean;
    settle: (outcome: StaleTermOutcome) => void;
  } | null>(null);

  const recover = useCallback(
    async (baseline: unknown): Promise<StaleTermOutcome> => {
      // A second refusal while the question is open answers the same question.
      pending.current?.settle('declined');
      pending.current = null;
      const terms: LexiconCards | null = await refresh();
      if (!terms) return 'unavailable';
      const inList = (id: string) => Object.hasOwn(terms, id);
      // First the marks this save adds whose term is gone (every other mark
      // resolves); failing those, every mark whose term is gone.
      let resolves = inList;
      let found: MarkedWord[] = [];
      if (baseline !== null && baseline !== undefined) {
        const added = addedTermIds(editor.document, baseline);
        const addedResolves = (id: string) => !added.has(id) || inList(id);
        found = unresolvedTermMarks(editor.prosemirrorState, addedResolves);
        if (found.length > 0) resolves = addedResolves;
      }
      if (found.length === 0) found = unresolvedTermMarks(editor.prosemirrorState, inList);
      if (found.length === 0) return 'unavailable';
      return new Promise<StaleTermOutcome>(resolve => {
        pending.current = { resolves, settle: resolve };
        setWords(found);
      });
    },
    [editor, refresh]
  );

  const settle = useCallback(
    (outcome: StaleTermOutcome) => {
      const open = pending.current;
      pending.current = null;
      setWords(null);
      if (!open) return;
      if (outcome === 'removed') {
        // Read the document again: the person may have typed meanwhile.
        const removed = removeUnresolvedTermMarks(editor, open.resolves);
        open.settle(removed > 0 ? 'removed' : 'unavailable');
        return;
      }
      open.settle(outcome);
    },
    [editor]
  );

  const count = words?.length ?? 0;
  const dialog = (
    <ConfirmDialog
      open={words !== null}
      title={
        count === 1 ? 'A marked word names a deleted term' : 'Some marked words name a deleted term'
      }
      body={
        words
          ? [
              `${namedWords(words)} ${count === 1 ? 'is' : 'are'} marked as a term that is no longer in this class’s lexicon, so the page can’t be saved with ${count === 1 ? 'that mark' : 'those marks'}.`,
              `Remove the ${count === 1 ? 'mark' : 'marks'} and save? The words stay on the page.`,
            ]
          : []
      }
      confirmLabel={count === 1 ? 'Remove mark and save' : 'Remove marks and save'}
      cancelLabel="Not now"
      onConfirm={() => settle('removed')}
      onCancel={() => settle('declined')}
    />
  );

  return { recover, dialog };
}

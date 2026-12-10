import { useCallback, useRef, useState, type ReactNode } from 'react';

import { ConfirmDialog } from '~/components/forms/ConfirmDialog.tsx';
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
 * - `unavailable`: no such mark was found (the list could not be loaded, this
 *   editor may not load it, or every mark still names a term), so the
 *   server's sentence is all there is to show.
 */
export type StaleTermOutcome = 'removed' | 'declined' | 'unavailable';

const WORDS_NAMED = 5;

/** The marked words, quoted, as a sentence names them: at most five, then "and N more". */
export function namedWords(words: readonly MarkedWord[]): string {
  const unique = [...new Set(words.map(word => word.text.trim()).filter(Boolean))];
  const quoted = unique.slice(0, WORDS_NAMED).map(text => `“${text}”`);
  const more = unique.length - quoted.length;
  if (more > 0) return `${quoted.join(', ')} and ${more} more`;
  if (quoted.length <= 1) return quoted.join('');
  return `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
}

/**
 * After a save is refused for a term mark (a term deleted since the page was
 * opened): load the class's whole list again, find the words still marked
 * with a term that is not in it, and ask whether to take those marks off.
 * Nothing is removed unless the list loaded and the person confirms; the
 * words themselves stay.
 */
export function useStaleTermRecovery(
  editor: TermMarkEditor,
  refresh: LexiconEditorValue['refresh']
): { recover: () => Promise<StaleTermOutcome>; dialog: ReactNode } {
  const [words, setWords] = useState<MarkedWord[] | null>(null);
  const pending = useRef<{ terms: LexiconCards; settle: (outcome: StaleTermOutcome) => void } | null>(
    null
  );

  const recover = useCallback(async (): Promise<StaleTermOutcome> => {
    // A second refusal while the question is open answers the same question.
    pending.current?.settle('declined');
    pending.current = null;
    const terms = await refresh();
    if (!terms) return 'unavailable';
    const found = unresolvedTermMarks(editor.prosemirrorState, id => Object.hasOwn(terms, id));
    if (found.length === 0) return 'unavailable';
    return new Promise<StaleTermOutcome>(resolve => {
      pending.current = { terms, settle: resolve };
      setWords(found);
    });
  }, [editor, refresh]);

  const settle = useCallback(
    (outcome: StaleTermOutcome) => {
      const open = pending.current;
      pending.current = null;
      setWords(null);
      if (!open) return;
      if (outcome === 'removed') {
        // Read the document again: the person may have typed meanwhile.
        const removed = removeUnresolvedTermMarks(editor, id => Object.hasOwn(open.terms, id));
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
      title={count === 1 ? 'A marked word names a deleted term' : 'Some marked words name a deleted term'}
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

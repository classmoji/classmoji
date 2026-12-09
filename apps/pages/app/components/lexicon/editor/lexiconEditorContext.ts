import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';

import { listLexiconTerms } from '../lexiconApi.ts';
import type { EditorLexicon, LexiconCard, LexiconCards } from '../types.ts';

/**
 * The page editor's lexicon: the class's terms (the loader's, refreshed when
 * the Define panel opens, plus those written in this visit), whether this
 * editor may define them, and the Define panel's open request.
 *
 * Handed down by context: the formatting toolbar is passed to BlockNote by
 * reference (`PageFormattingToolbar`), so its Define button reads it here.
 */

/** What opened the Define panel. */
export type DefineRequest =
  | { kind: 'define' }
  | { kind: 'edit'; termId: string; from: number; to: number };

export interface LexiconEditorValue {
  /** The page being edited: the API reads the classroom from it. */
  pageId: string;
  /** Prefix for the API calls ('' on the pages host). */
  apiBase: string;
  canDefine: boolean;
  terms: LexiconCards;
  /** Merge cards the API sent (a write, a refresh). */
  upsert: (cards: LexiconCard | readonly LexiconCard[]) => void;
  /** Load the class's terms matching `q` again, merged in (failures keep what is there). */
  refresh: (q?: string) => Promise<void>;
  request: DefineRequest | null;
  open: (request: DefineRequest) => void;
  close: () => void;
}

export const LexiconEditorContext = createContext<LexiconEditorValue | null>(null);

export function useLexiconEditor(): LexiconEditorValue | null {
  return useContext(LexiconEditorContext);
}

function cardsOf(list: readonly LexiconCard[] | undefined): LexiconCards {
  const out: LexiconCards = {};
  for (const card of list ?? []) out[card.id] = card;
  return out;
}

/** The editor's lexicon state, from the loader's `lexicon` (null: no lexicon here). */
export function useLexiconEditorState(
  lexicon: EditorLexicon | null | undefined,
  pageId: string,
  apiBase = ''
): LexiconEditorValue {
  const loaded = lexicon?.terms;
  const [terms, setTerms] = useState<LexiconCards>(() => cardsOf(loaded));
  // A revalidated loader is the server's word; what this visit wrote stays on
  // top until it is in the loader too.
  const [seenLoaded, setSeenLoaded] = useState(loaded);
  if (seenLoaded !== loaded) {
    setSeenLoaded(loaded);
    setTerms(prev => ({ ...prev, ...cardsOf(loaded) }));
  }
  const [request, setRequest] = useState<DefineRequest | null>(null);
  const canDefine = lexicon?.canDefine === true;

  const upsert = useCallback((cards: LexiconCard | readonly LexiconCard[]) => {
    const list = Array.isArray(cards) ? cards : [cards as LexiconCard];
    if (list.length === 0) return;
    setTerms(prev => {
      const next = { ...prev };
      for (const card of list) next[card.id] = card;
      return next;
    });
  }, []);

  const inFlight = useRef(new Map<string, Promise<void>>());
  const refresh = useCallback(
    (q = '') => {
      if (!canDefine || !pageId) return Promise.resolve();
      const key = q.trim().toLowerCase();
      let pending = inFlight.current.get(key);
      if (!pending) {
        pending = listLexiconTerms(apiBase, pageId, q.trim())
          .then(list => {
            if (list.length > 0) {
              setTerms(prev => {
                const next = { ...prev };
                for (const card of list) next[card.id] = card;
                return next;
              });
            }
          })
          .catch(() => {
            // Keep the terms already here; the panel still works with them.
          })
          .finally(() => {
            inFlight.current.delete(key);
          });
        inFlight.current.set(key, pending);
      }
      return pending;
    },
    [apiBase, canDefine, pageId]
  );

  const open = useCallback(
    (next: DefineRequest) => {
      if (canDefine) setRequest(next);
    },
    [canDefine]
  );
  const close = useCallback(() => setRequest(null), []);

  return useMemo(
    () => ({ pageId, apiBase, canDefine, terms, upsert, refresh, request, open, close }),
    [pageId, apiBase, canDefine, terms, upsert, refresh, request, open, close]
  );
}

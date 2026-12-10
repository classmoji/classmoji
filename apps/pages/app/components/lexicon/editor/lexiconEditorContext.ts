import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';

import { listLexiconTerms } from '../lexiconApi.ts';
import type { EditorLexicon, LexiconCard, LexiconCards, LexiconModuleOption } from '../types.ts';

/**
 * The page editor's lexicon: the class's terms (the loader's, refreshed when
 * the Define panel opens, plus those written in this visit), the class's
 * modules (for a term's module), whether this editor may define terms, and
 * the Define panel's open request.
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
  /** The classroom's modules in their order (empty unless `canDefine`). */
  modules: readonly LexiconModuleOption[];
  /** Merge cards the API sent (a write, a refresh). */
  upsert: (cards: LexiconCard | readonly LexiconCard[]) => void;
  /** Load the class's terms again, merged in (a failure keeps what is there). */
  refresh: () => Promise<void>;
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
  const loadedModules = lexicon?.modules;
  const modules = useMemo(
    () => (canDefine && Array.isArray(loadedModules) ? loadedModules : []),
    [canDefine, loadedModules]
  );

  const upsert = useCallback((cards: LexiconCard | readonly LexiconCard[]) => {
    const list = Array.isArray(cards) ? cards : [cards as LexiconCard];
    if (list.length === 0) return;
    setTerms(prev => {
      const next = { ...prev };
      for (const card of list) next[card.id] = card;
      return next;
    });
  }, []);

  const inFlight = useRef<Promise<void> | null>(null);
  const refresh = useCallback(() => {
    if (!canDefine || !pageId) return Promise.resolve();
    inFlight.current ??= listLexiconTerms(apiBase, pageId)
      .then(upsert)
      .catch(() => {
        // Keep the terms already here; the panel still works with them.
      })
      .finally(() => {
        inFlight.current = null;
      });
    return inFlight.current;
  }, [apiBase, canDefine, pageId, upsert]);

  const open = useCallback(
    (next: DefineRequest) => {
      if (canDefine) setRequest(next);
    },
    [canDefine]
  );
  const close = useCallback(() => setRequest(null), []);

  return useMemo(
    () => ({ pageId, apiBase, canDefine, terms, modules, upsert, refresh, request, open, close }),
    [pageId, apiBase, canDefine, terms, modules, upsert, refresh, request, open, close]
  );
}

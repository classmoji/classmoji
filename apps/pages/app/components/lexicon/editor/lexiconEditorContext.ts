import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';

import { listLexiconTerms } from '../lexiconApi.ts';
import type { EditorLexicon, LexiconCard, LexiconCards, LexiconModuleOption } from '../types.ts';

/**
 * The page editor's lexicon: the class's terms (the loader's plus those
 * written in this visit, replaced by the class's whole list whenever it is
 * loaded again: as the Define panel opens, and when a save is refused for a
 * term mark; an answer that is not the whole list is merged in instead), the
 * class's modules (for a term's module), whether this editor may define
 * terms, and the Define panel's open request.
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
  /** Merge cards the API sent for a write. */
  upsert: (cards: LexiconCard | readonly LexiconCard[]) => void;
  /**
   * Load the class's whole list again. The whole list (`complete`) replaces
   * the terms here, so a term deleted elsewhere stops resolving (its marks
   * draw as plain text); a term written here while the list was on its way
   * stays. Resolves with the terms now in effect, or null when the list could
   * not be loaded, this editor may not load it (what is here is kept), or the
   * answer was not the whole list (its terms are merged in, none removed, and
   * no term can be taken for deleted).
   */
  refresh: () => Promise<LexiconCards | null>;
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

  // Cards written while a refresh is on its way: the list it brings may
  // predate them, so they are put back on top of it.
  const writtenDuringRefresh = useRef<Map<string, LexiconCard> | null>(null);

  const upsert = useCallback((cards: LexiconCard | readonly LexiconCard[]) => {
    const list = Array.isArray(cards) ? cards : [cards as LexiconCard];
    if (list.length === 0) return;
    const pending = writtenDuringRefresh.current;
    if (pending) for (const card of list) pending.set(card.id, card);
    setTerms(prev => {
      const next = { ...prev };
      for (const card of list) next[card.id] = card;
      return next;
    });
  }, []);

  const inFlight = useRef<Promise<LexiconCards | null> | null>(null);
  const refresh = useCallback(() => {
    if (!canDefine || !pageId) return Promise.resolve(null);
    if (!inFlight.current) {
      const written = new Map<string, LexiconCard>();
      writtenDuringRefresh.current = written;
      inFlight.current = listLexiconTerms(apiBase, pageId)
        .then(({ terms: list, complete }) => {
          if (!complete) {
            // Only some of the terms (a server that caps the list): add them,
            // drop nothing.
            setTerms(prev => ({ ...prev, ...cardsOf(list), ...Object.fromEntries(written) }));
            return null;
          }
          const next = cardsOf(list);
          for (const [id, card] of written) next[id] = card;
          setTerms(next);
          return next;
        })
        .catch(() => {
          // Keep the terms already here; the panel still works with them.
          return null;
        })
        .finally(() => {
          if (writtenDuringRefresh.current === written) writtenDuringRefresh.current = null;
          inFlight.current = null;
        });
    }
    return inFlight.current;
  }, [apiBase, canDefine, pageId]);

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

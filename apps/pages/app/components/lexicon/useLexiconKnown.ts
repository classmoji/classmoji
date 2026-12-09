import { useCallback, useMemo, useRef, useState } from 'react';

import type { ReaderNotify } from '~/components/reader/notify.ts';
import { LexiconRequestError, setTermKnown } from './lexiconApi.ts';
import type { LexiconCards } from './types.ts';

export const KNOW_FAILED = 'Couldn’t save “Know it”. Try again.';

export interface LexiconKnown {
  /** This reader may tick "Know it". */
  canKnow: boolean;
  isKnown: (termId: string) => boolean;
  toggle: (termId: string) => void;
  /** The last failure per term (cleared by the next try), for the card to show. */
  errors: Readonly<Record<string, string>>;
}

/**
 * This reader's "Know it" ticks for the page's terms: the payload's, with
 * each tick shown at once and sent to `/api/lexicon-know`. A refusal or a
 * network error puts the tick back as it was and says so (the card shows
 * the sentence, and `notify` too, since a hover card may already be closed).
 *
 * Lives in `PageReader`, not in the viewer, so a viewer rebuild never drops a
 * tick in flight. A new payload is the server's word and replaces what this
 * visit set.
 */
export function useLexiconKnown(
  pageId: string,
  cards: LexiconCards,
  canKnow: boolean,
  { apiBase = '', notify }: { apiBase?: string; notify: ReaderNotify }
): LexiconKnown {
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [seenCards, setSeenCards] = useState(cards);
  if (seenCards !== cards) {
    setSeenCards(cards);
    setOverrides({});
    setErrors({});
  }
  const seq = useRef<Record<string, number>>({});

  const isKnown = useCallback(
    (termId: string) =>
      Object.prototype.hasOwnProperty.call(overrides, termId)
        ? overrides[termId]
        : cards[termId]?.known === true,
    [overrides, cards]
  );
  const isKnownRef = useRef(isKnown);
  isKnownRef.current = isKnown;

  const toggle = useCallback(
    (termId: string) => {
      if (!canKnow || !cards[termId]) return;
      const before = isKnownRef.current(termId);
      const next = !before;
      const mine = (seq.current[termId] ?? 0) + 1;
      seq.current[termId] = mine;
      setOverrides(prev => ({ ...prev, [termId]: next }));
      setErrors(prev => {
        if (!(termId in prev)) return prev;
        const { [termId]: _gone, ...rest } = prev;
        return rest;
      });
      setTermKnown(apiBase, pageId, termId, next).then(
        held => {
          if (seq.current[termId] !== mine) return;
          setOverrides(prev => ({ ...prev, [termId]: held }));
        },
        (error: unknown) => {
          if (seq.current[termId] !== mine) return;
          setOverrides(prev => ({ ...prev, [termId]: before }));
          const message = error instanceof LexiconRequestError ? error.message : KNOW_FAILED;
          setErrors(prev => ({ ...prev, [termId]: message }));
          notifyRef.current.error(message);
        }
      );
    },
    [canKnow, cards, apiBase, pageId]
  );

  return useMemo(() => ({ canKnow, isKnown, toggle, errors }), [canKnow, isKnown, toggle, errors]);
}

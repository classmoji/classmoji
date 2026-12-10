import { useCallback, useMemo, useRef, useState } from 'react';

import type { ReaderNotify } from '~/components/reader/notify.ts';
import { LexiconRequestError, setTermKnown, type LexiconLocator } from './lexiconApi.ts';

export const KNOW_FAILED = 'Couldn’t save “Know it”. Try again.';

/** `termId → { known }` as the server sent it: the reader's cards, or the Lexicon page's terms. */
export type KnownSource = Readonly<Record<string, { known?: boolean | null }>>;

export interface LexiconKnown {
  /** This reader may tick "Know it". */
  canKnow: boolean;
  isKnown: (termId: string) => boolean;
  toggle: (termId: string) => void;
  /** The last failure per term (cleared by the next try), for the card to show. */
  errors: Readonly<Record<string, string>>;
}

/**
 * This reader's "Know it" ticks: the server's (`terms`), with each tick shown
 * at once and sent to `/api/lexicon-know` for the classroom `locator` names
 * (a page of it, in the reader; its slug, on the Lexicon page). A refusal or
 * a network error puts the tick back as it was and says so (the card shows
 * the sentence, and `notify` too, since a hover card may already be closed).
 * Only the last tick of a term counts: an earlier one's answer arriving late
 * changes nothing.
 *
 * The reader keeps it in `PageReader`, not in the viewer, so a viewer rebuild
 * never drops a tick in flight. A new `terms` object is the server's word and
 * replaces what this visit set, so a caller passes the same object until the
 * server sends another (a memo on its data).
 */
export function useLexiconKnown(
  locator: LexiconLocator,
  terms: KnownSource,
  canKnow: boolean,
  { apiBase = '', notify }: { apiBase?: string; notify: ReaderNotify }
): LexiconKnown {
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const locatorRef = useRef(locator);
  locatorRef.current = locator;
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [seenTerms, setSeenTerms] = useState(terms);
  if (seenTerms !== terms) {
    setSeenTerms(terms);
    setOverrides({});
    setErrors({});
  }
  const seq = useRef<Record<string, number>>({});

  const isKnown = useCallback(
    (termId: string) =>
      Object.prototype.hasOwnProperty.call(overrides, termId)
        ? overrides[termId]
        : terms[termId]?.known === true,
    [overrides, terms]
  );
  const isKnownRef = useRef(isKnown);
  isKnownRef.current = isKnown;

  const toggle = useCallback(
    (termId: string) => {
      if (!canKnow || !Object.prototype.hasOwnProperty.call(terms, termId)) return;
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
      setTermKnown(apiBase, locatorRef.current, termId, next).then(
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
    [canKnow, terms, apiBase]
  );

  return useMemo(() => ({ canKnow, isKnown, toggle, errors }), [canKnow, isKnown, toggle, errors]);
}

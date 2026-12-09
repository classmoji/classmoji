/**
 * The lexicon's client-side shapes: what the reader payload and the editor's
 * loader hand the pages app, as the server builds them
 * (`ClassmojiService.lexicon.cardsForPage` / `listTerms`).
 *
 * Kept here, and read defensively, so the reader and the editor do not
 * depend on the payload type changing in step with them: a payload without
 * `terms` draws every mark as plain text.
 */

/** One term as a reader's card shows it. */
export interface LexiconCard {
  id: string;
  term: string;
  aliases: string[];
  definition: string;
  example: string | null;
  /** The term's module, when this viewer may see it; else null. */
  moduleTitle: string | null;
  /** Curated "See also" terms. */
  related: { id: string; term: string }[];
  /** This reader's "Know it": true or false for a reader who may tick it, else null/absent. */
  known?: boolean | null;
}

/** `termId → card`, for the terms the shipped document marks. */
export type LexiconCards = Record<string, LexiconCard>;

/** What this reader may do with the lexicon. */
export interface ReaderLexiconAccess {
  /** May tick "Know it" (an accepted member, in the app, not under View as). */
  canKnow: boolean;
  canDefine: boolean;
}

/** The reader payload's lexicon fields (absent on a payload built without them). */
export interface ReaderLexiconFields {
  terms?: LexiconCards | null;
  lexicon?: Partial<ReaderLexiconAccess> | null;
}

/** The page editor's loader field (staff editors only). */
export interface EditorLexicon {
  terms: LexiconCard[];
  canDefine: boolean;
}

/** A card as the API or a payload sent it, or null when it is not one. */
export function asLexiconCard(value: unknown): LexiconCard | null {
  if (!value || typeof value !== 'object') return null;
  const card = value as Record<string, unknown>;
  if (typeof card.id !== 'string' || typeof card.term !== 'string') return null;
  if (typeof card.definition !== 'string') return null;
  return {
    id: card.id,
    term: card.term,
    aliases: Array.isArray(card.aliases)
      ? card.aliases.filter((alias): alias is string => typeof alias === 'string')
      : [],
    definition: card.definition,
    example: typeof card.example === 'string' && card.example !== '' ? card.example : null,
    moduleTitle: typeof card.moduleTitle === 'string' ? card.moduleTitle : null,
    related: Array.isArray(card.related)
      ? card.related.filter(
          (item): item is { id: string; term: string } =>
            Boolean(item) &&
            typeof (item as { id?: unknown }).id === 'string' &&
            typeof (item as { term?: unknown }).term === 'string'
        )
      : [],
    known: typeof card.known === 'boolean' ? card.known : null,
  };
}

/** The cards of a payload's `terms`, keyed by id; malformed entries dropped. */
export function lexiconCardsOf(terms: unknown): LexiconCards {
  if (!terms || typeof terms !== 'object' || Array.isArray(terms)) return {};
  const out: LexiconCards = {};
  for (const [id, value] of Object.entries(terms as Record<string, unknown>)) {
    const card = asLexiconCard(value);
    if (card && card.id === id) out[id] = card;
  }
  return out;
}

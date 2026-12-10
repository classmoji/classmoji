/**
 * The lexicon's client-side shapes. A card is `@classmoji/utils`'
 * `LexiconCard`, as `ClassmojiService.lexicon.cardsForPage` / `listTerms`
 * build it; the reader payload types its `terms` with it.
 */
import type { LexiconCard } from '@classmoji/utils';

export type { LexiconCard };

/** `termId → card`, for the terms the shipped document marks. */
export type LexiconCards = Record<string, LexiconCard>;

/** The page editor's loader field (staff editors only). */
export interface EditorLexicon {
  terms: LexiconCard[];
  canDefine: boolean;
  /** The classroom's modules in their order, drafts included (empty unless `canDefine`). */
  modules?: LexiconModuleOption[];
}

/** A module a term can belong to, as the term form offers it. */
export interface LexiconModuleOption {
  id: string;
  title: string;
}

/** A card as an API response sent it, or null when it is not one. */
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
    moduleId:
      typeof card.moduleTitle === 'string' && typeof card.moduleId === 'string'
        ? card.moduleId
        : null,
    related: Array.isArray(card.related)
      ? card.related.filter(
          (item): item is { id: string; term: string } =>
            Boolean(item) &&
            typeof (item as { id?: unknown }).id === 'string' &&
            typeof (item as { term?: unknown }).term === 'string'
        )
      : [],
    ...(typeof card.known === 'boolean' ? { known: card.known } : {}),
  };
}

/**
 * What the Lexicon page shows, as plain functions of the terms and the
 * reader's choices (search, module, letter, "Still learning", "Not on any
 * page yet"), so the unit suite checks them without a browser.
 */

/** The fields of a term these functions read. */
export interface ViewTerm {
  id: string;
  term: string;
  aliases: readonly string[];
  definition: string;
  module: { id: string; title: string } | null;
  pages: readonly unknown[];
}

export interface LexiconFilters {
  /** Search text: the term, its other names, its definition (any case). */
  q: string;
  /** One module's terms, or null for all. */
  moduleId: string | null;
  /** One letter group (`letterOf`), or null for all. */
  letter: string | null;
  /** Only terms this reader has not ticked "Know it" on. */
  learningOnly: boolean;
  /** Only terms no page marks (staff). */
  unusedOnly: boolean;
}

export const NO_FILTERS: LexiconFilters = {
  q: '',
  moduleId: null,
  letter: null,
  learningOnly: false,
  unusedOnly: false,
};

/** The letters of the A–Z bar; anything else groups under '#'. */
export const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

/** The group a term sorts under: its first letter (accents dropped), else '#'. */
export function letterOf(term: string): string {
  const first = term.trim().normalize('NFD').replace(/[̀-ͯ]/g, '').charAt(0).toUpperCase();
  return LETTERS.includes(first) ? first : '#';
}

/** Does `term` match the search text? */
export function matchesQuery(term: ViewTerm, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return (
    term.term.toLowerCase().includes(needle) ||
    term.definition.toLowerCase().includes(needle) ||
    term.aliases.some(alias => alias.toLowerCase().includes(needle))
  );
}

/**
 * The terms the filters keep, in the order given (the server's A to Z).
 * `known` is the reader's "Know it" state; `ignoreLetter` keeps every letter
 * (for the A–Z bar's own enabled letters).
 */
export function filterTerms<T extends ViewTerm>(
  terms: readonly T[],
  filters: LexiconFilters,
  known: (termId: string) => boolean,
  { ignoreLetter = false }: { ignoreLetter?: boolean } = {}
): T[] {
  return terms.filter(
    term =>
      matchesQuery(term, filters.q) &&
      (!filters.moduleId || term.module?.id === filters.moduleId) &&
      (!filters.learningOnly || !known(term.id)) &&
      (!filters.unusedOnly || term.pages.length === 0) &&
      (ignoreLetter || !filters.letter || letterOf(term.term) === filters.letter)
  );
}

/** Consecutive runs of terms under one letter, in the order given. */
export function groupByLetter<T extends ViewTerm>(
  terms: readonly T[]
): Array<{ letter: string; terms: T[] }> {
  const groups: Array<{ letter: string; terms: T[] }> = [];
  for (const term of terms) {
    const letter = letterOf(term.term);
    const last = groups[groups.length - 1];
    if (last && last.letter === letter) last.terms.push(term);
    else groups.push({ letter, terms: [term] });
  }
  return groups;
}

/**
 * The study deck: the terms of the chosen module (all when null) not yet
 * known, or every one of them when `again` (the reader asked to go through
 * them all again; nothing is unticked).
 */
export function studyDeck<T extends ViewTerm>(
  terms: readonly T[],
  moduleId: string | null,
  known: (termId: string) => boolean,
  again: boolean
): T[] {
  return terms.filter(
    term => (!moduleId || term.module?.id === moduleId) && (again || !known(term.id))
  );
}

/** "1 term", "3 terms". */
export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** The line under the title. */
export function summaryLine({
  terms,
  staff,
  showKnown,
  knownCount,
}: {
  terms: readonly ViewTerm[];
  staff: boolean;
  showKnown: boolean;
  knownCount: number;
}): string {
  const count = plural(terms.length, 'term');
  if (staff) {
    const pages = new Set(
      terms.flatMap(term => term.pages.map(page => (page as { id: string }).id))
    );
    return `${count} in this class, used on ${plural(pages.size, 'page')}.`;
  }
  if (showKnown) return `${count} in this class. You know ${knownCount} of them.`;
  return `${count} in this class.`;
}

/**
 * The class lexicon's shared pieces: its limits, what a term id is, and the
 * walks that find the term marks in a page.
 *
 * A term mark is a BlockNote style whose value is the term's id:
 * `{ type: 'text', text, styles: { term: '<uuid>' } }`. Pure and
 * dependency-free: every reader of marks (the services' term uses and save
 * refusal, the MCP's write refusal) goes through these functions.
 */

/** Bounds on a lexicon term's fields and on a classroom's lexicon. */
export const LEXICON_LIMITS = {
  /** Characters in a term and in each other name. */
  termMaxChars: 80,
  /** Other names ("aliases") per term. */
  maxAliases: 10,
  aliasMaxChars: 80,
  definitionMaxChars: 600,
  exampleMaxChars: 400,
  /** Curated "See also" terms per term. */
  maxRelated: 6,
  /** Terms per classroom. */
  maxTermsPerClassroom: 500,
} as const;

/**
 * The name of the page style that marks a term: `TERM_STYLE_TYPE` in
 * `@classmoji/page-schema`, which this package does not import.
 */
const TERM_STYLE = 'term';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A term id: the uuid a term row is created with. */
export const isTermId = (value: unknown): value is string =>
  typeof value === 'string' && UUID_RE.test(value);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Calls `onTerm` with the raw value of every `term` style in a block tree, in
 * document order. Stops walking when `onTerm` returns true.
 *
 * Reads every block's inline `content` (links' inner content included),
 * table content (`rows[].cells[]`, each cell an inline array or a
 * `{ type: 'tableCell', content }` object) and nested `children`.
 */
function walkTermStyles(blocks: unknown, onTerm: (value: unknown) => boolean | void): void {
  let stopped = false;

  const visitInline = (items: unknown): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (stopped) return;
      if (!isObject(item)) continue;
      const styles = item.styles;
      if (isObject(styles) && Object.hasOwn(styles, TERM_STYLE)) {
        if (onTerm(styles[TERM_STYLE]) === true) {
          stopped = true;
          return;
        }
      }
      // A link (or any inline node with content) holds styled text inside.
      if (Array.isArray(item.content)) visitInline(item.content);
    }
  };

  const visitTable = (table: Record<string, unknown>): void => {
    const rows = table.rows;
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (stopped) return;
      if (!isObject(row) || !Array.isArray(row.cells)) continue;
      for (const cell of row.cells) {
        if (stopped) return;
        if (Array.isArray(cell)) visitInline(cell);
        else if (isObject(cell)) visitInline(cell.content);
      }
    }
  };

  const visitBlock = (node: unknown): void => {
    if (stopped) return;
    if (Array.isArray(node)) {
      for (const child of node) {
        if (stopped) return;
        visitBlock(child);
      }
      return;
    }
    if (!isObject(node)) return;
    const content = node.content;
    if (Array.isArray(content)) visitInline(content);
    else if (isObject(content)) visitTable(content);
    if (node.children) visitBlock(node.children);
  };

  visitBlock(blocks);
}

/**
 * Every term id marked in a block tree, as written, deduplicated, in order of
 * first appearance. Values that are not uuids are ignored.
 */
export function termIdsInBlocks(blocks: unknown): string[] {
  const seen = new Set<string>();
  walkTermStyles(blocks, value => {
    if (isTermId(value)) seen.add(value);
  });
  return [...seen];
}

/**
 * Whether a block tree holds any `term` style, whatever its value: a reader
 * whose schema lacks the style drops the text it marks, so a gate refusing
 * term writes must catch a malformed value too.
 */
export function hasTermStyles(blocks: unknown): boolean {
  let found = false;
  walkTermStyles(blocks, () => {
    found = true;
    return true;
  });
  return found;
}

/** One `term` style value as a comparable key: its JSON text. */
const termMarkKey = (value: unknown): string => JSON.stringify(value) ?? 'undefined';

/**
 * Whether `incoming` carries a `term` style value that `held` does not: a term
 * id `held` does not mark, or any other (malformed) value `held` does not
 * carry either. Values compare exactly as written. A save that brings only
 * marks the document it replaces already holds adds none.
 */
export function addsTermMarks(incoming: unknown, held: unknown): boolean {
  if (!hasTermStyles(incoming)) return false;
  const heldKeys = new Set<string>();
  walkTermStyles(held, value => {
    heldKeys.add(termMarkKey(value));
  });
  let adds = false;
  walkTermStyles(incoming, value => {
    if (heldKeys.has(termMarkKey(value))) return false;
    adds = true;
    return true;
  });
  return adds;
}

/**
 * The blocks a list of page block ops brings in: each update's `block`, each
 * insert's or replace_all's `blocks`. Move, delete and a malformed op bring
 * none (the op checks refuse a malformed one).
 */
export function blocksOpsBringIn(ops: unknown): unknown[] {
  if (!Array.isArray(ops)) return [];
  return ops.flatMap((op: unknown) => {
    if (!op || typeof op !== 'object') return [];
    const { block, blocks } = op as { block?: unknown; blocks?: unknown };
    return [...(block === undefined ? [] : [block]), ...(Array.isArray(blocks) ? blocks : [])];
  });
}

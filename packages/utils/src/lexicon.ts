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

/**
 * A block tree with every `term` style repointed through `mapId`, copy on
 * write: `mapId` gets each raw value and answers the id to mark instead, or
 * null to drop the mark (the `term` key goes, the text and its other styles
 * stay). Walks exactly what `walkTermStyles` reads (inline content, links'
 * inner content, both table cell shapes, nested `children`). An untouched
 * subtree keeps its identity, and `changed` is false when nothing was
 * repointed or dropped.
 *
 * The class-to-class import runs it over each copied page: a mark naming a
 * term the import copied is repointed at the copy, and every other mark
 * (a term not copied, a malformed value) is dropped, since a term id resolves
 * only in its own classroom.
 */
export function remapTermMarks(
  blocks: unknown,
  mapId: (value: unknown) => string | null
): { blocks: unknown; changed: boolean } {
  let changed = false;

  const remapInlineItem = (item: unknown): unknown => {
    if (!isObject(item)) return item;
    let out: Record<string, unknown> | null = null;
    const styles = item.styles;
    if (isObject(styles) && Object.hasOwn(styles, TERM_STYLE)) {
      const raw = styles[TERM_STYLE];
      const next = mapId(raw);
      if (next === null) {
        const rest = { ...styles };
        delete rest[TERM_STYLE];
        out = { ...item, styles: rest };
        changed = true;
      } else if (next !== raw) {
        out = { ...item, styles: { ...styles, [TERM_STYLE]: next } };
        changed = true;
      }
    }
    if (Array.isArray(item.content)) {
      const content = remapInline(item.content);
      if (content !== item.content) out = { ...(out ?? item), content };
    }
    return out ?? item;
  };

  const remapInline = (items: unknown[]): unknown[] => {
    let out: unknown[] | null = null;
    items.forEach((item, index) => {
      const next = remapInlineItem(item);
      if (next !== item) {
        out ??= items.slice();
        out[index] = next;
      }
    });
    return out ?? items;
  };

  const remapTable = (table: Record<string, unknown>): Record<string, unknown> => {
    const rows = table.rows;
    if (!Array.isArray(rows)) return table;
    let outRows: unknown[] | null = null;
    rows.forEach((row, rowIndex) => {
      if (!isObject(row) || !Array.isArray(row.cells)) return;
      let cells: unknown[] | null = null;
      row.cells.forEach((cell: unknown, cellIndex: number) => {
        let next: unknown = cell;
        if (Array.isArray(cell)) next = remapInline(cell);
        else if (isObject(cell) && Array.isArray(cell.content)) {
          const content = remapInline(cell.content);
          if (content !== cell.content) next = { ...cell, content };
        }
        if (next !== cell) {
          cells ??= (row.cells as unknown[]).slice();
          cells[cellIndex] = next;
        }
      });
      if (cells) {
        outRows ??= rows.slice();
        outRows[rowIndex] = { ...row, cells };
      }
    });
    return outRows ? { ...table, rows: outRows } : table;
  };

  const remapBlock = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      let out: unknown[] | null = null;
      node.forEach((child, index) => {
        const next = remapBlock(child);
        if (next !== child) {
          out ??= node.slice();
          out[index] = next;
        }
      });
      return out ?? node;
    }
    if (!isObject(node)) return node;
    let out: Record<string, unknown> | null = null;
    const content = node.content;
    if (Array.isArray(content)) {
      const next = remapInline(content);
      if (next !== content) out = { ...node, content: next };
    } else if (isObject(content)) {
      const next = remapTable(content);
      if (next !== content) out = { ...node, content: next };
    }
    if (node.children) {
      const children = remapBlock(node.children);
      if (children !== node.children) out = { ...(out ?? node), children };
    }
    return out ?? node;
  };

  const out = remapBlock(blocks);
  return { blocks: out, changed };
}

/** One `term` style value as a comparable key: its JSON text. */
const termMarkKey = (value: unknown): string => JSON.stringify(value) ?? 'undefined';

/**
 * The `term` style values `incoming` carries that `held` does not, each once,
 * in order of first appearance: a term id `held` does not mark, or any other
 * (malformed) value `held` does not carry either. Values compare exactly as
 * written (`'A1…'` is not `'a1…'`). A save that brings only marks the document
 * it replaces already holds adds none, whatever those marks name.
 */
export function addedTermMarks(incoming: unknown, held: unknown): unknown[] {
  if (!hasTermStyles(incoming)) return [];
  const heldKeys = new Set<string>();
  walkTermStyles(held, value => {
    heldKeys.add(termMarkKey(value));
  });
  const added = new Map<string, unknown>();
  walkTermStyles(incoming, value => {
    const key = termMarkKey(value);
    if (!heldKeys.has(key) && !added.has(key)) added.set(key, value);
  });
  return [...added.values()];
}

/**
 * What a page reader's definition card shows, for one term of the page's own
 * classroom (`ClassmojiService.lexicon.cardsForPage` builds it).
 */
export interface LexiconCard {
  id: string;
  term: string;
  /** Other names, in the order the author set. */
  aliases: string[];
  definition: string;
  /** Code, or null. */
  example: string | null;
  /**
   * The term's module title: a published module, or any module for a viewer
   * who sees drafts. Null for a reader who is not a member (or on a class
   * site), and for a term with no module.
   */
  moduleTitle: string | null;
  /** The id of the module `moduleTitle` names: null exactly when it is. */
  moduleId: string | null;
  /** "See also", in the order the author set: terms of the same classroom only. */
  related: { id: string; term: string }[];
  /** Whether this reader ticked "Know it". Absent unless the reader may tick it. */
  known?: boolean;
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

/**
 * What a user may do with a classroom's lexicon, read off the page sections
 * reader rule (`ClassmojiService.pageSections.sectionViewer`, or the class
 * site's accepted-only equivalent): every surface maps it the same way.
 *
 * - `canRead`: any member role, pending invites included: reads every term.
 * - `canWrite`: the accepted teaching team (OWNER, TEACHER, ASSISTANT).
 * - `canKnow`: an accepted member of any role: ticks "Know it".
 * - `seesDrafts`: `canViewDrafts` (pending staff included): draft pages and
 *   unpublished modules.
 */
export function lexiconViewerFromSection<R extends string>(section: {
  role: R | null;
  acceptedRole: R | null;
  teachingTeam: boolean;
  canViewDrafts: boolean;
}): {
  role: R | null;
  acceptedRole: R | null;
  canRead: boolean;
  canWrite: boolean;
  canKnow: boolean;
  seesDrafts: boolean;
} {
  return {
    role: section.role,
    acceptedRole: section.acceptedRole,
    canRead: section.role !== null,
    canWrite: section.teachingTeam,
    canKnow: section.acceptedRole !== null,
    seesDrafts: section.canViewDrafts,
  };
}

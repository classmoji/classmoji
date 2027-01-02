/**
 * Every place a stored page document points at another page or at a URL,
 * rewritten through two caller-supplied functions.
 *
 * `@classmoji/page-schema/references`. Pure, DOM-free and import-free (like
 * `./sections`): it reads stored `content.json` blocks, never BlockNote's
 * editor objects, and changes no block config (no SCHEMA_VERSION bump).
 *
 * What it rewrites:
 * - `pageLink.props.pageId`
 * - `navGrid.props.entries`, a JSON STRING: `pageId` (and the legacy
 *   `page_id`) on `kind: 'page'` entries, `url` on `kind: 'external'` ones.
 *   Parsed as raw JSON, never through the app's sanitizer (which drops
 *   entries); every other entry, kind and key is kept as it was. A string that
 *   does not parse, or in which nothing changed, is left byte for byte.
 * - inline `{ type: 'link', href }`, wherever inline content lives: a block's
 *   `content` array and a table's `content.rows[].cells[].content`.
 * - a block's `props.url` (embed, video, image, file, …).
 *
 * `codeBlock`, `terminal` and `codeExercise` blocks are skipped whole: their
 * text is code, never a link. Children are walked at every depth (list items, columns,
 * locked sections). Nothing is rewritten unless a mapper returns a new string.
 *
 * Copy-on-write: an untouched block (or document) comes back as the SAME
 * object, and `changed` is false when nothing changed anywhere. Malformed
 * input is skipped, never thrown on.
 */

export interface PageReferenceMappers {
  /** The page id to store instead of `id`, or null to leave it as it is. */
  pageId(id: string): string | null;
  /** The URL to store instead of `href`, or null to leave it as it is. */
  url(href: string): string | null;
}

export interface RemapPageReferencesResult<T> {
  blocks: T;
  changed: boolean;
}

/** Blocks whose content is code: never walked. */
const CODE_BLOCK_TYPES = new Set(['codeBlock', 'terminal', 'codeExercise']);

type Obj = Record<string, unknown>;

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The replacement when `next` is a different string, else null. */
function replaced(current: string, next: string | null): string | null {
  return typeof next === 'string' && next !== current ? next : null;
}

/** Map an array element-wise; the same array back when no element changed. */
function mapArray(items: unknown[], fn: (item: unknown) => unknown): unknown[] {
  let out: unknown[] | null = null;
  for (let i = 0; i < items.length; i++) {
    const next = fn(items[i]);
    if (next !== items[i]) {
      out ??= items.slice();
      out[i] = next;
    }
  }
  return out ?? items;
}

function remapInlineItem(item: unknown, mappers: PageReferenceMappers): unknown {
  if (!isObject(item) || item.type !== 'link' || typeof item.href !== 'string') return item;
  const href = replaced(item.href, mappers.url(item.href));
  return href === null ? item : { ...item, href };
}

function remapInlineArray(content: unknown[], mappers: PageReferenceMappers): unknown[] {
  return mapArray(content, item => remapInlineItem(item, mappers));
}

function remapTableCell(cell: unknown, mappers: PageReferenceMappers): unknown {
  // Older documents store a cell as the inline array itself.
  if (Array.isArray(cell)) return remapInlineArray(cell, mappers);
  if (!isObject(cell) || !Array.isArray(cell.content)) return cell;
  const content = remapInlineArray(cell.content, mappers);
  return content === cell.content ? cell : { ...cell, content };
}

function remapTableRow(row: unknown, mappers: PageReferenceMappers): unknown {
  if (!isObject(row) || !Array.isArray(row.cells)) return row;
  const cells = mapArray(row.cells, cell => remapTableCell(cell, mappers));
  return cells === row.cells ? row : { ...row, cells };
}

function remapContent(content: unknown, mappers: PageReferenceMappers): unknown {
  if (Array.isArray(content)) return remapInlineArray(content, mappers);
  if (isObject(content) && Array.isArray(content.rows)) {
    const rows = mapArray(content.rows, row => remapTableRow(row, mappers));
    return rows === content.rows ? content : { ...content, rows };
  }
  return content;
}

/** One nav grid entry, raw: only the reference keys are touched. */
function remapNavGridEntry(entry: unknown, mappers: PageReferenceMappers): unknown {
  if (!isObject(entry)) return entry;
  let out: Obj | null = null;
  if (entry.kind === 'page') {
    for (const key of ['pageId', 'page_id'] as const) {
      const value = entry[key];
      if (typeof value !== 'string') continue;
      const next = replaced(value, mappers.pageId(value));
      if (next !== null) {
        out ??= { ...entry };
        out[key] = next;
      }
    }
  } else if (entry.kind === 'external' && typeof entry.url === 'string') {
    const next = replaced(entry.url, mappers.url(entry.url));
    if (next !== null) out = { ...entry, url: next };
  }
  return out ?? entry;
}

/** The `entries` string with its references remapped, or null when nothing changed. */
function remapNavGridEntries(entries: string, mappers: PageReferenceMappers): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(entries);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const next = mapArray(parsed, entry => remapNavGridEntry(entry, mappers));
  return next === parsed ? null : JSON.stringify(next);
}

function remapProps(type: unknown, props: Obj, mappers: PageReferenceMappers): Obj {
  let out: Obj | null = null;
  const set = (key: string, value: string) => {
    out ??= { ...props };
    out[key] = value;
  };

  if (type === 'pageLink' && typeof props.pageId === 'string') {
    const next = replaced(props.pageId, mappers.pageId(props.pageId));
    if (next !== null) set('pageId', next);
  }
  if (type === 'navGrid' && typeof props.entries === 'string') {
    const next = remapNavGridEntries(props.entries, mappers);
    if (next !== null) set('entries', next);
  }
  if (typeof props.url === 'string') {
    const next = replaced(props.url, mappers.url(props.url));
    if (next !== null) set('url', next);
  }
  return out ?? props;
}

function remapBlock(block: unknown, mappers: PageReferenceMappers): unknown {
  if (!isObject(block)) return block;
  if (typeof block.type === 'string' && CODE_BLOCK_TYPES.has(block.type)) return block;

  const props = isObject(block.props) ? remapProps(block.type, block.props, mappers) : block.props;
  const content = remapContent(block.content, mappers);
  const children = Array.isArray(block.children)
    ? remapBlockArray(block.children, mappers)
    : block.children;

  if (props === block.props && content === block.content && children === block.children) {
    return block;
  }
  const out: Obj = { ...block };
  if (props !== block.props) out.props = props;
  if (content !== block.content) out.content = content;
  if (children !== block.children) out.children = children;
  return out;
}

function remapBlockArray(blocks: unknown[], mappers: PageReferenceMappers): unknown[] {
  return mapArray(blocks, block => remapBlock(block, mappers));
}

/**
 * Remap every page and URL reference in a stored block array (see the module
 * header). Anything that is not an array comes back unchanged.
 */
export function remapPageReferences<T>(
  blocks: T,
  mappers: PageReferenceMappers
): RemapPageReferencesResult<T> {
  if (!Array.isArray(blocks)) return { blocks, changed: false };
  const next = remapBlockArray(blocks, mappers);
  return { blocks: next as T, changed: next !== blocks };
}

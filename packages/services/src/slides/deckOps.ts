/**
 * deckOps.ts — the granular deck op engine (update / insert / move / delete /
 * reorder / set_theme, and the block ops block_add / block_update /
 * block_delete), extracted VERBATIM from apps/mcp/src/tools/deck.ts so
 * the editor save path (deckSaveMerge saveDeckFromOps) and the MCP deck_apply
 * tool share one implementation.
 *
 * Pure: no service imports, no network, no database. Every incoming html/notes
 * fragment rounds through normalizeSlideHtml (deckHtml), so op-built documents
 * carry the SAME canonical form as editor whole-document saves.
 *
 * The zod schemas here are the single source of truth for the op vocabulary —
 * deck_apply's inputSchema and the slides editor action both validate against
 * them.
 *
 * NOTE for the MCP suite: deck.ts imports this module via the
 * `@classmoji/services/slides/ops` subpath (NOT `…/slides`), so the deck tool
 * tests' module mock of `@classmoji/services/slides` leaves the real engine in
 * place — op behavior in those tests is genuine, exactly as it was when the
 * engine lived inline in deck.ts.
 */

import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { z } from 'zod';
import {
  capArray,
  capElements,
  capKeys,
  MAX_OPS_PAYLOAD_ELEMENTS,
} from '@classmoji/utils/input-caps';
import {
  BLOCK_ID_ATTR,
  HTML_BLOCK_FRAME_STYLE,
  blockMarkup,
  escapeBlockAttr,
  htmlBlockMarkup,
  htmlBlockSrcProblem,
  isHtmlBlockRev,
  MAX_HTML_BLOCK_FILE_BYTES,
  MAX_SLIDE_HTML_LENGTH,
  mintBlockId,
  utf8ByteLength,
  type BlockBox,
} from './deckBlocks.ts';
import {
  BUILTIN_THEMES,
  SlideBlockError,
  assertCodeExercisesParse,
  codeExerciseEmbed,
  mayHoldSlideBlocks,
  mintSlideId,
  normalizeSlideHtml,
  normalizeSvgBlockSource,
  readSlideBlocks,
  removeSlideBlock,
  updateSlideBlock,
  type SlideBlockEdit,
} from './deckHtml.ts';
import {
  canonicalizeDeckFrames,
  canonicalizeFrameMarkup,
  type CanonicalizeFramesOptions,
} from './deckFrames.ts';
import { stripRuntimeSectionAttrs } from './deckRuntimeAttrs.ts';
import type { DeckJson, DeckSlide } from './deckTypes.ts';

// Re-exported so op-engine callers can catch the SAME class instance the
// engine's normalizeSlideHtml throws (module-identity-safe instanceof), and
// read blocks with the engine's own reader.
export { SlideHtmlError, readSlideBlocks, type SlideBlockInfo } from './deckHtml.ts';
// The html-block file helpers deck_apply needs beside the engine.
export { isHtmlBlockFileSrc, resolveDeckRelativeRef } from './deckBlocks.ts';

/** The most characters a slide's html may hold (the op schemas' html cap). */
export const MAX_SLIDE_HTML = MAX_SLIDE_HTML_LENGTH;

// ─── Op schemas ──────────────────────────────────────────────────────────────

/**
 * Size caps on deck ops, each checked before what it caps is parsed
 * (`capArray`, `capKeys`, `capElements` from @classmoji/utils/input-caps).
 * Real slides carry a handful of section attributes; the largest real deck
 * measured has under 50 top-level slides.
 */
export const DECK_OPS_LIMITS = {
  /** Ops in one editor save. */
  MAX_OPS: 400,
  /** Slides in one insert op, and child slides in one new stack. */
  MAX_INSERT_SLIDES: 20,
  MAX_NEW_CHILDREN: 20,
  /** Ids in one reorder op: the top-level slides of a deck. */
  MAX_ORDER: 1_000,
  /** Section attributes on one slide. */
  MAX_ATTRS: 64,
  /** Array elements and object members in one editor save, all ops together. */
  MAX_PAYLOAD_ELEMENTS: MAX_OPS_PAYLOAD_ELEMENTS,
} as const;

const ATTRS_CAP_MESSAGE = `A slide has at most ${DECK_OPS_LIMITS.MAX_ATTRS} attributes`;

const attrsSchema = capKeys(
  z.record(z.string(), z.string()),
  DECK_OPS_LIMITS.MAX_ATTRS,
  ATTRS_CAP_MESSAGE
);

/**
 * What an agent writing slide html needs to know beyond plain HTML: the
 * editor's draggable blocks, and vector art inside them.
 */
const SLIDE_HTML_DESCRIPTION =
  'Slide HTML (no <section>). Draggable blocks: <div class="sl-block" data-block-type="text" ' +
  'style="left:Xpx;top:Ypx;width:Wpx"><div class="sl-block-content">…</div></div> on the ' +
  "deck's logical canvas. Inline <svg> works in slide html and inside a text block; for an " +
  'image block use <img src="data:image/svg+xml,…"> with the SVG percent-encoded';

const positionSchema = z.union([
  z.object({ after: z.string().min(1) }).strict(),
  z.object({ at: z.enum(['start', 'end']) }).strict(),
]);

const newChildSlideSchema = z
  .object({
    html: z.string().max(200_000),
    notes: z.string().max(50_000).optional(),
    hidden: z.boolean().optional(),
    attrs: attrsSchema.optional(),
  })
  .strict();

const newSlideSchema = z
  .object({
    html: z.string().max(200_000).optional().describe(SLIDE_HTML_DESCRIPTION),
    notes: z.string().max(50_000).optional(),
    hidden: z.boolean().optional(),
    attrs: attrsSchema.optional(),
    children: capArray(
      z.array(newChildSlideSchema).min(1).max(DECK_OPS_LIMITS.MAX_NEW_CHILDREN),
      DECK_OPS_LIMITS.MAX_NEW_CHILDREN
    )
      .optional()
      .describe(
        'Create a vertical stack: the slide becomes a container holding these child slides ' +
          '(one nesting level — children cannot have children). Omit html on the container.'
      ),
  })
  .strict()
  .refine(s => (s.children?.length ? s.html === undefined : typeof s.html === 'string'), {
    message:
      'A new slide needs either html (regular slide) or children (vertical stack container) — ' +
      'stack containers carry no html of their own',
  });

// ─── Block op schemas ────────────────────────────────────────────────────────

/** Which block to use — the guide agents read on block_add's `type`. */
const BLOCK_TYPE_DESCRIPTION =
  'html: an interactive HTML file (widget, demo, game) in a sandboxed frame. Give source ' +
  '(one self-contained document; stored as a file in the deck, blocks/<id>.html) or src ' +
  '(an .html file in the repo: multi-file games, shared libraries — upload with ' +
  'file_upload_start slide_id + folder). iframe: an https page or a file of the deck, ' +
  'loaded lazily. svg: static vector art (SMIL ok, scripts stripped). mojishell: a code ' +
  'exercise readers edit and run';

const BLOCK_SOURCE_DESCRIPTION =
  'html: the whole document (<!doctype html>…; scripts run, no same-origin access, ' +
  "≤1 MB), written to the block's file. svg: one <svg> element (sanitized, scaled to the " +
  'box). Plain text: escaping is done for you';

const BLOCK_SRC_DESCRIPTION =
  'html: an .html file relative to the deck folder (blocks/x.html, games/x/index.html, ' +
  '../../games/x/index.html). iframe: the ref file_upload_status returned, a deck path, ' +
  'or an https URL';

const BLOCK_REV_DESCRIPTION = 'html with src: the blob sha the file is at (deck_get reports it)';

/** An html block's source: at most MAX_HTML_BLOCK_FILE_BYTES of UTF-8. */
const blockSourceSchema = z
  .string()
  .refine(value => utf8ByteLength(value) <= MAX_HTML_BLOCK_FILE_BYTES, {
    message: `source is over ${MAX_HTML_BLOCK_FILE_BYTES} bytes`,
  });

const blockRevSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'rev is a blob sha (40 or 64 hex characters)');

const blockIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'Block ids use letters, digits, - and _');

const blockCoord = z.number().finite().min(-20_000).max(20_000);
const blockExtent = z.number().finite().positive().max(20_000);

const blockBoxSchema = z
  .object({ left: blockCoord, top: blockCoord, width: blockExtent, height: blockExtent })
  .strict()
  .describe("px on the deck's logical canvas (960×700 unless its config sets a size)");

const blockBoxPatchSchema = z
  .object({
    left: blockCoord.optional(),
    top: blockCoord.optional(),
    width: blockExtent.optional(),
    height: blockExtent.optional(),
  })
  .strict()
  .describe('The box fields to change, in px');

const blockSlideSchema = z.string().min(1).describe('Id of the slide holding the block');
const existingBlockIdSchema = blockIdSchema.describe('data-cm-block-id, from deck_outline');

/**
 * One deck op. Each op refuses a key it does not declare, so a misspelled
 * one (`note`, `codeTheme`) is an error rather than a silent no-op; `attrs`
 * is a record and takes any attribute name.
 */
export const deckOpSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('update'),
    id: z.string().min(1),
    html: z.string().max(200_000).optional().describe(SLIDE_HTML_DESCRIPTION),
    notes: z
      .string()
      .max(50_000)
      .nullable()
      .optional()
      .describe('Speaker notes HTML; null or empty string removes the notes'),
    hidden: z.boolean().optional(),
    attrs: capKeys(
      z.record(z.string(), z.string().nullable()),
      DECK_OPS_LIMITS.MAX_ATTRS,
      ATTRS_CAP_MESSAGE
    )
      .nullable()
      .optional()
      .describe(
        "Section attributes, MERGED into the slide's: keys you send are set, a key set to null " +
          'is removed, keys you omit are kept. attrs: null clears them all'
      ),
    replace_attrs: z
      .boolean()
      .optional()
      .describe('true = attrs replaces the whole record instead of merging'),
  }),
  z.strictObject({
    op: z.literal('insert'),
    slides: capArray(
      z.array(newSlideSchema).min(1).max(DECK_OPS_LIMITS.MAX_INSERT_SLIDES),
      DECK_OPS_LIMITS.MAX_INSERT_SLIDES
    ),
    position: positionSchema,
  }),
  z.strictObject({
    op: z.literal('move'),
    id: z.string().min(1),
    position: positionSchema,
  }),
  z.strictObject({
    op: z.literal('delete'),
    id: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('reorder'),
    order: capArray(
      z.array(z.string().min(1)).min(1).max(DECK_OPS_LIMITS.MAX_ORDER),
      DECK_OPS_LIMITS.MAX_ORDER
    ).describe('The complete new top-level slide order (a permutation of current top-level ids)'),
  }),
  z.strictObject({
    op: z.literal('set_theme'),
    theme: z.string().max(120).optional(),
    code_theme: z
      .string()
      .max(50)
      .regex(/^[\w.-]+$/)
      .optional(),
  }),
  z.strictObject({
    op: z.literal('block_add'),
    slide: blockSlideSchema,
    type: z.enum(['html', 'svg', 'iframe', 'mojishell']).describe(BLOCK_TYPE_DESCRIPTION),
    box: blockBoxSchema,
    source: blockSourceSchema.optional().describe(BLOCK_SOURCE_DESCRIPTION),
    src: z.string().max(2_000).optional().describe(BLOCK_SRC_DESCRIPTION),
    rev: blockRevSchema.optional().describe(BLOCK_REV_DESCRIPTION),
    block_id: blockIdSchema.optional().describe('Id for the new block; minted when omitted'),
  }),
  z.strictObject({
    op: z.literal('block_update'),
    slide: blockSlideSchema,
    block_id: existingBlockIdSchema,
    box: blockBoxPatchSchema.optional(),
    source: blockSourceSchema.optional().describe('New source (html and svg), as for block_add'),
    src: z.string().max(2_000).optional().describe('New src (html and iframe), as for block_add'),
    rev: blockRevSchema.optional().describe(BLOCK_REV_DESCRIPTION),
  }),
  z.strictObject({
    op: z.literal('block_delete'),
    slide: blockSlideSchema,
    block_id: existingBlockIdSchema,
    delete_file: z
      .boolean()
      .optional()
      .describe(
        "html blocks: also delete the block's blocks/ file when no other block of this deck " +
          'uses it; other decks are not checked (default false)'
      ),
  }),
]);

export type DeckOp = z.infer<typeof deckOpSchema>;

/**
 * Payload schema for the slides editor's ops-shaped save (a JSON array of
 * ops). More generous than deck_apply's 25-op cap — an editor session can
 * touch many slides between saves. The whole payload is counted first
 * (`MAX_PAYLOAD_ELEMENTS`), then the op count.
 */
export const deckOpsPayloadSchema = capElements(
  capArray(z.array(deckOpSchema).min(1).max(DECK_OPS_LIMITS.MAX_OPS), DECK_OPS_LIMITS.MAX_OPS),
  DECK_OPS_LIMITS.MAX_PAYLOAD_ELEMENTS
);

// ─── Errors / lookup helpers ─────────────────────────────────────────────────

/** Typed error for deck op failures (unknown ids, bad positions, bad values). */
export class DeckOpError extends Error {
  /** Set when the op names a slide or block the deck does not have. */
  code?: 'UNKNOWN_TARGET';

  constructor(message: string, code?: 'UNKNOWN_TARGET') {
    super(message);
    this.name = 'DeckOpError';
    if (code) this.code = code;
  }
}

/** Find a slide by id (top level or one stack level down, per Reveal). */
export function findSlide(
  slides: DeckSlide[],
  id: string
): { parent: DeckSlide[]; index: number; slide: DeckSlide } | null {
  for (let i = 0; i < slides.length; i++) {
    if (slides[i].id === id) return { parent: slides, index: i, slide: slides[i] };
    const children = slides[i].children;
    if (children) {
      for (let j = 0; j < children.length; j++) {
        if (children[j].id === id) return { parent: children, index: j, slide: children[j] };
      }
    }
  }
  return null;
}

/** All slide ids in a deck (stack children included). */
export function collectIds(slides: DeckSlide[], out = new Set<string>()): Set<string> {
  for (const slide of slides) {
    out.add(slide.id);
    if (slide.children) collectIds(slide.children, out);
  }
  return out;
}

function mustFindSlide(slides: DeckSlide[], id: string, opName: string) {
  const found = findSlide(slides, id);
  if (!found) {
    throw new DeckOpError(`Unknown slide id '${id}' in ${opName} op`, 'UNKNOWN_TARGET');
  }
  return found;
}

function insertSlidesAt(
  deck: DeckJson,
  newSlides: DeckSlide[],
  position: { after: string } | { at: 'start' | 'end' },
  opName: string
): void {
  if ('after' in position) {
    const target = mustFindSlide(deck.slides, position.after, opName);
    target.parent.splice(target.index + 1, 0, ...newSlides);
  } else if (position.at === 'start') {
    deck.slides.unshift(...newSlides);
  } else {
    deck.slides.push(...newSlides);
  }
}

/** shared:/custom: theme names: single path segment, no separators, no '..'. */
const THEME_NAME_RE = /^[\w.-]+$/;

/** Validate a set_theme theme value: builtin, 'custom:<file>.css', or 'shared:<name>'. */
function assertValidTheme(theme: string): void {
  if (theme.startsWith('shared:') || theme.startsWith('custom:')) {
    // The suffix lands in repo paths (.slidesthemes/<name>/…) and generated
    // link hrefs — refuse anything that could traverse ('/', '..').
    const name = theme.slice(theme.indexOf(':') + 1);
    if (!THEME_NAME_RE.test(name) || name.includes('..')) {
      throw new DeckOpError(
        `Invalid theme name '${theme}' — shared:/custom: names may only contain letters, ` +
          "digits, '_', '-', and '.' (no path separators, no '..')"
      );
    }
    return;
  }
  if ((BUILTIN_THEMES as readonly string[]).includes(theme)) return;
  throw new DeckOpError(
    `Unknown theme '${theme}' — use a builtin (${BUILTIN_THEMES.join(', ')}), ` +
      "'custom:<file>.css', or 'shared:<name>'"
  );
}

/**
 * An update op's attrs against the slide's current ones. By default a MERGE:
 * keys sent are set, a null value removes its key, keys not sent are kept —
 * so a pass that sets one attribute never drops the rest. `replace` (or
 * `attrs: null`, which clears everything) takes the record as the whole set.
 * Reveal's runtime paint never persists, even when an agent hands back
 * verbatim what deck_get returned (issue #361).
 */
function nextSlideAttrs(
  current: Record<string, string> | undefined,
  incoming: Record<string, string | null> | null,
  replace: boolean
): Record<string, string> {
  if (incoming === null) return {};
  const set: Record<string, string> = {};
  const removed: string[] = [];
  for (const [name, value] of Object.entries(incoming)) {
    if (value === null) removed.push(name);
    else set[name] = value;
  }
  const cleaned = stripRuntimeSectionAttrs(set);
  if (replace) return cleaned;
  const next: Record<string, string> = { ...(current ?? {}) };
  for (const name of removed) delete next[name];
  return Object.assign(next, cleaned);
}

// ─── Blocks ──────────────────────────────────────────────────────────────────

/** Characters a frame URL never carries: whitespace, controls, backslashes. */
// Control characters are exactly what this refuses in a frame src.
// eslint-disable-next-line no-control-regex
const FRAME_SRC_BAD_CHARS = /[\s\u0000-\u001f\u007f\\]/;

/**
 * An iframe block's URL, or a DeckOpError: an https URL, a root-relative
 * `/content/…` path, or a path relative to the deck folder — no other scheme,
 * no `..` segment.
 */
export function checkBlockFrameSrc(src: string): string {
  const value = src.trim();
  const refuse = (why: string): never => {
    throw new DeckOpError(
      `Invalid iframe src '${value.slice(0, 120)}' — ${why}. Use an https URL, the ref ` +
        'file_upload_status returned, or a path in the deck folder'
    );
  };
  if (!value) refuse('it is empty');
  if (FRAME_SRC_BAD_CHARS.test(value)) refuse('it contains spaces or backslashes');
  const path = value.split(/[?#]/)[0];
  // Checked as the browser will read it: `%2e%2e` is `..` once loaded.
  if (/%(?:2f|5c)/i.test(path)) refuse('encoded slashes are not allowed');
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    refuse('it is not a valid URL path');
  }
  if (decoded.split('/').includes('..')) refuse("'..' is not allowed");
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    let url: URL | null = null;
    try {
      url = new URL(value);
    } catch {
      refuse('it is not a valid URL');
    }
    if (url?.protocol !== 'https:') refuse('only https URLs can be embedded');
    return value;
  }
  if (value.startsWith('//')) refuse('protocol-relative URLs are not allowed');
  if (value.startsWith('/') && !value.startsWith('/content/')) {
    refuse('root paths must be /content/… paths');
  }
  if (value.startsWith('?') || value.startsWith('#')) refuse('it names no file');
  return value;
}

/** Where a deck's files live, for turning a path into a URL the deck can load. */
export interface DeckFrameContext {
  org: string;
  repo: string;
  /** The deck folder in the content repo (`slides/<slug>`). */
  contentPath: string;
}

/**
 * An iframe block `src` as stored: a repo path inside the deck folder (what an
 * upload reports) or a path relative to it becomes the `/content/{org}/{repo}/…`
 * URL deck embeds use, so a page's own relative references resolve next to
 * it. URLs and root paths are returned as given (`checkBlockFrameSrc` judges
 * them), and so is anything with a `..` segment.
 */
export function resolveDeckFrameSrc(src: string, ctx: DeckFrameContext): string {
  const value = src.trim();
  if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('/')) return value;
  if (value.startsWith('?') || value.startsWith('#')) return value;
  const cut = value.search(/[?#]/);
  const path = cut === -1 ? value : value.slice(0, cut);
  const tail = cut === -1 ? '' : value.slice(cut);
  const parts = path.split('/').filter(part => part.length > 0 && part !== '.');
  if (parts.length === 0 || parts.includes('..')) return value;
  const deck = ctx.contentPath.split('/').filter(Boolean);
  const inDeckRepoPath = parts.length > deck.length && deck.every((part, i) => parts[i] === part);
  const repoPath = (inDeckRepoPath ? parts : [...deck, ...parts]).join('/');
  return `/content/${ctx.org}/${ctx.repo}/${repoPath}${tail}`;
}

/**
 * An html block `src` as stored: relative to the deck folder. A repo path
 * inside the deck folder (what an upload reports) loses the folder; anything
 * else is kept as given (the engine judges it).
 */
function deckRelativeSrc(src: string, ctx: DeckFrameContext): string {
  const value = src.trim();
  const folder = `${ctx.contentPath.replace(/\/+$/, '')}/`;
  return value.startsWith(folder) && value.length > folder.length
    ? value.slice(folder.length)
    : value;
}

/** The type of block `blockId` on slide `slideId` of `deck` (ids as deck_outline reports them), or null. */
function deckBlockType(deck: DeckJson, slideId: string, blockId: string): string | null {
  const found = findSlide(deck.slides, slideId);
  if (!found?.slide.html) return null;
  let html: string;
  try {
    html = ensureSlideBlockIds(found.slide.html);
  } catch {
    return null;
  }
  return readSlideBlocks(html, { content: false }).find(b => b.id === blockId)?.type ?? null;
}

/** Section attributes with display-derived frame values undone; a null (remove the key) is kept. */
function canonicalOpAttrs<T extends string | null>(
  attrs: Record<string, T>,
  frames: CanonicalizeFramesOptions
): Record<string, T> {
  const set: Record<string, string> = {};
  for (const [name, value] of Object.entries(attrs)) if (value !== null) set[name] = value;
  const probe: DeckJson = {
    version: 1,
    theme: '',
    codeTheme: '',
    slides: [{ id: '', attrs: set }],
  };
  const out = canonicalizeDeckFrames(probe, frames).slides[0].attrs ?? {};
  if (out === set) return attrs;
  const next: Record<string, T> = {};
  for (const [name, value] of Object.entries(attrs)) {
    if (value === null) next[name] = value;
    else if (name in out) next[name] = out[name] as T;
  }
  return next;
}

/** One new slide of an insert op with its frames canonical; same object when unchanged. */
function canonicalNewSlide<
  S extends { html?: string; notes?: string; attrs?: Record<string, string> },
>(slide: S, frames: CanonicalizeFramesOptions): S {
  const html = slide.html === undefined ? undefined : canonicalizeFrameMarkup(slide.html, frames);
  const notes =
    slide.notes === undefined ? undefined : canonicalizeFrameMarkup(slide.notes, frames);
  const attrs = slide.attrs === undefined ? undefined : canonicalOpAttrs(slide.attrs, frames);
  if (html === slide.html && notes === slide.notes && attrs === slide.attrs) return slide;
  return {
    ...slide,
    ...(html !== undefined ? { html } : {}),
    ...(notes !== undefined ? { notes } : {}),
    ...(attrs !== undefined ? { attrs } : {}),
  };
}

/**
 * The write-side frame backstop for ops: the html, notes and attrs that
 * update and insert ops carry, with every frame value derived for display (a
 * files URL of this classroom, this deck's editor frame URL, `data-cm-orig-*`,
 * an html block frame's loading `src`) turned back into its stored form
 * (`canonicalizeFrameMarkup`, the same rule the deck save runs). Ops with
 * nothing to change keep their objects. Input untouched.
 */
export function canonicalizeOpFrames(ops: DeckOp[], frames: CanonicalizeFramesOptions): DeckOp[] {
  return ops.map(op => {
    if (op.op === 'update') {
      const html = op.html === undefined ? undefined : canonicalizeFrameMarkup(op.html, frames);
      const notes =
        typeof op.notes === 'string' ? canonicalizeFrameMarkup(op.notes, frames) : op.notes;
      const attrs = op.attrs ? canonicalOpAttrs(op.attrs, frames) : op.attrs;
      if (html === op.html && notes === op.notes && attrs === op.attrs) return op;
      return {
        ...op,
        ...(html !== undefined ? { html } : {}),
        ...(notes !== undefined ? { notes } : {}),
        ...(attrs !== undefined ? { attrs } : {}),
      };
    }
    if (op.op === 'insert') {
      let changed = false;
      const slides = op.slides.map(slide => {
        let next = canonicalNewSlide(slide, frames);
        if (slide.children) {
          const children = slide.children.map(child => canonicalNewSlide(child, frames));
          if (children.some((child, i) => child !== slide.children![i])) {
            next = { ...next, children };
          }
        }
        if (next !== slide) changed = true;
        return next;
      });
      return changed ? { ...op, slides } : op;
    }
    return op;
  });
}

/**
 * Ops ready to send to every place that applies them: each block_add carries a
 * block id (minted here when the caller gave none, so a dry run, the live
 * server and a replay all name the same block) and every iframe `src` is
 * resolved against the deck folder. An html block's `src` stays relative to
 * the deck folder (that is how it is stored); `deck` (the deck the ops apply
 * to) tells which block_update targets an html block. With `frames`, the
 * markup ops carry also goes through `canonicalizeOpFrames`. Input untouched.
 */
export function prepareDeckOps(
  ops: DeckOp[],
  ctx: DeckFrameContext | null,
  deck: DeckJson | null = null,
  frames: CanonicalizeFramesOptions | null = null
): DeckOp[] {
  const addedHtml = new Set<string>();
  return (frames ? canonicalizeOpFrames(ops, frames) : ops).map(op => {
    if (op.op !== 'block_add' && op.op !== 'block_update') return op;
    const next = { ...op };
    if (next.op === 'block_add' && next.block_id === undefined) next.block_id = mintBlockId();
    const isHtml =
      next.op === 'block_add'
        ? next.type === 'html'
        : addedHtml.has(`${next.slide}\u0000${next.block_id}`) ||
          (deck !== null && deckBlockType(deck, next.slide, next.block_id) === 'html');
    if (next.op === 'block_add' && isHtml) addedHtml.add(`${next.slide}\u0000${next.block_id}`);
    if (ctx && next.src !== undefined) {
      next.src = isHtml ? deckRelativeSrc(next.src, ctx) : resolveDeckFrameSrc(next.src, ctx);
    }
    return next;
  });
}

/**
 * A slide's html with a `data-cm-block-id` on every top-level block, each
 * one different — blocks made before block ids (or a pasted copy repeating
 * an earlier block's id, the first keeps it; or an id block ops cannot
 * name) get one DERIVED from the
 * block's markup and position (8 hex chars, unique on the slide), so the
 * same html always yields the same ids: a read can report them
 * (deck_outline / deck_get) and a block op that names one finds it, with the
 * id then stored by the write. The html comes back unchanged when every
 * block already has its own id.
 */
export function ensureSlideBlockIds(html: string): string {
  if (!mayHoldSlideBlocks(html)) return html;
  const $ = cheerio.load(html, null, false);
  const top = ($('.sl-block').toArray() as Element[]).filter(
    el => $(el).parents('.sl-block').length === 0
  );
  const seen = new Set<string>();
  const needsId = top.map(el => {
    const id = el.attribs[BLOCK_ID_ATTR];
    // Missing, repeated, or one a block op could not name (blockIdSchema).
    if (!id || seen.has(id) || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return true;
    seen.add(id);
    return false;
  });
  if (!needsId.includes(true)) return html;
  const taken = new Set([...html.matchAll(/data-cm-block-id="([^"]*)"/g)].map(m => m[1]));
  const derive = (seed: string) => createHash('sha1').update(seed).digest('hex').slice(0, 8);
  top.forEach((el, index) => {
    if (!needsId[index]) return;
    const seed = `${index}|${$.html(el)}`;
    let id = derive(seed);
    for (let n = 1; taken.has(id); n++) id = derive(`${seed}|${n}`);
    taken.add(id);
    el.attribs[BLOCK_ID_ATTR] = id;
  });
  return normalizeSlideHtml($.html());
}

/** The frame inside an iframe block: today's lazy-loaded embed (attributes in name order). */
function iframeEmbedMarkup(src: string): string {
  return (
    `<iframe allowfullscreen="" data-src="${escapeBlockAttr(src)}" ` +
    `style="${HTML_BLOCK_FRAME_STYLE}"></iframe>`
  );
}

/** The slide a block op targets; stack containers carry no html. */
function blockSlide(deck: DeckJson, slideId: string, opName: string): DeckSlide {
  const target = mustFindSlide(deck.slides, slideId, opName);
  if (target.slide.children?.length) {
    throw new DeckOpError(
      `Slide '${slideId}' is a vertical stack container and has no html — put blocks on its children`
    );
  }
  return target.slide;
}

/** Refuse a slide html over the cap, naming the way out. */
function assertSlideHtmlFits(html: string, slideId: string): void {
  if (html.length > MAX_SLIDE_HTML) {
    throw new DeckOpError(
      `Slide '${slideId}' would hold ${html.length} characters of html, over the ` +
        `${MAX_SLIDE_HTML} limit — move large pieces into html blocks (their code is a file, ` +
        'not slide html) or split the slide'
    );
  }
}

/** Refused in the pure engine: an html block's code is written to a file first. */
const HTML_SOURCE_REFUSAL =
  'An html block takes src (its file, relative to the deck folder): source is written to a ' +
  'file before the ops are applied';

/** An html block's `src` as stored, or a DeckOpError. */
function checkHtmlBlockSrc(src: string): string {
  const value = src.trim();
  const problem = htmlBlockSrcProblem(value);
  if (problem)
    throw new DeckOpError(`Invalid html block src '${value.slice(0, 120)}' — ${problem}`);
  return value;
}

/** An html block's `rev` (a blob sha), or a DeckOpError. */
function checkHtmlBlockRev(rev: string | undefined): string | undefined {
  if (rev !== undefined && !isHtmlBlockRev(rev)) {
    throw new DeckOpError(
      `Invalid rev '${String(rev).slice(0, 80)}' — a blob sha (40 or 64 hex characters)`
    );
  }
  return rev;
}

/** A block edit, its SlideBlockError as the engine's own error. */
function blockEdit(slideId: string, edit: () => string): string {
  try {
    return edit();
  } catch (error) {
    if (error instanceof SlideBlockError) {
      throw new DeckOpError(`${error.message.replace('this slide', `slide '${slideId}'`)}`);
    }
    throw error;
  }
}

/** Slide html an op brings, as stored; `where` names the slide in a refusal. */
function incomingHtml(html: string, deck: DeckJson, where: string): string {
  try {
    assertCodeExercisesParse(html, deck.slides);
  } catch (error) {
    if (error instanceof SlideBlockError) throw new DeckOpError(`${error.message} (${where})`);
    throw error;
  }
  return normalizeSlideHtml(html);
}

/** A new block's markup for a block_add op. */
function newBlockMarkup(
  op: Extract<DeckOp, { op: 'block_add' }>,
  id: string,
  box: BlockBox
): string {
  if (op.rev !== undefined && op.type !== 'html') {
    throw new DeckOpError(`A ${op.type} block takes no rev`);
  }
  if (op.type === 'iframe') {
    if (op.source !== undefined) {
      throw new DeckOpError('An iframe block takes src (a URL or deck path), not source');
    }
    if (op.src === undefined) throw new DeckOpError('An iframe block needs src');
    return blockMarkup('iframe', id, box, iframeEmbedMarkup(checkBlockFrameSrc(op.src)));
  }
  if (op.type === 'html') {
    if (op.source !== undefined) throw new DeckOpError(HTML_SOURCE_REFUSAL);
    if (op.src === undefined) throw new DeckOpError('An html block needs src');
    return htmlBlockMarkup({
      id,
      box,
      src: checkHtmlBlockSrc(op.src),
      rev: checkHtmlBlockRev(op.rev),
    });
  }
  if (op.src !== undefined) {
    throw new DeckOpError(`A ${op.type} block takes source, not src`);
  }
  if (op.source === undefined || op.source.trim() === '') {
    throw new DeckOpError(`A ${op.type} block needs source`);
  }
  if (op.type === 'mojishell') {
    const json = op.source;
    return blockEdit(op.slide, () => blockMarkup('mojishell', id, box, codeExerciseEmbed(json)));
  }
  return blockMarkup('svg', id, box, normalizeSvgBlockSource(op.source));
}

// ─── applyDeckOps ────────────────────────────────────────────────────────────

export interface ApplyDeckOpsOptions {
  /**
   * The starter deck's recognized customCss (slideService.STARTER_CUSTOM_CSS).
   * When provided, an explicit set_theme change drops it — mirroring the
   * editor's buildEditorDeck merge rules. Callers that never route set_theme
   * ops (the editor save path) may omit it.
   */
  starterCustomCss?: string;
}

/**
 * Apply a sequence of deck operations. Pure — returns a new deck, input
 * untouched. Ops are applied sequentially, so later ops see earlier ops'
 * effects. Ids are matched at the top level and one stack level down.
 * EVERY incoming html/notes fragment rounds through normalizeSlideHtml
 * (SlideHtmlError propagates — stray <section> tags are rejected).
 *
 * @throws {DeckOpError} unknown ids/anchors, invalid positions or values.
 * @throws {SlideHtmlError} html/notes fragments carrying <section> tags.
 */
export function applyDeckOps(
  currentDeck: DeckJson,
  ops: DeckOp[],
  opts: ApplyDeckOpsOptions = {}
): { deck: DeckJson; applied: Array<Record<string, unknown>> } {
  const deck = structuredClone(currentDeck) as DeckJson;
  const applied: Array<Record<string, unknown>> = [];

  for (const op of ops) {
    switch (op.op) {
      case 'update': {
        if (
          op.html === undefined &&
          op.notes === undefined &&
          op.hidden === undefined &&
          op.attrs === undefined
        ) {
          throw new DeckOpError(
            `update op for '${op.id}' must set at least one of html, notes, hidden, attrs`
          );
        }
        const target = mustFindSlide(deck.slides, op.id, 'update');
        if (op.html !== undefined && target.slide.children?.length) {
          throw new DeckOpError(
            `Slide '${op.id}' is a vertical stack container and has no html — target its children`
          );
        }
        if (op.html !== undefined) {
          target.slide.html = incomingHtml(op.html, currentDeck, `slide '${op.id}'`);
        }
        if (op.notes !== undefined) {
          if (op.notes == null || op.notes === '') {
            delete target.slide.notes;
          } else {
            target.slide.notes = normalizeSlideHtml(op.notes);
          }
        }
        if (op.hidden !== undefined) {
          if (op.hidden) target.slide.hidden = true;
          else delete target.slide.hidden;
        }
        if (op.replace_attrs && op.attrs === undefined) {
          throw new DeckOpError(`update op for '${op.id}' sets replace_attrs without attrs`);
        }
        if (op.attrs !== undefined) {
          const attrs = nextSlideAttrs(target.slide.attrs, op.attrs, op.replace_attrs === true);
          if (Object.keys(attrs).length === 0) {
            delete target.slide.attrs;
          } else {
            target.slide.attrs = attrs;
          }
        }
        applied.push({ op: 'update', id: op.id });
        break;
      }

      case 'insert': {
        // Runtime mirrors of the schema rules (defense in depth — the test
        // harness and any validation-bypassing client hit the handler direct).
        for (const spec of op.slides) {
          const hasChildren = Boolean(spec.children?.length);
          if (hasChildren && spec.html !== undefined) {
            throw new DeckOpError(
              'A vertical stack container cannot carry html — put content on its children'
            );
          }
          if (!hasChildren && typeof spec.html !== 'string') {
            throw new DeckOpError(
              'A new slide needs html (regular slide) or children (vertical stack container)'
            );
          }
          if (
            hasChildren &&
            (spec.children ?? []).some(c => (c as { children?: unknown[] }).children?.length)
          ) {
            throw new DeckOpError(
              'Nested stacks are not supported — child slides cannot have children'
            );
          }
        }
        // A stack container can never land inside another stack (Reveal
        // supports one nesting level) — mirror the move-op guard BEFORE any
        // building so the rejection is targeted.
        if (op.slides.some(s => s.children?.length) && 'after' in op.position) {
          const target = mustFindSlide(deck.slides, op.position.after, 'insert');
          if (target.parent !== deck.slides) {
            throw new DeckOpError(
              `Cannot insert a vertical stack after '${op.position.after}' — that position is ` +
                'inside another stack (nested stacks are not supported)'
            );
          }
        }
        const used = collectIds(deck.slides);
        const mint = (): string => {
          let id = mintSlideId();
          while (used.has(id)) id = mintSlideId(); // re-mint collisions
          used.add(id);
          return id;
        };
        const buildLeaf = (spec: {
          html: string;
          notes?: string;
          hidden?: boolean;
          attrs?: Record<string, string>;
        }): DeckSlide => {
          const leaf: DeckSlide = {
            id: mint(),
            html: incomingHtml(spec.html, currentDeck, 'a new slide'),
          };
          if (spec.notes != null && spec.notes !== '') {
            leaf.notes = normalizeSlideHtml(spec.notes);
          }
          if (spec.hidden) leaf.hidden = true;
          const attrs = stripRuntimeSectionAttrs(spec.attrs ?? {});
          if (Object.keys(attrs).length > 0) leaf.attrs = attrs;
          return leaf;
        };
        const childIdsByContainer: Record<string, string[]> = {};
        const inserted: DeckSlide[] = op.slides.map(spec => {
          if (spec.children?.length) {
            const container: DeckSlide = { id: mint() };
            container.children = spec.children.map(buildLeaf);
            if (spec.notes != null && spec.notes !== '') {
              container.notes = normalizeSlideHtml(spec.notes);
            }
            if (spec.hidden) container.hidden = true;
            const containerAttrs = stripRuntimeSectionAttrs(spec.attrs ?? {});
            if (Object.keys(containerAttrs).length > 0) {
              container.attrs = containerAttrs;
            }
            childIdsByContainer[container.id] = container.children.map(c => c.id);
            return container;
          }
          // The schema refine guarantees html is present on non-containers.
          return buildLeaf(
            spec as {
              html: string;
              notes?: string;
              hidden?: boolean;
              attrs?: Record<string, string>;
            }
          );
        });
        insertSlidesAt(deck, inserted, op.position, 'insert');
        const entry: Record<string, unknown> = {
          op: 'insert',
          count: inserted.length,
          ids: inserted.map(s => s.id),
        };
        if (Object.keys(childIdsByContainer).length > 0) entry.children = childIdsByContainer;
        applied.push(entry);
        break;
      }

      case 'move': {
        if ('after' in op.position && op.position.after === op.id) {
          throw new DeckOpError(`Cannot move slide '${op.id}' relative to itself`);
        }
        const source = mustFindSlide(deck.slides, op.id, 'move');
        // Reveal supports one level of nesting: a stack container can never
        // land inside another container. Checked BEFORE the splice so the
        // rejection is targeted (not a generic unknown-id error).
        if (source.slide.children?.length && 'after' in op.position) {
          const target = mustFindSlide(deck.slides, op.position.after, 'move');
          if (target.parent !== deck.slides) {
            throw new DeckOpError(
              `Cannot move slide '${op.id}' after '${op.position.after}' — '${op.id}' is a ` +
                'vertical stack container and that position is inside another stack ' +
                '(nested stacks are not supported)'
            );
          }
        }
        const [moved] = source.parent.splice(source.index, 1);
        insertSlidesAt(deck, [moved], op.position, 'move');
        applied.push({ op: 'move', id: op.id });
        break;
      }

      case 'delete': {
        const target = mustFindSlide(deck.slides, op.id, 'delete');
        if (target.parent === deck.slides && deck.slides.length === 1) {
          throw new DeckOpError('A deck must keep at least one slide — cannot delete the last one');
        }
        target.parent.splice(target.index, 1);
        applied.push({ op: 'delete', id: op.id });
        break;
      }

      case 'reorder': {
        const currentIds = deck.slides.map(s => s.id);
        const sameLength = op.order.length === currentIds.length;
        const currentSet = new Set(currentIds);
        const isPermutation =
          sameLength &&
          new Set(op.order).size === op.order.length &&
          op.order.every(id => currentSet.has(id));
        if (!isPermutation) {
          throw new DeckOpError(
            'reorder order must be a permutation of the current top-level slide ids ' +
              `(current: ${currentIds.join(', ')})`
          );
        }
        const byId = new Map(deck.slides.map(s => [s.id, s]));
        deck.slides = op.order.flatMap(id => {
          const found = byId.get(id);
          return found ? [found] : []; // unreachable — permutation verified above
        });
        applied.push({ op: 'reorder', count: op.order.length });
        break;
      }

      case 'set_theme': {
        if (op.theme === undefined && op.code_theme === undefined) {
          throw new DeckOpError('set_theme op must set theme and/or code_theme');
        }
        if (op.theme !== undefined && op.theme !== deck.theme) {
          assertValidTheme(op.theme);
          deck.theme = op.theme;
          // Mirror the editor's merge rules: an explicit theme change clears
          // the paired dark theme and drops starter-recognized customCss.
          delete deck.themeDark;
          if (opts.starterCustomCss !== undefined && deck.customCss === opts.starterCustomCss) {
            delete deck.customCss;
          }
        }
        if (op.code_theme !== undefined && op.code_theme !== deck.codeTheme) {
          deck.codeTheme = op.code_theme;
          delete deck.codeThemeDark;
        }
        applied.push({
          op: 'set_theme',
          ...(op.theme !== undefined ? { theme: op.theme } : {}),
          ...(op.code_theme !== undefined ? { code_theme: op.code_theme } : {}),
        });
        break;
      }

      case 'block_add': {
        const slide = blockSlide(deck, op.slide, 'block_add');
        const html = ensureSlideBlockIds(slide.html ?? '');
        // Every block id on the slide, nested blocks included.
        const taken = new Set(
          [...html.matchAll(/data-cm-block-id="([^"]*)"/g)].map(match => match[1])
        );
        let blockId = op.block_id;
        if (blockId !== undefined && taken.has(blockId)) {
          throw new DeckOpError(`Slide '${op.slide}' already has a block '${blockId}'`);
        }
        if (blockId === undefined) {
          blockId = mintBlockId();
          while (taken.has(blockId)) blockId = mintBlockId();
        }
        const next = normalizeSlideHtml(html + newBlockMarkup(op, blockId, op.box));
        assertSlideHtmlFits(next, op.slide);
        slide.html = next;
        applied.push({ op: 'block_add', slide: op.slide, block_id: blockId, type: op.type });
        break;
      }

      case 'block_update': {
        const slide = blockSlide(deck, op.slide, 'block_update');
        const hasBox = op.box !== undefined && Object.keys(op.box).length > 0;
        if (!hasBox && op.source === undefined && op.src === undefined && op.rev === undefined) {
          throw new DeckOpError(
            `block_update for '${op.block_id}' must set at least one of box, source, src`
          );
        }
        // Blocks from before block ids carry the id a read derived for them.
        const html = ensureSlideBlockIds(slide.html ?? '');
        const block = readSlideBlocks(html, { content: false }).find(b => b.id === op.block_id);
        if (!block) {
          throw new DeckOpError(
            `No block '${op.block_id}' on slide '${op.slide}' — deck_outline lists block ids`,
            'UNKNOWN_TARGET'
          );
        }
        const edit: SlideBlockEdit = {};
        if (hasBox) edit.box = op.box;
        if (op.source !== undefined) {
          if (block.type === 'html') throw new DeckOpError(HTML_SOURCE_REFUSAL);
          if (block.type === 'mojishell') {
            edit.exercise = op.source;
          } else if (block.type === 'svg') {
            edit.svg = op.source;
          } else {
            throw new DeckOpError(
              `Block '${op.block_id}' is ${block.type}; source applies to html and svg blocks` +
                (block.type === 'iframe' ? ' (an iframe block takes src)' : '')
            );
          }
        }
        if (op.rev !== undefined && (block.type !== 'html' || op.src === undefined)) {
          throw new DeckOpError(`rev goes with src on an html block ('${op.block_id}')`);
        }
        if (op.src !== undefined) {
          if (block.type === 'html') {
            edit.src = checkHtmlBlockSrc(op.src);
            edit.rev = checkHtmlBlockRev(op.rev);
          } else if (block.type === 'iframe') {
            edit.src = checkBlockFrameSrc(op.src);
          } else {
            throw new DeckOpError(
              `Block '${op.block_id}' is ${block.type}; src applies to html and iframe blocks`
            );
          }
        }
        const next = blockEdit(op.slide, () => updateSlideBlock(html, op.block_id, edit));
        assertSlideHtmlFits(next, op.slide);
        slide.html = next;
        applied.push({ op: 'block_update', slide: op.slide, block_id: op.block_id });
        break;
      }

      case 'block_delete': {
        const slide = blockSlide(deck, op.slide, 'block_delete');
        slide.html = blockEdit(op.slide, () =>
          removeSlideBlock(ensureSlideBlockIds(slide.html ?? ''), op.block_id)
        );
        applied.push({ op: 'block_delete', slide: op.slide, block_id: op.block_id });
        break;
      }
    }
  }

  return { deck, applied };
}

/**
 * slideBlocks.ts — the editor's DOM helpers for svg and html blocks, the slide
 * overview's thumbnails and its slide keys, and the slide a delete aims at.
 *
 * Pure DOM, no React: the unit suite runs it under jsdom. The block formats
 * and their rules live in `@classmoji/services/slides/runtime-attrs`
 * (deckBlocks.ts); this module only applies them in the editor.
 */
import {
  BLOCK_ID_ATTR,
  HTML_BLOCK_FRAME_ALLOW,
  HTML_BLOCK_FRAME_STYLE,
  HTML_BLOCK_REV_ATTR,
  HTML_BLOCK_SANDBOX,
  HTML_BLOCK_SELECTOR,
  HTML_BLOCK_SRC_ATTR,
  INERT_ATTR_PREFIX,
  MAX_SLIDE_HTML_LENGTH,
  htmlBlockFileFrameMarkup,
  htmlBlockSrcdoc,
  htmlBlockSrcProblem,
  isAllowedSvgAttr,
  isHtmlBlockFileSrc,
  mintBlockId,
  sanitizeSvgTree,
} from '@classmoji/services/slides/runtime-attrs';
import { resolveDeckRelative } from '@classmoji/services/slides/frame-refs';
import { pageSessionMarker, sessionInertName } from '@classmoji/services/slides/safe-markup';
import { cleanupEditorContainer } from '../../utils/editorCleanup.ts';
import { FRAME_MISSING_ATTR, showFrames, type EditorFrames } from '../../utils/editorFrames.ts';
import { LEGACY_SRCDOC_ATTR } from '../../utils/legacyHtmlBlocks.ts';
import { restoreInertMarkup } from '../../utils/collab/bridgeDom.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** The drawing a new svg block starts with (`currentColor`, so Colour applies). */
export const DEFAULT_SVG_SOURCE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120" width="100%" height="100%" ' +
  'preserveAspectRatio="xMidYMid meet">' +
  '<rect x="10" y="10" width="180" height="100" rx="14" fill="none" stroke="currentColor" ' +
  'stroke-width="4"></rect>' +
  '<circle cx="60" cy="60" r="26" fill="currentColor" opacity="0.25"></circle>' +
  '<path d="M100 85 L130 35 L160 85 Z" fill="currentColor"></path>' +
  '</svg>';

/** The source a new html block starts with. */
export const STARTER_HTML_SOURCE = `<!DOCTYPE html>
<html>
<head>
<style>
  html, body { margin: 0; height: 100%; }
  body { display: grid; place-items: center; font-family: system-ui, sans-serif; }
</style>
</head>
<body>
  <button id="b">Clicked 0 times</button>
  <script>
    let n = 0;
    const b = document.getElementById('b');
    b.addEventListener('click', () => { b.textContent = 'Clicked ' + ++n + ' times'; });
  </script>
</body>
</html>
`;

/** `preserveAspectRatio` for each Fit choice. */
export const SVG_FIT_VALUES = {
  meet: 'xMidYMid meet',
  slice: 'xMidYMid slice',
  none: 'none',
} as const;
export type SvgFit = keyof typeof SVG_FIT_VALUES;

/** The Fit choice an `<svg>` is set to (meet when unset or unrecognised). */
export function svgFitOf(svg: Element | null): SvgFit {
  const value = (svg?.getAttribute('preserveAspectRatio') ?? '').trim();
  if (value === 'none') return 'none';
  if (/\bslice\b/.test(value)) return 'slice';
  return 'meet';
}

export type SvgSourceResult = { ok: true; svg: SVGSVGElement } | { ok: false; error: string };

/**
 * An svg block's `<svg>` from source text (a file, the source editor): exactly
 * one `<svg>`, held to the svg-block lists, sized 100% × 100%, a viewBox from
 * numeric width/height when it has none, `xMidYMid meet` unless it says
 * otherwise. The same normalization the server applies
 * (`normalizeSvgBlockSource`), with the DOM. Imported into `doc`.
 */
export function svgFromSource(text: string, doc: Document): SvgSourceResult {
  // Parsed as HTML, like the server and every browser that later reads the
  // slide: the tree checked here is the tree that gets shown.
  const template = doc.createElement('template');
  template.innerHTML = text.trim();
  const nodes = Array.from(template.content.childNodes);
  const elements = nodes.filter(node => node.nodeType === 1) as Element[];
  const strayText = nodes.some(node => node.nodeType === 3 && (node.textContent ?? '').trim());
  const root = elements[0];
  if (
    elements.length !== 1 ||
    strayText ||
    !root ||
    root.localName !== 'svg' ||
    root.namespaceURI !== SVG_NS
  ) {
    return { ok: false, error: 'Needs exactly one <svg> element' };
  }
  const svg = doc.importNode(root, true) as unknown as SVGSVGElement;
  for (const attr of Array.from(svg.attributes)) {
    if (!isAllowedSvgAttr(attr.name, attr.value)) svg.removeAttribute(attr.name);
  }
  sanitizeSvgTree(svg);
  if (!svg.hasAttribute('viewBox')) {
    const numeric = (v: string | null) => v != null && /^\s*[\d.]+(?:px)?\s*$/.test(v);
    const wAttr = svg.getAttribute('width');
    const hAttr = svg.getAttribute('height');
    const w = parseFloat(wAttr ?? '');
    const h = parseFloat(hAttr ?? '');
    if (numeric(wAttr) && numeric(hAttr) && w > 0 && h > 0) {
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    }
  }
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  if (!svg.hasAttribute('preserveAspectRatio')) {
    svg.setAttribute('preserveAspectRatio', SVG_FIT_VALUES.meet);
  }
  return { ok: true, svg };
}

/**
 * An svg block's drawing as source text, in its authored form: what display
 * renamed or held back is restored on a copy (the shown `<svg>` is untouched).
 */
export function svgBlockSource(svg: Element): string {
  const holder = svg.ownerDocument.createElement('template');
  holder.content.append(svg.cloneNode(true));
  restoreInertMarkup(holder.content);
  const authored = holder.content.firstElementChild;
  const Serializer = svg.ownerDocument.defaultView?.XMLSerializer ?? XMLSerializer;
  return authored ? new Serializer().serializeToString(authored) : '';
}

/** The `<svg>` an svg block shows, if any. */
export function svgOfBlock(block: Element): SVGSVGElement | null {
  const content = block.querySelector(':scope > .sl-block-content');
  return (content?.querySelector(':scope > svg') ?? null) as SVGSVGElement | null;
}

/** The frame an html block shows, if any. */
export function frameOfBlock(block: Element): HTMLIFrameElement | null {
  const content = block.querySelector(':scope > .sl-block-content');
  return (content?.querySelector('iframe') ?? null) as HTMLIFrameElement | null;
}

/**
 * An html block frame's srcdoc as stored: the live attribute, the code a
 * legacy block shown through the preview frame keeps, or the inert one when
 * the frame was kept from loading for display.
 */
export function storedSrcdoc(frame: Element): string {
  return (
    frame.getAttribute('srcdoc') ??
    frame.getAttribute(LEGACY_SRCDOC_ATTR) ??
    frame.getAttribute(`${INERT_ATTR_PREFIX}srcdoc`) ??
    ''
  );
}

// ─── Html block files ───────────────────────────────────────────────────────

/**
 * Where an html block's code comes from: its own `blocks/` file, the
 * `blocks/` file of another deck (a block copied from there: its code is read
 * from that file, and the first Apply here writes a file of this deck),
 * another repo file, or inline (legacy).
 */
export type HtmlBlockSource =
  | { kind: 'file'; src: string; rev: string | null }
  | { kind: 'copied'; src: string; rev: string | null }
  | { kind: 'repo'; src: string }
  | { kind: 'inline' };

/**
 * Another deck's pasted-code file, relative to this deck folder: decks are
 * siblings (`slides/<seg>`), so it is always `../<seg>/blocks/<8 hex>.html`.
 */
const COPIED_BLOCK_FILE_RE = /^\.\.\/[^/?#]+\/blocks\/[0-9a-f]{8}\.html$/;

/** What an html block's frame names (see {@link HtmlBlockSource}). */
export function htmlBlockSourceOf(block: Element): HtmlBlockSource {
  const frame = frameOfBlock(block);
  const src = frame?.getAttribute(HTML_BLOCK_SRC_ATTR) ?? null;
  if (frame && src !== null) {
    const rev = frame.getAttribute(HTML_BLOCK_REV_ATTR);
    if (isHtmlBlockFileSrc(src)) return { kind: 'file', src, rev };
    if (COPIED_BLOCK_FILE_RE.test(src)) return { kind: 'copied', src, rev };
    return { kind: 'repo', src };
  }
  return { kind: 'inline' };
}

/** Frame attributes that load a document (cleared before a block is pointed elsewhere). */
const FRAME_LOAD_NAMES = ['src', 'srcdoc', 'data-src'];
/** Frame attributes that are set in place (they keep their position). */
const FRAME_SET_NAMES = ['sandbox', 'allow', HTML_BLOCK_SRC_ATTR, HTML_BLOCK_REV_ATTR];

/**
 * Clear what an html block's frame shows, in place: what loads a document,
 * every inert or display-renamed copy of a source attribute, the lazy-load,
 * legacy and missing marks. Everything else on the frame — title, loading,
 * style, other data attributes — stays as it is.
 */
function clearFrameSource(frame: Element): void {
  const marker = pageSessionMarker();
  for (const name of [...FRAME_LOAD_NAMES, ...FRAME_SET_NAMES]) {
    if (FRAME_LOAD_NAMES.includes(name)) frame.removeAttribute(name);
    frame.removeAttribute(`${INERT_ATTR_PREFIX}${name}`);
    frame.removeAttribute(sessionInertName(marker, name));
  }
  for (const name of ['data-lazy-loaded', LEGACY_SRCDOC_ATTR, FRAME_MISSING_ATTR]) {
    frame.removeAttribute(name);
  }
}

/** The block's frame, made when it has none (appended after the content's other children). */
function ensureFrame(block: Element, content: Element): Element {
  const existing = frameOfBlock(block);
  if (existing) return existing;
  const template = block.ownerDocument.createElement('template');
  template.innerHTML = htmlBlockFileFrameMarkup({ src: '', style: HTML_BLOCK_FRAME_STYLE });
  const frame = template.content.firstElementChild as Element;
  content.append(frame);
  return frame;
}

/**
 * Point an html block at a file (`src` relative to the deck folder; `rev`, the
 * version written, for its own `blocks/` file): its frame set to the file form
 * — the box sandbox, `data-cm-src` (+ `data-cm-rev`), no inline code — keeping
 * the frame's other attributes and the block's other content, then shown the
 * editor's way. One change to the slide, through the normal editor change
 * path.
 */
export function setHtmlBlockFile(
  block: Element,
  ref: { src: string; rev?: string | null },
  frames: EditorFrames | null
): void {
  const content = block.querySelector(':scope > .sl-block-content');
  if (!content) return;
  const frame = ensureFrame(block, content);
  clearFrameSource(frame);
  frame.setAttribute('sandbox', HTML_BLOCK_SANDBOX);
  frame.setAttribute('allow', HTML_BLOCK_FRAME_ALLOW);
  frame.setAttribute(HTML_BLOCK_SRC_ATTR, ref.src);
  if (ref.rev) frame.setAttribute(HTML_BLOCK_REV_ATTR, ref.rev);
  else frame.removeAttribute(HTML_BLOCK_REV_ATTR);
  // Shown in place: the frame is an html block's only inside its block.
  showFrames(content, frames);
}

/**
 * Put an html block's code inline (`srcdoc`; only without the content
 * service, local development), keeping the frame's other attributes and the
 * block's other content.
 */
export function setHtmlBlockInline(block: Element, source: string): void {
  const content = block.querySelector(':scope > .sl-block-content');
  if (!content) return;
  const frame = ensureFrame(block, content);
  clearFrameSource(frame);
  frame.setAttribute('sandbox', HTML_BLOCK_SANDBOX);
  frame.setAttribute('allow', HTML_BLOCK_FRAME_ALLOW);
  frame.removeAttribute(HTML_BLOCK_SRC_ATTR);
  frame.removeAttribute(HTML_BLOCK_REV_ATTR);
  frame.setAttribute('srcdoc', htmlBlockSrcdoc(source));
}

/** `a/b/c.html` → `a/b` (`''` at the root). */
export function parentFolder(repoPath: string): string {
  const cut = repoPath.lastIndexOf('/');
  return cut === -1 ? '' : repoPath.slice(0, cut);
}

/**
 * Why `src` (relative to the deck folder) cannot be an html block's repo
 * file, or null once it is found: a usable path ({@link htmlBlockSrcProblem})
 * naming a file the repository has (`list`: a folder's entries, repo paths).
 */
export async function repoFileProblem(
  src: string,
  deckFolder: string,
  list: (folder: string) => Promise<{ entries: Array<{ path: string; type: string }> }>
): Promise<string | null> {
  const value = src.trim();
  if (!value) return 'Enter a path relative to the deck folder';
  const problem = htmlBlockSrcProblem(value, deckFolder);
  if (problem) return `This path cannot be used: ${problem}`;
  const resolved = resolveDeckRelative(value, deckFolder);
  if (!resolved) return `Not found: ${value}`;
  const listing = await list(parentFolder(resolved.repoPath));
  const found = listing.entries.some(
    entry => entry.type === 'file' && entry.path === resolved.repoPath
  );
  return found ? null : `Not found: ${value}`;
}

/** Html blocks at or under `root`. */
function htmlBlocksUnder(root: Element | DocumentFragment): Element[] {
  const out = Array.from(root.querySelectorAll(HTML_BLOCK_SELECTOR));
  if ((root as Element).matches?.(HTML_BLOCK_SELECTOR)) out.unshift(root as Element);
  return out;
}

/** The `blocks/` file an html block names, or null. */
export function htmlBlockFileOf(block: Element): string | null {
  const source = htmlBlockSourceOf(block);
  return source.kind === 'file' ? source.src : null;
}

/** Html blocks with their own `blocks/` file at or under `root`. */
export function htmlFileBlocksUnder(root: Element | DocumentFragment): Element[] {
  return htmlBlocksUnder(root).filter(block => htmlBlockFileOf(block) !== null);
}

/** How many html blocks under `deck` (other than `except`) name the file `src`. */
function referencesTo(
  src: string,
  deck: Element | DocumentFragment | null,
  except?: Element
): number {
  if (!deck) return 0;
  return htmlBlocksUnder(deck).filter(block => block !== except && htmlBlockFileOf(block) === src)
    .length;
}

/** Whether any html block under `deck` names the file `src`. */
export function htmlBlockFileNamedIn(
  src: string,
  deck: Element | DocumentFragment | null
): boolean {
  return referencesTo(src, deck) > 0;
}

/**
 * Whether another html block of the live deck (`deck`, the editor's
 * `.slides`) names the same file as `block`: then the block's next code is
 * written to a file of its own.
 */
export function isHtmlBlockFileShared(block: Element, src: string, deck: Element | null): boolean {
  return referencesTo(src, deck, block) > 0;
}

/**
 * The `blocks/` files named by html blocks in `removed` (elements just taken
 * out of the deck: blocks, slides, stacks) that no html block left in `deck`
 * names. Each once, in order.
 */
export function orphanedHtmlBlockFiles(removed: Iterable<Element>, deck: Element | null): string[] {
  const out: string[] = [];
  for (const el of removed) {
    for (const block of htmlBlocksUnder(el)) {
      const src = htmlBlockFileOf(block);
      if (src === null || out.includes(src)) continue;
      if (referencesTo(src, deck) === 0) out.push(src);
    }
  }
  return out;
}

// ─── Slide html size ────────────────────────────────────────────────────────

/**
 * How long the html of the slide holding `block` would be, in characters,
 * with markup `removed` (part of the block) swapped for `added`. Measured on
 * the editor's own serialization, so escaping (an html block's srcdoc) counts
 * and what the editor only drew does not.
 */
export function slideHtmlLengthWith(block: Element, removed: string, added: string): number {
  const holder = (block.closest('section') ?? block).cloneNode(true) as Element;
  cleanupEditorContainer(holder);
  return holder.innerHTML.length - removed.length + added.length;
}

/** Why a block edit cannot be written, or null when the slide stays under the cap. */
export function slideHtmlOverCap(length: number, cap = MAX_SLIDE_HTML_LENGTH): string | null {
  if (length <= cap) return null;
  const kb = (n: number) => `${Math.ceil(n / 1000)} KB`;
  return `This slide would hold ${kb(length)} of HTML; the limit is ${kb(cap)}.`;
}

// ─── Block ids ──────────────────────────────────────────────────────────────

/** A slide's top-level blocks (blocks inside blocks are part of their block). */
export function topLevelBlocks(section: Element): HTMLElement[] {
  return (Array.from(section.querySelectorAll('.sl-block')) as HTMLElement[]).filter(el => {
    const outer = el.parentElement?.closest('.sl-block');
    return !outer || !section.contains(outer);
  });
}

/**
 * Fresh copies of blocks (just pasted or dropped onto `section`) that carry
 * an id another block on the slide already has get a new `data-cm-block-id`,
 * so a block edit by id (MCP) reaches exactly one block and the original
 * keeps its own — even when the copy lands before it. Blocks without an id
 * are left to the server, which names them from their place and markup.
 * Returns the blocks given an id.
 */
export function ensureBlockIds(
  section: Element,
  fresh: ReadonlySet<Element>,
  mint: () => string = mintBlockId
): HTMLElement[] {
  const blocks = topLevelBlocks(section);
  const taken = new Set<string>();
  for (const block of blocks) {
    const id = block.getAttribute(BLOCK_ID_ATTR);
    if (id && !fresh.has(block)) taken.add(id);
  }
  const changed: HTMLElement[] = [];
  for (const block of blocks) {
    if (!fresh.has(block)) continue;
    const id = block.getAttribute(BLOCK_ID_ATTR);
    if (!id) continue;
    if (!taken.has(id)) {
      taken.add(id);
      continue;
    }
    let next = mint();
    while (taken.has(next)) next = mint();
    block.setAttribute(BLOCK_ID_ATTR, next);
    taken.add(next);
    changed.push(block);
  }
  return changed;
}

// ─── Overview thumbnails ────────────────────────────────────────────────────

/** Attributes that make a frame load a document. */
const FRAME_SOURCE_ATTRS = ['srcdoc', 'src', 'data-src', 'data'];

/**
 * A slide's markup for a thumbnail: a copy in which no frame inside an html
 * block loads (each source attribute renamed to `data-cm-inert-*`; the
 * overview's CSS shows a placeholder in its place). The live slide is never
 * touched.
 */
export function thumbnailHtml(section: Element): string {
  const clone = section.cloneNode(true) as Element;
  const frames = clone.querySelectorAll(
    `${HTML_BLOCK_SELECTOR} iframe, ${HTML_BLOCK_SELECTOR} object, ${HTML_BLOCK_SELECTOR} embed`
  );
  for (const frame of Array.from(frames)) {
    const attrs = Array.from(frame.attributes);
    if (!attrs.some(a => FRAME_SOURCE_ATTRS.includes(a.name.toLowerCase()))) continue;
    const entries = attrs.map(a =>
      FRAME_SOURCE_ATTRS.includes(a.name.toLowerCase())
        ? ([`${INERT_ATTR_PREFIX}${a.name}`, a.value] as const)
        : ([a.name, a.value] as const)
    );
    for (const a of attrs) frame.removeAttribute(a.name);
    for (const [name, value] of entries) {
      // An attribute already inert on the live slide keeps its name.
      if (!frame.hasAttribute(name)) frame.setAttribute(name, value);
    }
  }
  return clone.innerHTML;
}

// ─── Slide keys (overview) ──────────────────────────────────────────────────

/**
 * Stable keys for slide `<section>`s: the slide's `data-cm-id` when it has
 * one (live editing), otherwise a per-element id that lasts as long as the
 * element. A key never follows a position, so a slide inserted elsewhere
 * cannot move a key onto another slide.
 */
export interface SlideKeyer {
  /** Keys for `sections` in order; a repeated `data-cm-id` falls back to the element id. */
  keysFor(sections: readonly Element[]): string[];
  /** The key `el` had when last keyed (or would get now). */
  keyOf(el: Element): string;
}

export function createSlideKeyer(): SlideKeyer {
  const local = new WeakMap<Element, string>();
  let next = 0;
  const localKey = (el: Element): string => {
    let key = local.get(el);
    if (!key) {
      key = `el-${++next}`;
      local.set(el, key);
    }
    return key;
  };
  const keyOf = (el: Element): string => {
    const id = el.getAttribute('data-cm-id');
    return id ? `id-${id}` : localKey(el);
  };
  return {
    keyOf,
    keysFor(sections) {
      const seen = new Set<string>();
      return sections.map(el => {
        let key = keyOf(el);
        if (seen.has(key)) key = localKey(el);
        seen.add(key);
        return key;
      });
    },
  };
}

/** Leaf slides and stack wrappers under a Reveal `.slides` element, in order. */
export function slideSections(slidesEl: Element): Element[] {
  const out: Element[] = [];
  for (const top of Array.from(slidesEl.children)) {
    if (top.localName !== 'section') continue;
    out.push(top);
    for (const kid of Array.from(top.children)) if (kid.localName === 'section') out.push(kid);
  }
  return out;
}

// ─── The slide a delete aims at ─────────────────────────────────────────────

/** A slide as captured when a delete was asked for. */
export interface SlideTarget {
  element: Element;
  /** Its `data-cm-id` at capture time (live editing), or null. */
  id: string | null;
}

export function captureSlideTarget(element: Element | null | undefined): SlideTarget | null {
  if (!element) return null;
  return { element, id: element.getAttribute('data-cm-id') };
}

/**
 * The slide to delete for a captured target, or null when it is gone: no
 * longer in the deck (`slidesEl`), or — when it had an id — no longer the
 * element carrying that id. Never another slide.
 */
export function resolveDeleteTarget(
  target: SlideTarget | null,
  slidesEl: Element | null
): Element | null {
  if (!target || !slidesEl) return null;
  const { element, id } = target;
  if (!element.isConnected || !slidesEl.contains(element) || element === slidesEl) return null;
  if (element.localName !== 'section') return null;
  if (id !== null && element.getAttribute('data-cm-id') !== id) return null;
  return element;
}

/** How many leaf slides `slidesEl` holds (stacks count their children). */
export function countLeafSlides(slidesEl: Element): number {
  let count = 0;
  for (const top of Array.from(slidesEl.children)) {
    if (top.localName !== 'section') continue;
    const kids = Array.from(top.children).filter(k => k.localName === 'section').length;
    count += kids > 0 ? kids : 1;
  }
  return count;
}

/**
 * Take a leaf slide out of the deck DOM: a stack left empty goes with it.
 * Returns the element removed (the slide, or its emptied stack).
 */
export function removeSlideElement(slide: Element): Element {
  const parent = slide.parentElement;
  if (parent && parent.localName === 'section') {
    const siblings = Array.from(parent.children).filter(k => k.localName === 'section');
    if (siblings.length <= 1) {
      parent.remove();
      return parent;
    }
  }
  slide.remove();
  return slide;
}

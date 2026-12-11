/**
 * Links between a course's own pages and decks, repointed at their copies.
 *
 * The class-to-class import copies the source content repository whole and
 * then creates the target's Page and Slide rows. Their ids are decided BEFORE
 * the copy is pushed (the import derives them from the job and the source id),
 * so the one pushed commit can already name the target's pages and decks. This
 * module is that rewrite: pure, no I/O, given the old→new id maps.
 *
 * A reference is changed ONLY when it has an exact known shape AND its id is
 * one the import copies (and, where the shape names a classroom, that
 * classroom is the source). The one shape without an id is a classroom-level
 * screen of the source (`/student/<sourceSlug>/calendar`), which is repointed
 * at the target's slug. Everything else stays byte for byte: a link into
 * another classroom, an item past the plan limit, a screen that takes an id
 * the import does not map, a uuid in prose or in code.
 *
 * Read by `cloneContentRepo` (packages/tasks) in its one per-file pass, after
 * the repo-URL and media rewrites.
 */
import { remapPageReferences } from '@classmoji/page-schema/references';
import { isTermId, remapTermMarks, termIdsInBlocks } from '@classmoji/utils';
import { parseBlocksStrict } from './pageContentJson.ts';

export interface ImportLinkContext {
  /**
   * The source classroom's slug: the only one a slugged link is rewritten
   * from. Empty (either slug) = no slugged shape is rewritten at all.
   */
  sourceSlug: string;
  targetSlug: string;
  /**
   * The product's own hosts (`app.classmoji.io`, `localhost:7100`, …), lower
   * case, port included when the origin names one. An absolute URL is
   * rewritten only on one of these, so an outside host never receives the
   * target's ids. Empty = only relative URLs are rewritten.
   */
  ownHosts: ReadonlySet<string>;
  /** Source page id → the target page's id (lowercase uuids). */
  pages: ReadonlyMap<string, string>;
  /** Source slide id → the target slide's id (lowercase uuids). */
  slides: ReadonlyMap<string, string>;
  /**
   * Source lexicon term id → the term the copy's marks name (lowercase
   * uuids). Set, every page's term marks are rewritten: a mark naming a term
   * in it is repointed, every other mark (a term not copied, a malformed
   * value) is dropped and its text kept, since a term id resolves only in its
   * own classroom. Empty drops every mark (pages copied without the lexicon,
   * or from a source with no terms).
   * Absent: marks are pushed as they were (a job made before the lexicon was
   * copied).
   */
  terms?: ReadonlyMap<string, string>;
}

const UUID_SOURCE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUID_RE = new RegExp(`^${UUID_SOURCE}$`);
const UUID_SCAN_RE = new RegExp(UUID_SOURCE, 'g');

/** The webapp's role namespaces that carry `/<role>/<slug>/pages/<id>`. */
const ROLE_PREFIXES = new Set(['student', 'assistant', 'teacher', 'admin']);
/**
 * The webapp's classroom-level screens that name no item:
 * `/<role>/<slug>/<screen>`. A link to one of these in the source classroom
 * (a "see the calendar" link on a welcome page) means the same screen of the
 * class it now sits in. A screen that takes an id (a quiz, a module, a
 * repository, a student) is not here: the import has no map for those ids.
 */
const CLASSROOM_SCREENS = new Set([
  'assignments',
  'ask-moji',
  'calendar',
  'dashboard',
  'forms',
  'grades',
  'grading',
  'modules',
  'pages',
  'quizzes',
  'regrade-requests',
  'repos',
  'settings',
  'slides',
  'staff',
  'students',
  'teams',
  'tokens',
]);
/** The slides app's per-deck routes: `/<slideId>/<action>`. */
const DECK_ACTIONS = new Set(['present', 'speaker', 'follow', 'download']);

/**
 * HTML attributes that hold a URL to rewrite: links, sources and the decks'
 * lazy-loaded iframes (`data-src`).
 *
 * A `<section>` is a slide, and every attribute on it is read: deck.json
 * stores those attributes as the slide's `attrs` (reveal.js backgrounds such as
 * `data-background-iframe` among them) and every string value there is read,
 * so the two stored copies of a deck come out agreeing. A value changes only
 * when it is one of `remapInternalUrl`'s exact shapes.
 */
const URL_ATTRIBUTES = new Set(['href', 'src', 'data-src']);
const SLIDE_TAG = 'section';

function mapped(map: ReadonlyMap<string, string>, id: string): string | null {
  if (!UUID_RE.test(id)) return null;
  return map.get(id.toLowerCase()) ?? null;
}

/** `//host[:port]` is one of ours. A user-info part (`//a@b`) never is. */
function isOwnHost(authority: string, ownHosts: ReadonlySet<string>): boolean {
  const host = authority
    .slice(2)
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/\.(?=:\d+$)/, '');
  if (host === '' || host.includes('@')) return false;
  return ownHosts.has(host);
}

/**
 * The hosts of these origins (`https://app.classmoji.io` → `app.classmoji.io`),
 * lower case, port kept when the origin names one; unset or unparseable
 * values are skipped. For building `ImportLinkContext.ownHosts`.
 */
export function ownHostsOf(origins: readonly (string | null | undefined)[]): Set<string> {
  const hosts = new Set<string>();
  for (const origin of origins) {
    if (!origin) continue;
    try {
      const host = new URL(origin).host.toLowerCase().replace(/\.$/, '');
      if (host) hosts.add(host);
    } catch {
      // Not a URL: nothing to add.
    }
  }
  return hosts;
}

/** ASCII whitespace, control characters and `\`: see `remapInternalUrl`. */
// oxlint-disable-next-line no-control-regex
const UNSAFE_URL_CHARS_RE = /[\u0000- \u007f\\]/;

/** scheme, //authority, path, ?query, #hash — split by hand, so nothing is normalised. */
const URL_PARTS_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:)?(\/\/[^/?#]*)?([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/;

function remapPath(path: string, ctx: ImportLinkContext): string | null {
  if (!path.startsWith('/')) return null;
  const trailing = path.length > 1 && path.endsWith('/') ? '/' : '';
  const segs = path.slice(1, trailing ? -1 : undefined).split('/');
  if (segs.some(seg => seg === '')) return null;
  const build = (parts: string[]) => `/${parts.join('/')}${trailing}`;

  // Pages: /<slug>/pages/<id>, /<slug>/<id> (the pages app), /<role>/<slug>/pages/<id>.
  // Never with an empty slug: it would build `//pages/<id>`, a host.
  const slugged = ctx.sourceSlug !== '' && ctx.targetSlug !== '';
  if (slugged && segs.length === 3 && segs[0] === ctx.sourceSlug && segs[1] === 'pages') {
    const next = mapped(ctx.pages, segs[2]);
    if (next) return build([ctx.targetSlug, 'pages', next]);
  }
  if (slugged && segs.length === 2 && segs[0] === ctx.sourceSlug) {
    const next = mapped(ctx.pages, segs[1]);
    if (next) return build([ctx.targetSlug, next]);
  }
  if (
    slugged &&
    segs.length === 4 &&
    ROLE_PREFIXES.has(segs[0]) &&
    segs[1] === ctx.sourceSlug &&
    segs[2] === 'pages'
  ) {
    const next = mapped(ctx.pages, segs[3]);
    if (next) return build([segs[0], ctx.targetSlug, 'pages', next]);
  }

  // Classroom screens: /<role>/<slug> and /<role>/<slug>/<screen>, no id.
  if (
    slugged &&
    (segs.length === 2 || (segs.length === 3 && CLASSROOM_SCREENS.has(segs[2]))) &&
    ROLE_PREFIXES.has(segs[0]) &&
    segs[1] === ctx.sourceSlug
  ) {
    return build([segs[0], ctx.targetSlug, ...segs.slice(2)]);
  }

  // Decks: /<slideId>, /<slideId>/<action>.
  if (segs.length === 1) {
    const next = mapped(ctx.slides, segs[0]);
    if (next) return build([next]);
  }
  if (segs.length === 2 && DECK_ACTIONS.has(segs[1])) {
    const next = mapped(ctx.slides, segs[0]);
    if (next) return build([next, segs[1]]);
  }
  return null;
}

/**
 * `slideId=<deck id>` in a query. The separator before it may be `?`, `&` or
 * the `;` that ends an `&amp;` (an attribute value read straight from HTML), so
 * the query needs no decoding and keeps its encoding.
 */
const SLIDE_ID_PARAM_RE = new RegExp(`([?&;])slideId=(${UUID_SOURCE})(?=[&;]|$)`, 'g');

function remapQuery(query: string, ctx: ImportLinkContext): string | null {
  if (!query.includes('slideId=')) return null;
  const next = query.replace(SLIDE_ID_PARAM_RE, (match, sep: string, id: string) => {
    const copy = mapped(ctx.slides, id);
    return copy ? `${sep}slideId=${copy}` : match;
  });
  return next === query ? null : next;
}

/**
 * The URL with its page or deck id repointed at the target's copy, or null
 * when it is not one of the shapes below (or its id is not copied).
 *
 * Scheme, host, hash and the rest of the query are kept as they were. Shapes:
 * - `/<sourceSlug>/pages/<pageId>`, `/<sourceSlug>/<pageId>` (pages app) and
 *   `/(student|assistant|teacher|admin)/<sourceSlug>/pages/<pageId>`
 * - `/(student|assistant|teacher|admin)/<sourceSlug>` and
 *   `/(student|…|admin)/<sourceSlug>/<screen>` for a screen in
 *   `CLASSROOM_SCREENS` (calendar, dashboard, modules, …): no id, only the slug
 * - `/<slideId>` and `/<slideId>/(present|speaker|follow|download)`
 * - a `slideId=<slideId>` query parameter
 * Only a relative URL (no scheme, no `//host`) or one on `ctx.ownHosts` is
 * rewritten. Ids match case-insensitively; a trailing slash is kept.
 */
export function remapInternalUrl(href: string, ctx: ImportLinkContext): string | null {
  if (typeof href !== 'string' || href.length === 0 || href.length > 4096) return null;
  // A browser drops spaces, tabs, newlines and control characters from a URL
  // and reads `\` as `/`, so a value holding one may name a host this parse
  // does not see. Never rewritten.
  if (UNSAFE_URL_CHARS_RE.test(href)) return null;
  const parts = URL_PARTS_RE.exec(href);
  if (!parts) return null;
  const [, scheme = '', authority = '', path = '', query = '', hash = ''] = parts;
  if (scheme && !/^https?:$/i.test(scheme)) return null;
  if (scheme && !authority) return null;
  // Absolute (or protocol-relative): only on our own hosts.
  if (authority && !isOwnHost(authority, ctx.ownHosts)) return null;

  const nextPath = remapPath(path, ctx);
  // The query is rewritten whatever the path is, so the path has to be one
  // that cannot name a host: on our own host, or relative and either empty or
  // rooted (`/…`), and without `&` (in HTML an entity there, `&sol;` or
  // `&colon;`, decodes into a host the parse above never saw).
  const queryIsOurs = !path.includes('&') && (authority !== '' || path === '' || path[0] === '/');
  const nextQuery = query && queryIsOurs ? remapQuery(query, ctx) : null;
  if (nextPath === null && nextQuery === null) return null;
  return `${scheme}${authority}${nextPath ?? path}${nextQuery ?? query}${hash}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// HTML (slide html, notes, a deck's index.html)
// ─────────────────────────────────────────────────────────────────────────────

/** Elements whose text is not markup: their content is skipped, not scanned. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title']);

const isSpace = (ch: string | undefined) =>
  ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f';

/**
 * Rewrite the URL attributes of real tags in an HTML string. A tag is `<` and
 * a letter, so escaped markup (`&lt;a href="/"&gt;` in a code sample) is text
 * and never read. Returns null when nothing changed.
 */
export function rewriteHtmlUrlAttributes(html: string, ctx: ImportLinkContext): string | null {
  const edits: { start: number; end: number; value: string }[] = [];
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    i = lt + 1;
    if (!/[a-zA-Z]/.test(html[i] ?? '')) continue;

    let j = i;
    while (j < n && !isSpace(html[j]) && html[j] !== '>' && html[j] !== '/') j++;
    const tagName = html.slice(i, j).toLowerCase();

    // Attributes, up to the tag's `>`.
    let closed = false;
    while (j < n) {
      while (j < n && (isSpace(html[j]) || html[j] === '/')) j++;
      if (j >= n) break;
      if (html[j] === '>') {
        closed = true;
        j++;
        break;
      }
      const nameStart = j;
      while (j < n && !isSpace(html[j]) && !'"\'>/='.includes(html[j])) j++;
      if (j === nameStart) {
        // A stray quote or `=`: step over it rather than loop.
        j++;
        continue;
      }
      const name = html.slice(nameStart, j).toLowerCase();
      let k = j;
      while (k < n && isSpace(html[k])) k++;
      if (html[k] !== '=') continue;
      k++;
      while (k < n && isSpace(html[k])) k++;
      let valueStart: number;
      let valueEnd: number;
      if (html[k] === '"' || html[k] === "'") {
        const close = html.indexOf(html[k], k + 1);
        if (close === -1) {
          j = n;
          break;
        }
        valueStart = k + 1;
        valueEnd = close;
        j = close + 1;
      } else {
        valueStart = k;
        while (k < n && !isSpace(html[k]) && html[k] !== '>') k++;
        valueEnd = k;
        j = k;
      }
      if (tagName === SLIDE_TAG || URL_ATTRIBUTES.has(name)) {
        const next = remapInternalUrl(html.slice(valueStart, valueEnd), ctx);
        if (next !== null) edits.push({ start: valueStart, end: valueEnd, value: next });
      }
    }
    i = j;

    if (closed && RAW_TEXT_ELEMENTS.has(tagName)) {
      // Case-insensitive, without lowercasing the text (that can move indices).
      const closing = new RegExp(`</${tagName}`, 'gi');
      closing.lastIndex = i;
      const end = closing.exec(html);
      i = end ? end.index : n;
    }
  }

  if (edits.length === 0) return null;
  let out = '';
  let at = 0;
  for (const edit of edits) {
    out += html.slice(at, edit.start) + edit.value;
    at = edit.end;
  }
  return out + html.slice(at);
}

// ─────────────────────────────────────────────────────────────────────────────
// Stored files
// ─────────────────────────────────────────────────────────────────────────────

export type ImportLinkFileKind = 'page-content' | 'deck-json' | 'deck-html';

/**
 * Which stored document a repo path is, or null for every other file. A page
 * or deck folder is one level under `pages/` or `slides/` (`pages/<slug>`,
 * `slides/<slug>`), so a game's `slides/<deck>/games/x/index.html` is not a
 * deck.
 */
export function importLinkFileKind(repoPath: string): ImportLinkFileKind | null {
  const path = repoPath.split('\\').join('/');
  if (/^pages\/[^/]+\/content\.json$/.test(path)) return 'page-content';
  if (/^slides\/[^/]+\/deck\.json$/.test(path)) return 'deck-json';
  if (/^slides\/[^/]+\/index\.html$/.test(path)) return 'deck-html';
  return null;
}

/** A `"term"` key in JSON text: the cheap gate before parsing a page for its marks. */
const TERM_KEY_RE = /"term"\s*:/;

/** Does the text name any id the import copies? The cheap gate before parsing. */
function mentionsMappedId(text: string, ctx: ImportLinkContext): boolean {
  if (ctx.pages.size === 0 && ctx.slides.size === 0) return false;
  for (const match of text.matchAll(UUID_SCAN_RE)) {
    const id = match[0].toLowerCase();
    if (ctx.pages.has(id) || ctx.slides.has(id)) return true;
  }
  return false;
}

/** Whether `text` may name a screen of the source classroom (`/student/<sourceSlug>…`). */
function mentionsSourceScreen(text: string, ctx: ImportLinkContext): boolean {
  if (ctx.sourceSlug === '' || ctx.targetSlug === '') return false;
  for (const role of ROLE_PREFIXES) {
    if (text.includes(`/${role}/${ctx.sourceSlug}`)) return true;
  }
  return false;
}

/** JSON written back the way the file stored it: its indent, and its trailing newline. */
function stringifyLike(original: string, value: unknown): string {
  const indent = /^\s*[[{]\r?\n([ \t]+)/.exec(original)?.[1];
  const trailing = /\r?\n$/.exec(original)?.[0] ?? '';
  return JSON.stringify(value, null, indent) + trailing;
}

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function rewritePageContent(text: string, ctx: ImportLinkContext): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  // The `{ blocks, coverImage? }` wrapper, or the older bare block array.
  const blocks = Array.isArray(parsed)
    ? parsed
    : isObject(parsed) && Array.isArray(parsed.blocks)
      ? parsed.blocks
      : null;
  if (!blocks) return null;
  const result = remapPageReferences(blocks, {
    pageId: id => mapped(ctx.pages, id),
    url: href => remapInternalUrl(href, ctx),
  });
  const terms = ctx.terms;
  const marks = terms
    ? remapTermMarks(result.blocks, raw =>
        isTermId(raw) ? (terms.get(raw.toLowerCase()) ?? null) : null
      )
    : { blocks: result.blocks, changed: false };
  if (!result.changed && !marks.changed) return null;
  const next = isObject(parsed) ? { ...parsed, blocks: marks.blocks } : marks.blocks;
  return stringifyLike(text, next);
}

function rewriteDeckSlide(slide: unknown, ctx: ImportLinkContext): unknown {
  if (!isObject(slide)) return slide;
  let out: Obj | null = null;
  const set = (key: string, value: unknown) => {
    out ??= { ...slide };
    out[key] = value;
  };

  for (const key of ['html', 'notes'] as const) {
    const value = slide[key];
    if (typeof value !== 'string') continue;
    const next = rewriteHtmlUrlAttributes(value, ctx);
    if (next !== null) set(key, next);
  }
  // Section attributes are stored raw (index.html carries them escaped).
  if (isObject(slide.attrs)) {
    let attrs: Obj | null = null;
    for (const [name, value] of Object.entries(slide.attrs)) {
      if (typeof value !== 'string') continue;
      const next = remapInternalUrl(value, ctx);
      if (next !== null) {
        attrs ??= { ...slide.attrs };
        attrs[name] = next;
      }
    }
    if (attrs) set('attrs', attrs);
  }
  if (Array.isArray(slide.children)) {
    const children = rewriteDeckSlides(slide.children, ctx);
    if (children !== slide.children) set('children', children);
  }
  return out ?? slide;
}

function rewriteDeckSlides(slides: unknown[], ctx: ImportLinkContext): unknown[] {
  let out: unknown[] | null = null;
  slides.forEach((slide, index) => {
    const next = rewriteDeckSlide(slide, ctx);
    if (next !== slide) {
      out ??= slides.slice();
      out[index] = next;
    }
  });
  return out ?? slides;
}

function rewriteDeckJson(text: string, ctx: ImportLinkContext): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(parsed) || !Array.isArray(parsed.slides)) return null;
  const slides = rewriteDeckSlides(parsed.slides, ctx);
  if (slides === parsed.slides) return null;
  return stringifyLike(text, { ...parsed, slides });
}

/**
 * The stored file with its links to the source's own pages and decks
 * repointed at their copies, or null when it is not a page or deck document
 * or nothing in it changed (write nothing then).
 *
 * - `pages/<slug>/content.json`: the blocks, through `remapPageReferences`
 *   (raw JSON: never `parsePageContent`, which normalises code blocks), and
 *   with `ctx.terms` set their term marks through `remapTermMarks`, written
 *   back with the file's own indent and trailing newline.
 * - `slides/<slug>/deck.json`: each slide's `html` and `notes` (HTML) and the
 *   string values of its `attrs`, parsed, never regexed in the escaped JSON
 *   text.
 * - `slides/<slug>/index.html`: the same attribute rewrite, so the copy that
 *   `/present`, `/follow` and `/speaker` serve agrees with deck.json.
 */
export function rewriteImportedLinks(
  repoPath: string,
  text: string,
  ctx: ImportLinkContext
): string | null {
  const kind = importLinkFileKind(repoPath);
  if (!kind) return null;
  // A page is also read for its term marks when the context carries terms.
  const marked = kind === 'page-content' && ctx.terms !== undefined && TERM_KEY_RE.test(text);
  if (!marked && !mentionsMappedId(text, ctx) && !mentionsSourceScreen(text, ctx)) return null;
  switch (kind) {
    case 'page-content':
      return rewritePageContent(text, ctx);
    case 'deck-json':
      return rewriteDeckJson(text, ctx);
    case 'deck-html':
      return rewriteHtmlUrlAttributes(text, ctx);
  }
}

/**
 * The term ids a pushed page document marks (`termIdsInBlocks` over its
 * blocks, the `{ blocks }` wrapper or a bare array, read by
 * `parseBlocksStrict`), as written. None for text that is not a page
 * document, and none for one too deeply nested to walk: never throws. What
 * the import records as the copied page's term uses.
 */
export function termIdsInPageContent(text: string): string[] {
  if (!TERM_KEY_RE.test(text)) return [];
  const blocks = parseBlocksStrict(text);
  if (!blocks) return [];
  try {
    return termIdsInBlocks(blocks);
  } catch {
    // Nested past the stack: no uses, and the page is copied as it is.
    return [];
  }
}

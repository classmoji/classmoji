/**
 * deckView.server.ts — the document behind `/:slideId/render-view`.
 *
 * The MCP's `deck_render` tool points a headless browser here so an agent that
 * edits a deck blind can SEE it: the real reveal.js deck (theme, custom CSS,
 * fonts, all fragments shown), read from the copy the agent asked for —
 * the LIVE collab document when the classroom edits live, git main otherwise,
 * or the pending preview branch — plus a small window API the driver calls to
 * step to a slide, wait for its images and measure how far its content runs
 * past the deck's logical size.
 *
 * Authorised by a view token in the `cm_view` cookie and nothing else (same
 * reasoning as `$slideId_.thumbnail-source`): one deck, one target (`at:pin`),
 * one host, 120 seconds. Speaker notes are never emitted. Assets are signed at
 * the deck's own visibility tier, or rewritten to the public CDN where the
 * delivery layer cannot serve the classroom — exactly the thumbnail's rules.
 */

import getPrisma from '@classmoji/database';
import { ClassmojiService } from '@classmoji/services';
import { slideCodeExercisesForRender } from '@classmoji/services/code-exercise-check';
import { reportError } from '@classmoji/utils/error-report';
import {
  generateDeckHtml,
  isDeckSlide,
  loadDeck,
  previewBranchName,
  type DeckJson,
} from '@classmoji/services/slides';
import {
  DEFAULT_DECK_HEIGHT,
  DEFAULT_DECK_WIDTH,
  VIEW_API_GLOBAL,
  VIEW_HEADERS,
  VIEW_META_ELEMENT_ID,
  VIEW_READY_ATTRIBUTE,
  parseViewQuery,
  viewTarget,
  viewTokenFromCookies,
  type DeckViewMeta,
} from '@classmoji/services/render-contract';
import { verifyDocViewToken } from '@classmoji/services/render-token';
import { CollabRequestError } from './collab/env.server.ts';
import { FRAME_SETTLE_JS } from './frameSettle.ts';
import { MEDIA_STILL_JS } from './mediaStill.ts';
import { generatedDocCspHeaders } from './csp.server.ts';
import { fetchLiveDeck, liveEditingEnv } from './collab/collab.server.ts';
import {
  deckDeliveryContext,
  publicDeckThemeUrls,
  resolveDeckAssets,
  resolveDeckAssetsPublic,
  resolveDeliveryThemeUrls,
} from './deckDelivery.server.ts';

const HTML_HEADERS = { ...VIEW_HEADERS, 'Content-Type': 'text/html; charset=utf-8' };

/** The ONE refusal: unknown deck, bad token and missing content look identical. */
export function viewRefusal(): Response {
  return new Response('Forbidden', { status: 403, headers: HTML_HEADERS });
}

/**
 * Sequential ids for legacy (index.html-parsed) decks, matching the MCP's
 * `legacyIdGen` so the ids an agent read from deck_outline are the ids here.
 */
function legacyIdGen(): () => string {
  let n = 0;
  return () => `s${++n}`;
}

/** Load the copy of the deck the request names, with the version rendered. */
async function loadViewDeck(
  slide: Parameters<typeof loadDeck>[0] & { id: string; content_path: string; classroom: unknown },
  at: 'main' | 'preview'
): Promise<{ deck: DeckJson; version: string } | null> {
  if (at === 'main') {
    const env = liveEditingEnv(slide.classroom);
    if (env) {
      try {
        const snapshot = await fetchLiveDeck(env, slide.id);
        return { deck: snapshot.content, version: `live:${snapshot.epoch}.${snapshot.version}` };
      } catch (error) {
        // Unreachable or a deck the live service cannot hold: git answers, as
        // it does for the MCP's own reads.
        if (!(error instanceof CollabRequestError)) throw error;
        console.warn(`[render-view] live deck unavailable for ${slide.id}: ${error.message}`);
      }
    }
  }
  try {
    const loaded = await loadDeck(slide, {
      skipCache: true,
      ...(at === 'preview' ? { ref: previewBranchName(slide.content_path) } : {}),
      parseOptions: { idGen: legacyIdGen() },
    });
    return { deck: loaded.deck, version: loaded.sha ?? 'unknown' };
  } catch (error) {
    console.warn(
      `[render-view] could not load ${at} for ${slide.id}: ${error instanceof Error ? error.message : String(error)}`
    );
    // A copy that is not there (no preview branch, no deck yet) or a deck that
    // does not parse is the content, not a fault of the service.
    const missing = error instanceof Error && error.message.startsWith('Slide content not found');
    const unparseable = (error as { code?: unknown } | null)?.code === 'DECK_PARSE_FAILED';
    if (!missing && !unparseable && (error as { status?: unknown } | null)?.status !== 404) {
      reportError(error, { surface: 'slides.render_view.load', tags: { slide_id: slide.id, at } });
    }
    return null;
  }
}

/** Every slide id with its Reveal indices and outline index ('4', '4.2'). */
export function deckViewSlides(deck: DeckJson): DeckViewMeta['slides'] {
  const out: DeckViewMeta['slides'] = [];
  deck.slides.forEach((slide, h) => {
    out.push({ id: slide.id, index: String(h + 1), h, v: 0 });
    (slide.children ?? []).forEach((child, v) => {
      out.push({ id: child.id, index: `${h + 1}.${v + 1}`, h, v });
    });
  });
  return out;
}

/** The deck with a code exercise readers cannot run drawn as they see it. */
export function withExerciseFaults(deck: DeckJson): DeckJson {
  return {
    ...deck,
    slides: deck.slides.map(slide => ({
      ...slide,
      ...(slide.html !== undefined && { html: slideCodeExercisesForRender(slide.html) }),
      ...(slide.children && {
        children: slide.children.map(child => ({
          ...child,
          html: slideCodeExercisesForRender(child.html ?? ''),
        })),
      }),
    })),
  };
}

/** `</script>` can't appear inside the JSON blob. */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/**
 * The driver API, as an inline script after the deck's own Reveal.initialize.
 *
 *   window.__cmView.show(id) → Promise<SlideMeasure | {error}>
 *     go to the slide (a stack id shows its first child), reveal every
 *     fragment, wait for its images and frames (capped), lay out, and measure.
 *
 * Measurement is in the deck's LOGICAL px: element and text-node rects
 * relative to `.slides`, divided by the rendered scale. A box that scrolls or
 * clips (overflow ≠ visible) counts by its own rect, and what it hides is
 * reported separately as `clipped` (not a code exercise's: readers scroll it).
 */
const VIEW_STYLE = `
<style>
  .reveal .controls, .reveal .progress, .reveal .slide-number { display: none !important; }
  /* reveal.js 6's play/unmute button (autoplay with sound refused): never in a picture. */
  .reveal .r-media-play-button { display: none !important; }
  html, body { margin: 0; overflow: hidden; }
  /* A still frame: every transition and animation jumps to its end state, so
     a slide caught mid-transition (a per-slide data-transition) is never
     photographed or measured half-way in. */
  .reveal *, .reveal *::before, .reveal *::after {
    transition-duration: 0s !important; transition-delay: 0s !important;
    animation-duration: 0s !important; animation-delay: 0s !important;
  }
</style>
`;

/**
 * How long one render-view visit may wait for media to reach a first frame, in
 * total across every `show()`. deck_render shows every slide inside one 60 s
 * render (RENDER_DEADLINE_MS) with 15 s per page call; each slide may also
 * wait up to 4 s for images and frames. At 4 s of media per slide, a deck
 * whose videos never load ran out of time and returned nothing. 8 s is two
 * slides' worth: enough for a slow first video, small against the deadline.
 */
export const MEDIA_BUDGET_MS = 8000;

/** The driver script's exact text (its CSP hash is taken over these bytes). */
export const VIEW_DRIVER_SCRIPT = `
(function () {
  var META = JSON.parse(document.getElementById(${JSON.stringify(VIEW_META_ELEMENT_ID)}).textContent);
${FRAME_SETTLE_JS}
${MEDIA_STILL_JS}
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function frames() { return new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); }); }
  // An element's text as a reader sees it: no stored JSON, and a code
  // exercise by its title (the first thing drawn in it).
  function words(el) {
    if (!el.querySelector || !el.querySelector('script, style')) return el.textContent || '';
    var box = document.createElement('div');
    box.appendChild(el.cloneNode(true));
    box.querySelectorAll('script, style').forEach(function (n) { n.remove(); });
    box.querySelectorAll('.mojishell-embed').forEach(function (n) {
      n.textContent = n.firstElementChild ? n.firstElementChild.textContent : '';
    });
    return box.textContent;
  }
  function describe(el, text) {
    var tag = (el.tagName || '').toLowerCase();
    var cls = (el.getAttribute && el.getAttribute('class') || '').trim().split(/\\s+/).filter(Boolean)[0];
    var t = (text != null ? text : words(el)).replace(/\\s+/g, ' ').trim();
    if (t.length > 40) t = t.slice(0, 39) + '\\u2026';
    return tag + (cls ? '.' + cls : '') + (t ? ' "' + t + '"' : '');
  }
  function settleImages(root, capMs) {
    var pending = [];
    root.querySelectorAll('img').forEach(function (img) {
      if (img.complete) return;
      pending.push(new Promise(function (r) {
        img.addEventListener('load', r, { once: true });
        img.addEventListener('error', r, { once: true });
      }));
    });
    var bg = root.getAttribute('data-background-image') || root.getAttribute('data-background');
    if (bg && !/^(#|rgb|hsl)/i.test(bg)) {
      pending.push(new Promise(function (r) { var i = new Image(); i.onload = r; i.onerror = r; i.src = bg; }));
    }
    if (document.fonts && document.fonts.ready) pending.push(document.fonts.ready.catch(function () {}));
    // html blocks and the embeds Reveal started on this slide.
    pending.push(settleFrames(root, capMs));
    return Promise.race([Promise.all(pending), sleep(capMs)]);
  }
  function measure(target, entry) {
    var slides = document.querySelector('.reveal .slides');
    var box = slides.getBoundingClientRect();
    var scale = box.width / META.width || 1;
    var ext = { top: 0, right: META.width, bottom: META.height, left: 0 };
    var who = { top: null, right: null, bottom: null, left: null };
    var clipped = [];
    function take(rect, label) {
      if (!rect || (rect.width === 0 && rect.height === 0)) return;
      var l = (rect.left - box.left) / scale, t = (rect.top - box.top) / scale;
      var r = (rect.right - box.left) / scale, b = (rect.bottom - box.top) / scale;
      if (l < ext.left) { ext.left = l; who.left = label; }
      if (t < ext.top) { ext.top = t; who.top = label; }
      if (r > ext.right) { ext.right = r; who.right = label; }
      if (b > ext.bottom) { ext.bottom = b; who.bottom = label; }
    }
    var REPLACED = /^(img|svg|video|canvas|iframe|object|embed|input|textarea|select|button|hr|picture|math)$/i;
    function transparent(color) {
      return !color || color === 'transparent' || /rgba?\\([^)]*,\\s*0(\\.0+)?\\)$/.test(color);
    }
    // Does this element's OWN box draw anything? A wrapper with no
    // background, border or shadow paints nothing, so its box running past
    // the edge (padding, a flex row, a fixed width) is not overflow anyone
    // sees; its text and children are measured on their own.
    function paints(el, cs) {
      if (REPLACED.test(el.tagName)) return true;
      if (cs.backgroundImage !== 'none' || !transparent(cs.backgroundColor)) return true;
      if (cs.boxShadow !== 'none') return true;
      return ['Top', 'Right', 'Bottom', 'Left'].some(function (side) {
        var style = cs['border' + side + 'Style'];
        return style !== 'none' && style !== 'hidden' && parseFloat(cs['border' + side + 'Width']) > 0;
      });
    }
    function walk(el) {
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.position === 'fixed') return;
      if (el.matches('aside.notes, script, style, template')) return;
      // visibility:hidden hides this box and its text, but a child may set
      // itself visible again — so skip the box, keep walking.
      var shown = cs.visibility !== 'hidden';
      var clips = cs.overflowX !== 'visible' || cs.overflowY !== 'visible';
      // A clipping box counts by its own rect whether or not it paints: it is
      // the edge of what its content can show.
      if (shown && (clips || paints(el, cs))) {
        take(el.getBoundingClientRect(), function () { return describe(el); });
      }
      if (clips) {
        var hx = Math.max(0, el.scrollWidth - el.clientWidth), hy = Math.max(0, el.scrollHeight - el.clientHeight);
        // A code exercise scrolls for its reader: more code than fits is not cut off.
        var scrolls = el.matches('.mojishell-embed');
        if (shown && !scrolls && (hx > 1 || hy > 1)) clipped.push({ element: describe(el), hidden_px: { x: Math.round(hx), y: Math.round(hy) } });
        return;
      }
      if (REPLACED.test(el.tagName)) return;
      for (var n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 1) walk(n);
        else if (shown && n.nodeType === 3 && n.textContent.trim()) {
          var range = document.createRange();
          range.selectNodeContents(n);
          var rects = range.getClientRects();
          // A glyph box is taller than its line when line-height < the font's
          // ascent + descent (Reveal's headings): trim it to the line box, or
          // every heading at the top of a slide "overflows" by a few px.
          var lh = parseFloat(cs.lineHeight) * scale;
          for (var i = 0; i < rects.length; i++) {
            var rc = rects[i], inset = lh && rc.height > lh ? (rc.height - lh) / 2 : 0;
            (function (node, rect) {
              take(rect, function () { return describe(node.parentElement, node.textContent); });
            })(n, { left: rc.left, right: rc.right, width: rc.width, height: rc.height - 2 * inset, top: rc.top + inset, bottom: rc.bottom - inset });
          }
        }
      }
    }
    for (var c = target.firstElementChild; c; c = c.nextElementSibling) walk(c);
    var over = {
      top: Math.max(0, Math.round(-ext.top)),
      right: Math.max(0, Math.round(ext.right - META.width)),
      bottom: Math.max(0, Math.round(ext.bottom - META.height)),
      left: Math.max(0, Math.round(-ext.left)),
    };
    var worst = null, most = 2;
    ['top', 'right', 'bottom', 'left'].forEach(function (side) { if (over[side] <= 2) over[side] = 0; });
    ['bottom', 'right', 'left', 'top'].forEach(function (side) {
      if (over[side] > most && who[side]) { most = over[side]; worst = who[side]; }
    });
    var out = { id: entry.id, index: entry.index, overflow_px: over };
    if (worst) out.element = worst();
    if (clipped.length) out.clipped = clipped.slice(0, 5);
    return out;
  }
  var byId = {};
  META.slides.forEach(function (s) { byId[s.id] = s; });
  // The largest two-decimal scale at which the whole slide fits the viewport.
  // Reveal 6 rounds its scale to two decimals, and with margin 0 a scale
  // rounded UP draws the slide past the viewport and the picture loses its
  // edges (1280x720 at 480 px: 0.375 is drawn at 0.38). As Reveal's maxScale
  // it rounds to itself. Equal to the exact fit whenever that has two
  // decimals (every 960x700 deck at 480 and 960 px), so those are unchanged.
  //
  // Set on the live config (getConfig() returns it) right before the layout
  // a picture is taken from, because the caller sizes the viewport after the
  // ready flag. Not through configure(): that re-syncs the whole deck
  // (embeds, backgrounds) and changed slides that hold an embed.
  function fitScaleToViewport() {
    var config = Reveal.getConfig && Reveal.getConfig();
    var box = document.querySelector('.reveal');
    if (!config || !box) return;
    var fit = Math.min(box.offsetWidth / META.width, box.offsetHeight / META.height);
    config.maxScale = Math.floor(fit * 100 + 1e-6) / 100;
  }
  // One media budget for the whole visit (MEDIA_BUDGET_MS). Once it is spent
  // a slide does not wait: its media is still paused and rewound, and the
  // play listener holds anything that starts later.
  var mediaBudget = ${MEDIA_BUDGET_MS};
  function show(id) {
    var entry = byId[id];
    if (!entry) return Promise.resolve({ error: 'unknown-slide', id: id });
    var sec = document.querySelector('.reveal .slides section[data-cm-id="' + CSS.escape(id) + '"]');
    if (!sec) return Promise.resolve({ error: 'unknown-slide', id: id });
    var target = sec.querySelector(':scope > section') || sec;
    var idx = Reveal.getIndices(target);
    Reveal.slide(idx.h, idx.v || 0);
    target.querySelectorAll('.fragment').forEach(function (f) { f.classList.add('visible'); f.classList.remove('current-fragment'); });
    // Reveal starts a slide's lazy embeds before the fragments above were
    // shown; start them again so an embed in a fragment loads too.
    if (Reveal.startEmbeddedContent) Reveal.startEmbeddedContent();
    return settleImages(target, 4000).then(function () {
      // Its videos (and its background video) on their first frame, paused,
      // waited for out of the visit's media budget.
      var background = Reveal.getSlideBackground && Reveal.getSlideBackground(idx.h, idx.v || 0);
      var started = Date.now();
      return stillMedia([target, background], Math.min(4000, mediaBudget)).then(function () {
        mediaBudget = Math.max(0, mediaBudget - (Date.now() - started));
      });
    }).then(function () {
      fitScaleToViewport();
      Reveal.layout();
      return frames();
    }).then(function () { return measure(target, entry); });
  }
  function measureAll() {
    var out = [];
    return META.slides.reduce(function (p, s) {
      return p.then(function () { return show(s.id).then(function (m) { out.push(m); }); });
    }, Promise.resolve()).then(function () { return out; });
  }
  function ready() {
    document.querySelectorAll('.reveal [data-transition], .reveal [data-background-transition], .reveal [data-auto-animate]').forEach(function (el) {
      el.removeAttribute('data-transition');
      el.removeAttribute('data-background-transition');
      el.removeAttribute('data-auto-animate');
    });
    Reveal.configure({
      transition: 'none', backgroundTransition: 'none', controls: false, progress: false,
      slideNumber: false, hash: false, history: false, keyboard: false, touch: false,
      margin: 0, fragments: false, autoAnimate: false, autoSlide: 0, viewDistance: 2,
    });
    window[${JSON.stringify(VIEW_API_GLOBAL)}] = { meta: META, show: show, measureAll: measureAll };
    frames().then(function () { document.documentElement.setAttribute(${JSON.stringify(VIEW_READY_ATTRIBUTE)}, ''); });
  }
  function boot() {
    if (!window.Reveal) return;
    if (Reveal.isReady && Reveal.isReady()) ready();
    else Reveal.on('ready', ready);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
`;

/** The inline scripts this route adds to the generated document (exact text). */
export const VIEW_DOC_SCRIPTS: readonly string[] = [VIEW_DRIVER_SCRIPT];

export function viewScript(): string {
  return `${VIEW_STYLE}<script>${VIEW_DRIVER_SCRIPT}</script>`;
}

/** Splice the meta blob + driver script in before `</body>`. */
export function withViewScript(html: string, meta: DeckViewMeta): string {
  const block = `<script type="application/json" id="${VIEW_META_ELEMENT_ID}">${jsonForScript(meta)}</script>\n${viewScript()}`;
  const at = html.lastIndexOf('</body>');
  return at === -1 ? `${html}\n${block}` : `${html.slice(0, at)}${block}\n${html.slice(at)}`;
}

export async function deckViewLoader({
  params,
  request,
}: {
  params: Record<string, string | undefined>;
  request: Request;
}): Promise<Response> {
  const { slideId } = params;
  const url = new URL(request.url);
  const query = parseViewQuery(url);
  if (!slideId || !query) throw viewRefusal();

  const slide = await getPrisma().slide.findUnique({
    where: { id: slideId },
    include: { classroom: { include: { git_organization: true } } },
  });

  const verification = slide
    ? await verifyDocViewToken(viewTokenFromCookies(request.headers.get('cookie')), {
        origin: url.origin,
        classroomId: slide.classroom_id,
        kind: 'deck',
        docId: slide.id,
        target: viewTarget(query.at, query.pin),
        keyVersion: slide.classroom?.content_key_version,
      })
    : ({ ok: false, reason: 'malformed' } as const);

  if (!slide || !verification.ok || !isDeckSlide(slide)) {
    console.warn(
      `[render-view] Refused a render for ${slideId}: ${
        !slide ? 'unknown-slide' : !verification.ok ? verification.reason : 'not a deck'
      }`
    );
    throw viewRefusal();
  }

  const gitOrgLogin = slide.classroom?.git_organization?.login;
  const repo = slide.classroom?.content_repo;
  if (!gitOrgLogin || !repo) throw viewRefusal();

  const loaded = await loadViewDeck(slide as never, query.at);
  if (!loaded) throw viewRefusal();
  const { version } = loaded;
  // Nothing runs in a render: an exercise that could not is drawn so here.
  const deck = withExerciseFaults(loaded.deck);

  const deliveryCtx = ClassmojiService.contentDelivery.canDeliverContent(slide.classroom)
    ? deckDeliveryContext(slide, gitOrgLogin, repo, {
        canEdit: false,
        isPublic: Boolean(slide.is_public),
      })
    : null;
  const signedThemeUrls = await resolveDeliveryThemeUrls(deck, gitOrgLogin, repo, deliveryCtx);
  const themeUrls = deliveryCtx
    ? signedThemeUrls
    : publicDeckThemeUrls(signedThemeUrls, gitOrgLogin, repo);

  // standalone: this page is the deck on its own, outside the slides app's
  // global.css — without the block rules, draggable blocks stack.
  const generated = generateDeckHtml(deck, {
    title: slide.title,
    themeUrls,
    includeNotes: false,
    standalone: true,
  });
  const html =
    (deliveryCtx
      ? await resolveDeckAssets(generated, deliveryCtx)
      : await resolveDeckAssetsPublic(generated, gitOrgLogin, repo, slide.classroom_id)) ??
    generated;

  const meta: DeckViewMeta = {
    kind: 'deck',
    version,
    width: Number(deck.config?.width) || DEFAULT_DECK_WIDTH,
    height: Number(deck.config?.height) || DEFAULT_DECK_HEIGHT,
    slides: deckViewSlides(deck),
  };

  return new Response(withViewScript(html, meta), {
    headers: { ...HTML_HEADERS, ...generatedDocCspHeaders(VIEW_DOC_SCRIPTS) },
  });
}

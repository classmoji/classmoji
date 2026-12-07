/**
 * deckDelivery.server.ts — the ONE read-side content-delivery pass for decks.
 *
 * A deck is stored with plain repo references — `/content/{org}/{repo}/{path}`
 * for its images, and the same shape for the `<link>`s of a shared theme. The
 * delivery layer turns those into signed `content-*.classmoji.io` URLs at READ
 * time, per viewer, and never stores the result (a signature expires, a sha
 * moves, and the tier is per-viewer — see contentDelivery.service).
 *
 * Every surface that renders a stored deck goes through here: the deck viewer
 * (`$slideId`), the presenter (`$slideId_.present`), the audience follow view
 * (`$slideId_.follow`) and the remote speaker view (`$slideId_.speaker`). This
 * module exists because they did NOT: the rewrite lived inside the viewer
 * route, so the other three served raw `/content/...` URLs and broke the moment
 * a content repo went private.
 *
 * READ ONLY. None of this may reach a document on its way INTO the editor: the
 * editor posts its document back on save, and a signed URL that made that round
 * trip would be committed into deck.json, freezing one viewer's expiring
 * signature into the deck forever. The single exception is `resolveDeckMedia`:
 * a `media://` reference has no proxy to load through, so the editor gets it
 * signed and `saveDeck` turns it back into the reference — see there.
 *
 * Every read surface also gets its slide markup held to the allow-list
 * (`sanitizeDeckDocumentServer`) before anything else reads it, and — where
 * the layer can serve the classroom — its frames of repo files signed onto the
 * content service as folder grants (`rewriteDeckFrames`, `frames` on the
 * context). The editor's pass (`resolveDeckMedia`) does neither: the editor
 * cleans and shows frames on its own side.
 *
 * Every failure degrades to the stored URLs, which still work through the
 * content proxy — except `media://`, which has no proxy and no URL of its own:
 * a failed pass hands back `about:blank` in its place (`stripMediaRefs`). Nothing
 * here is allowed to break a deck read, or to put a `media://` into a page.
 */

import { createHash } from 'node:crypto';
import { resolveCookieDomain } from '@classmoji/auth/secret';
import { reportError } from '@classmoji/utils/error-report';
import { ClassmojiService, getContentUrl } from '@classmoji/services';
import {
  rewriteDeckAssetUrls,
  rewriteDeckFrames,
  type DeckJson,
  type DeckThemeUrls,
} from '@classmoji/services/slides';
import { appFrameHosts as frameHostsOf } from '@classmoji/services/slides/frame-refs';
import { sanitizeDeckDocumentServer } from '@classmoji/services/slides/safe-markup/server';
import { getThemeUrls } from '~/utils/themeService.server';
import { NO_MEDIA_URL, stripMediaRefs } from '~/utils/mediaRefs';
import { canonicalStoredPath } from '~/utils/slideDocumentAccess';

/** Where shared slide themes live in a content repo. Mirrors contentDelivery. */
const THEMES_FOLDER = '.slidesthemes';

/** The slide fields a delivery context needs. Narrow on purpose. */
interface DeliverySlide {
  /** The deck's id and folder: present on a deck read, which is what turns the frame pass on. */
  id?: string;
  content_path?: string | null;
  classroom?: {
    id?: string;
    content_key_version?: number;
    content_repo?: string;
    content_delivery_enabled?: boolean | null;
    git_organization?: {
      login?: string | null;
      provider?: string | null;
      github_installation_id?: string | null;
      gitlab_connection_id?: string | null;
    } | null;
  } | null;
}

/**
 * What the frame pass needs beside the classroom: the deck's folder (frame
 * references are relative to it), its id (its editor frame URLs), and its
 * visibility (frames are signed `month` for a public deck, `week` otherwise —
 * never `edit`, whoever is looking).
 */
export interface DeckFrameContext {
  deckFolder: string;
  slideId: string | null;
  isPublic: boolean;
}

/**
 * The app's own hosts, for the frame rule: every configured app origin, plus
 * the session cookie's domain (`.classmoji.io` — every host under it) when
 * there is one. The content origin is excluded by the rule itself.
 */
export function appFrameHosts(env: Record<string, string | undefined> = process.env): string[] {
  return frameHostsOf(env, resolveCookieDomain(env));
}

/** What the tier decision is made of. Passed straight to `tierFor`. */
export interface DeliveryAccess {
  canEdit: boolean;
  /** The staff-only preview BRANCH read — not a thumbnail render. */
  preview?: boolean;
  /** The DECK's own visibility, never the surface it is rendered on. */
  isPublic?: boolean;
}

/** The deck surfaces that resolve content. Each has its own tier posture. */
export type DeckSurface = 'viewer' | 'present' | 'speaker' | 'follow';

/** The slice of `assertSlideAccess`'s result a tier decision may look at. */
export interface SlideAccessResultLike {
  canEdit: boolean;
  /** The viewer's `previewActive` — a staff read of the preview BRANCH. */
  previewActive?: boolean;
}

/**
 * `assertSlideAccess`'s answer + the deck's visibility → the tier inputs.
 *
 * The deck VIEWER is the only EDITING surface, so it is the only one that may
 * reach `edit`. Every other surface pins `canEdit: false` and lands on the
 * deck's own visibility: `month` for a public deck, `week` otherwise.
 *
 * Pinning it rather than passing `access.canEdit` through is the whole point,
 * and each surface earns it for its own reason:
 *
 *   - `present` and `speaker` stay open for hours, and `edit` is an exact
 *     `now + 4h` with five minutes of grace — so an instructor who opened the
 *     presenter in the morning and reached slide 40 after lunch would get a
 *     403 on a lazily-loaded Reveal background. Content is sha-addressed and
 *     immutable, so the longer bucket shows the same bytes.
 *   - `follow` is a READ surface for everyone who opens it, staff included.
 *     Nobody edits a deck through the audience view, and its highest-fanout
 *     use is an iframe: the speaker view embeds `/follow?preview=true` in its
 *     current and next panes. Staff used to get the 4h bucket on a plain
 *     `/follow`, and a lecture that outran four hours 403'd mid-talk. No form
 *     of `/follow` can be `edit` now — a stronger guarantee than the thumbnail
 *     flag that used to carve out the iframe case, because this route's
 *     `?preview=true` no longer reaches a tier decision at all and so can no
 *     longer be confused with the deck viewer's `?preview=1`.
 *   - only `viewer` honours `previewActive`, the staff read of the preview
 *     BRANCH. That is a genuine pre-publication read of bytes that are about
 *     to change, which is what the short TTL is for.
 */
export function deckAccessFor(
  surface: DeckSurface,
  access: SlideAccessResultLike,
  slide: { is_public?: boolean | null }
): DeliveryAccess {
  const isPublic = Boolean(slide.is_public);
  if (surface !== 'viewer') return { canEdit: false, isPublic };
  return { canEdit: access.canEdit, preview: Boolean(access.previewActive), isPublic };
}

/**
 * `/follow`'s THUMBNAIL flag, read from the request URL.
 *
 * `?preview=true` on this route means "render me as a thumbnail" — the speaker
 * view's current/next panes and nothing else. It is a different parameter from
 * the deck viewer's `?preview=1`, which means "read the preview BRANCH".
 *
 * It decides LAYOUT and nothing else. It used to feed the tier as well, to keep
 * the speaker view's panes off the 4h bucket; `deckAccessFor` now pins every
 * `/follow` read to `canEdit: false`, so the flag can no longer reach a
 * signature at all.
 */
export function isThumbnailRequest(url: URL): boolean {
  return url.searchParams.get('preview') === 'true';
}

/**
 * The classroom shape the content resolver needs, or null when this deck's
 * classroom cannot be served by the delivery layer at all.
 *
 * The tier is decided HERE, by `ClassmojiService.contentDelivery.tierFor`, so
 * the four deck surfaces cannot drift into four different answers to "which
 * bucket is this read in". An editing viewer and a preview-branch read get the
 * short-lived `edit` bucket; everything else takes the DECK's visibility —
 * `month` for a public deck, `week` for the rest. This is the reason a signed
 * URL cannot live in the deck.
 */
export function deckDeliveryContext(
  slide: DeliverySlide,
  gitOrgLogin: string | undefined,
  repo: string | undefined,
  access: DeliveryAccess
) {
  // A deployment with no signing secret or no origin can never rewrite
  // anything, and every pass below would be a cheerio parse and re-serialize
  // for a byte-identical result. Refusing the context here is what keeps that
  // off the read path entirely.
  if (!ClassmojiService.contentDelivery.isContentDeliveryConfigured()) return null;

  const classroom = slide.classroom;
  if (!classroom?.id || !repo || !gitOrgLogin) return null;
  // The classroom's own switch, checked here rather than left to the resolvers:
  // refusing the context is what keeps a cheerio parse-and-reserialize off the
  // read path of every deck in a classroom that has not been opted in.
  if (!ClassmojiService.contentDelivery.isContentDeliveryEnabled(classroom)) return null;

  // Frames are signed only where the layer can actually SERVE the classroom: a
  // classroom gated on with no App installation has no folder rows to sign, and
  // its frames keep loading the way they always have.
  const deckFolder = canonicalStoredPath(slide.content_path);
  const frames: DeckFrameContext | null =
    deckFolder &&
    ClassmojiService.contentDelivery.canDeliverContent({ ...classroom, content_repo: repo })
      ? { deckFolder, slideId: slide.id ?? null, isPublic: Boolean(access.isPublic) }
      : null;

  return {
    classroom: {
      id: classroom.id,
      content_key_version: classroom.content_key_version ?? 0,
      content_repo: repo,
      content_delivery_enabled: true,
      git_organization: { login: gitOrgLogin },
    },
    tier: ClassmojiService.contentDelivery.tierFor(access),
    frames,
  };
}

export type DeliveryContext = ReturnType<typeof deckDeliveryContext>;

/**
 * Read a deck's stored TEXT — `index.html`, `deck.json` — through the map.
 *
 * The read-side twin of `deckDeliveryContext`, and deliberately NOT gated the
 * way that one is. `deckDeliveryContext` refuses a context when the layer is
 * off, because a rewrite pass that cannot sign anything is a cheerio parse for
 * a byte-identical result. This one still has work to do in that case: the
 * fallback ladder inside `fetchContentText` (contents API, then the Pages CDN)
 * is how a classroom that has not been opted in keeps reading its own decks,
 * and it needs the org and repo to do it.
 *
 * Why it exists at all: `/present`, `/follow` and `/speaker` read `index.html`
 * CDN-first, and GitHub Pages lags a push by minutes — so an instructor who
 * saved a deck and opened the presenter was shown the previous version of
 * their own slides. Reading by sha removes the question.
 *
 * The shape matches what `fetchContent` returned, so the call sites keep their
 * existing branching; `source` now also carries `'worker'`.
 *
 * `sha` is the git blob sha the bytes came from — the file's IDENTITY, and the
 * only honest way to ask "is this read the deck that was just saved?". It is
 * null on the CDN path (GitHub Pages serves a path and names no object), so a
 * caller comparing identities must read null as "cannot tell", never as a match.
 */
/**
 * What a deck surface asks a text read for.
 *
 * Every deck read is now one a person is waiting on: the index draws stored
 * images rather than a live iframe per deck, so the "decorative" read — capped
 * at two seconds, allowed to skip a classroom already known unreachable — has
 * no producer left and is gone with it. Whoever reaches here opened a deck, and
 * gets the full attempt.
 */
export function deckTextReadOptions(
  label: string,
  opts: { fallback?: 'api-then-cdn' | 'cdn-only'; skipCache?: boolean } = {}
): {
  label: string;
  fallback?: 'api-then-cdn' | 'cdn-only';
  skipCache?: boolean;
} {
  return {
    label,
    ...(opts.fallback ? { fallback: opts.fallback } : {}),
    // A read right after a live deck's checkpoint: the contents API's
    // per-process cache could still hold the version before it.
    ...(opts.skipCache ? { skipCache: true } : {}),
  };
}

export async function readDeckText(
  slide: DeliverySlide,
  gitOrgLogin: string,
  repo: string,
  path: string,
  label: string,
  opts: {
    fallback?: 'api-then-cdn' | 'cdn-only';
    skipCache?: boolean;
  } = {}
): Promise<{ content: string; source: 'worker' | 'api' | 'cdn'; sha: string | null } | null> {
  const classroom = slide.classroom;
  if (!classroom?.id) return null;

  const result = await ClassmojiService.contentDelivery.fetchContentText(
    {
      classroom: {
        id: classroom.id,
        content_key_version: classroom.content_key_version ?? 0,
        content_repo: repo,
        content_delivery_enabled: classroom.content_delivery_enabled === true,
        git_organization: { login: gitOrgLogin },
      },
    },
    path,
    deckTextReadOptions(label, opts)
  );

  return result ? { content: result.text, source: result.source, sha: result.sha } : null;
}

/**
 * The git blob sha of a string, as git itself computes it.
 *
 * `sha1("blob " + byteLength + "\0" + bytes)`. This is not a hash we invented:
 * it is the object id GitHub will report for those exact bytes, so a writer can
 * name what it just committed without spending an API call to ask.
 *
 * Used to give a save the IDENTITY of the index.html it wrote, so the viewer can
 * tell its own commit from a stale read. Comparing rendered HTML instead cannot
 * work: the read side signs asset URLs, and the `edit` tier's expiry is an
 * exact `now + 4h` rather than a bucket, so a staff read of an UNCHANGED deck
 * comes back with different bytes every second.
 */
export function gitBlobSha(content: string): string {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** The `shared:` theme a rendered deck declares, or null. */
export function sharedThemeName(html: string | null | undefined): string | null {
  if (!html) return null;
  const match = html.match(/data-theme="shared:([^"]+)"/);
  return match ? match[1] : null;
}

/** True for a reference that points inside a shared theme folder. */
export function isThemeRef(ref: string): boolean {
  return ref.includes(`${THEMES_FOLDER}/`);
}

/**
 * `/content/{org}/{repo}/.slidesthemes/{theme}/lib/offline-v2.css` →
 * `{signedBase}lib/offline-v2.css`, or null when the ref is not in this theme.
 *
 * A theme is signed as a FOLDER (so the CSS's own relative `url()` references
 * inherit the signature), which is why this keeps the filename the resolver
 * already worked out rather than deriving one.
 */
export function rebaseThemeRef(
  ref: string | null | undefined,
  themeName: string,
  signedBase: string
): string | null {
  if (!ref) return null;
  const marker = `/${THEMES_FOLDER}/${themeName}/`;
  const at = ref.indexOf(marker);
  if (at === -1) return null;
  return `${signedBase}${ref.slice(at + marker.length)}`;
}

/**
 * The two content-delivery calls this module makes.
 *
 * A parameter rather than a hard import so the composition below — which refs
 * reach the blob resolver, which are rebased onto the theme folder, what
 * happens to the ones nobody claims — is testable without a database behind
 * the asset map. Production always uses the default.
 */
export interface DeckDeliveryResolvers {
  /**
   * URLs and responsive candidates in ONE pass.
   *
   * One call, not two, because two would pay two asset-map reads per deck read
   * and — the part that actually breaks — read the clock twice: expiries are
   * bucketed, and a pass that straddles a boundary mints a different `src` for
   * the same file than the one its candidate list was built beside.
   */
  resolveDelivery(
    ctx: NonNullable<DeliveryContext>,
    refs: string[]
  ): Promise<{
    urls: Map<string, string>;
    srcSets: Map<string, { src: string; srcset: string }>;
  }>;
  resolveThemeBase(ctx: NonNullable<DeliveryContext>, themeName: string): Promise<string | null>;
  /** One pass's frame signer (`contentDelivery.createFrameSigner`). */
  frameSigner?(
    ctx: NonNullable<DeliveryContext>,
    frames: DeckFrameContext
  ): { sign(repoPath: string, query: string): Promise<string | null> };
}

const defaultResolvers: DeckDeliveryResolvers = {
  resolveDelivery: (ctx, refs) =>
    ClassmojiService.contentDelivery.resolveDelivery(ctx, refs, { srcSets: true }),
  resolveThemeBase: (ctx, themeName) =>
    ClassmojiService.contentDelivery.resolveThemeBase(ctx, themeName),
  frameSigner: (ctx, frames) =>
    ClassmojiService.contentDelivery.createFrameSigner({
      classroom: ctx.classroom,
      deckFolder: frames.deckFolder,
      isPublic: frames.isPublic,
    }),
};

/**
 * The frame pass over an already-cleaned deck document: our frames signed,
 * external ones left alone, the rest inert. `signNothing` makes every frame of
 * ours inert — the answer when the asset pass itself has failed.
 */
async function resolveDeckFrames(
  html: string,
  ctx: NonNullable<DeliveryContext>,
  frames: DeckFrameContext,
  resolvers: DeckDeliveryResolvers,
  { signNothing = false }: { signNothing?: boolean } = {}
): Promise<string> {
  const refs = ClassmojiService.contentDelivery.frameRefOptions(ctx.classroom, {
    deckFolder: frames.deckFolder,
    slideId: frames.slideId,
    ourHosts: appFrameHosts(),
  });
  const makeSigner = resolvers.frameSigner ?? defaultResolvers.frameSigner;
  const signer = signNothing || !makeSigner ? null : makeSigner(ctx, frames);
  return rewriteDeckFrames(html, {
    refs,
    sign: async (repoPath, query) => (signer ? signer.sign(repoPath, query) : null),
  });
}

/**
 * Sign the asset — and optionally the shared-theme — references inside an
 * already-rendered deck document.
 *
 * `themeName` defaults to whatever the document declares; pass `null` to skip
 * the theme pass entirely (the deck viewer does, because it resolves its theme
 * links through `resolveDeliveryThemeUrls` on the generated document instead).
 *
 * The returned `themeBase` is the signed folder the theme now hangs off, so a
 * caller that also needs it (a preload hint, a client-side link) does not pay a
 * second lookup.
 */
export async function resolveDeckDelivery(
  html: string | null,
  ctx: DeliveryContext,
  opts: {
    themeName?: string | null;
    resolvers?: DeckDeliveryResolvers;
    /**
     * The deck's classroom, for the one thing a read with NO context still has
     * to do: turn `media://` references into the resolver's placeholder rather
     * than hand a browser a scheme it cannot load. See `resolveUnservedMedia`.
     */
    classroomId?: string | null;
  } = {}
): Promise<{ html: string | null; themeBase: string | null }> {
  if (!html) return { html, themeBase: null };
  // Slide markup is held to the allow-list before anything else reads it, on
  // every read surface and whether or not anything is signed.
  html = sanitizeDeckDocumentServer(html);
  if (!ctx) {
    return {
      html: opts.classroomId
        ? await resolveUnservedMedia(html, opts.classroomId)
        : stripMediaRefs(html),
      themeBase: null,
    };
  }
  const stored = html;
  const frames = ctx.frames;

  const resolvers = opts.resolvers ?? defaultResolvers;

  const themeName = opts.themeName === undefined ? sharedThemeName(html) : opts.themeName;

  let themeBase: string | null = null;
  if (themeName) {
    try {
      themeBase = await resolvers.resolveThemeBase(ctx, themeName);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[slides] Theme base resolution failed for "${themeName}":`, message);
    }
  }

  // Filled by the resolve below and read by the srcset step after it — the
  // rewrite calls them in that order, and says so. One pass, one clock.
  let candidates = new Map<string, { src: string; srcset: string }>();

  try {
    const rewritten = await rewriteDeckAssetUrls(
      html,
      async refs => {
        // Theme assets never go through the blob resolver: a theme is signed as
        // a folder, and rewriting one of its files to a standalone blob URL
        // would break precisely the relative `url()` references the folder
        // exists for.
        const { urls, srcSets } = await resolvers.resolveDelivery(
          ctx,
          refs.filter(ref => !isThemeRef(ref))
        );
        candidates = srcSets;
        if (themeName && themeBase) {
          for (const ref of refs) {
            const rebased = rebaseThemeRef(ref, themeName, themeBase);
            if (rebased) urls.set(ref, rebased);
          }
        }
        return urls;
      },
      {
        // Keyed by the STORED reference, which is what the emit step looks up.
        // Theme files never appear here: they were filtered out above, and a
        // per-blob transform URL would leave the signed folder they live in.
        srcSets: async () => new Map([...candidates].map(([ref, set]) => [ref, set.srcset])),
        sizes: ClassmojiService.contentDelivery.IMAGE_SIZES,
        // Frames are the frame pass's, below.
        skipFrames: Boolean(frames),
      }
    );
    return {
      html: frames ? await resolveDeckFrames(rewritten, ctx, frames, resolvers) : rewritten,
      themeBase,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[slides] Asset resolution failed, serving stored URLs:', message);
    reportError(error, { surface: 'slides.deck_delivery.assets', level: 'warning' });
    const fallback = stripMediaRefs(stored);
    if (!frames) return { html: fallback, themeBase };
    try {
      // Stored image URLs, but no frame of ours loads unsigned.
      return {
        html: await resolveDeckFrames(fallback, ctx, frames, resolvers, { signNothing: true }),
        themeBase,
      };
    } catch {
      return { html: fallback, themeBase };
    }
  }
}

/**
 * The image-only pass, for callers whose theme links are resolved elsewhere.
 *
 * The deck viewer's edit-mode read is the reason this exists as its own entry
 * point: it renders the deck through `generateDeckHtml` with theme URLs already
 * signed by `resolveDeliveryThemeUrls`, and re-deriving them here would be a
 * second lookup for the same answer.
 */
export async function resolveDeckAssets(
  html: string | null,
  ctx: DeliveryContext,
  opts: { resolvers?: DeckDeliveryResolvers; classroomId?: string | null } = {}
): Promise<string | null> {
  const { html: next } = await resolveDeckDelivery(html, ctx, { ...opts, themeName: null });
  return next;
}

// ─────────────────────────────────────────────────────────────────────────────
// Media references — `media://{id}`, the deck content that is not in git
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Is this a `media://` reference? The resolver's own parse, so the two cannot
 * disagree about what counts as one.
 */
export function isMediaRef(ref: string): boolean {
  return ClassmojiService.contentDelivery.parseMediaRef(ref) !== null;
}

/**
 * The EDITOR's pass: sign the deck's `media://` references and nothing else.
 *
 * The editor is deliberately handed its repo references unsigned — they load
 * through the session-gated content proxy, and a signed URL that made the round
 * trip back into a save would be one more thing for the save path to undo. A
 * media reference has no proxy to load through: the bytes are in R2, reachable
 * only by a signed URL, so without this pass a video the instructor just placed
 * shows as a broken player in the one screen they placed it from.
 *
 * Safe to put into the editor because every writer passes `saveDeck`, whose
 * canonicalization turns a signed media URL back into `media://{id}` by its
 * shape alone — no database read, and not behind the classroom's delivery flag
 * — so the reference is what gets committed, never the signature.
 *
 * No context → the document comes back as it went in, `media://` included. The
 * editor is the one surface where keeping the stored reference is right even
 * though it will not play: what the author saves is what they loaded.
 */
export async function resolveDeckMedia(
  html: string | null,
  ctx: DeliveryContext,
  opts: { resolvers?: Pick<DeckDeliveryResolvers, 'resolveDelivery'> } = {}
): Promise<string | null> {
  if (!ctx || !html || !html.includes('media://')) return html;
  const resolvers = opts.resolvers ?? defaultResolvers;
  try {
    return await rewriteDeckAssetUrls(html, async refs => {
      const media = refs.filter(isMediaRef);
      if (media.length === 0) return new Map();
      const { urls } = await resolvers.resolveDelivery(ctx, media);
      // Only the media answers: a repo reference the resolver happened to be
      // handed is left exactly as stored.
      return new Map([...urls].filter(([ref]) => isMediaRef(ref)));
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[slides] Media resolution for the editor failed, serving stored refs:', message);
    return html;
  }
}

/**
 * The placeholder URL for each media reference, for a read with no context.
 *
 * The resolver's own answer, asked of it with the classroom's layer switched
 * off — which is exactly the state that produced "no context". It hands back
 * the deterministic `/missing/` URL a deleted object gets (which a save turns
 * back into the reference), and never touches the database for it. A deployment
 * with no delivery origin at all has no placeholder to form and hands the
 * reference back; that is replaced with `about:blank` here, because a
 * `media://` in a `src` is a scheme no browser loads and must never leave this
 * module.
 */
async function unservedMediaUrls(
  classroomId: string,
  refs: string[]
): Promise<Map<string, string>> {
  const media = [...new Set(refs.filter(isMediaRef))];
  if (media.length === 0) return new Map();
  const { urls } = await ClassmojiService.contentDelivery.resolveDelivery(
    {
      classroom: {
        id: classroomId,
        content_key_version: 0,
        content_repo: '',
        git_organization: { login: '' },
        content_delivery_enabled: false,
      },
      tier: 'week',
    },
    media
  );
  return new Map(
    media.map(ref => {
      const url = urls.get(ref);
      return [ref, url && !isMediaRef(url) ? url : NO_MEDIA_URL];
    })
  );
}

/**
 * A rendered deck with every `media://` reference replaced by its placeholder.
 *
 * For every READ surface when there is no delivery context — the layer is off
 * for the classroom, or this deployment cannot sign. Cheap when there is
 * nothing to do: a document with no `media://` in it is returned without a
 * parse. A failure returns the input with its references blanked — never
 * `media://`, which no browser can load.
 */
export async function resolveUnservedMedia(html: string, classroomId: string): Promise<string> {
  if (!html.includes('media://')) return html;
  try {
    return await rewriteDeckAssetUrls(html, refs => unservedMediaUrls(classroomId, refs));
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[slides] Media placeholder pass failed:', message);
    return stripMediaRefs(html);
  }
}

/**
 * Resolve shared-theme URLs for read-side deck rendering (Phase 4c). Same
 * resolution the save path uses (getThemeUrls with identical args), so the
 * generated document matches the saved index.html artifact byte-for-byte.
 * Unlike the save path (which is about to persist and falls back to theme
 * 'white'), a resolve failure on a READ must not mutate the deck — we just
 * render without theme links (generateDeckHtml warns).
 */
export async function resolveReadThemeUrls(
  deck: DeckJson,
  gitOrgLogin: string,
  repo: string
): Promise<DeckThemeUrls | undefined> {
  if (!deck.theme.startsWith('shared:')) return undefined;
  const themeName = deck.theme.replace('shared:', '');
  try {
    const urls = await getThemeUrls(gitOrgLogin, repo, themeName);
    return {
      libCssUrl: urls.libCssUrl,
      customThemeUrl: urls.customThemeUrl,
      bodyClasses: urls.bodyClasses,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Could not resolve shared theme URLs for "${themeName}":`, message);
    return undefined;
  }
}

/**
 * Read-side theme URLs, signed when the delivery layer is on.
 *
 * `getThemeUrls` still does the work that needs GitHub — which lib CSS variant
 * exists, whether there is a custom-theme.css, what the manifest's bodyClasses
 * are. This only swaps the BASE those files hang off, from the content proxy to
 * the signed theme folder, keeping the exact filenames it resolved. Deriving
 * the filenames independently would silently downgrade a deck on `offline-v1`
 * to a 404, and would invent a custom-theme.css for themes that have none.
 */
export async function resolveDeliveryThemeUrls(
  deck: DeckJson,
  gitOrgLogin: string,
  repo: string,
  ctx: DeliveryContext
): Promise<DeckThemeUrls | undefined> {
  const base = await resolveReadThemeUrls(deck, gitOrgLogin, repo);
  if (!base || !ctx || !deck.theme.startsWith('shared:')) return base;

  const themeName = deck.theme.replace('shared:', '');
  const signedBase = await ClassmojiService.contentDelivery.resolveThemeBase(ctx, themeName);
  if (!signedBase) return base;

  const rebase = (url: string | null | undefined): string | null | undefined =>
    rebaseThemeRef(url, themeName, signedBase) ?? url;

  return {
    ...base,
    libCssUrl: rebase(base.libCssUrl),
    customThemeUrl: rebase(base.customThemeUrl),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// The PUBLIC read — for a caller that carries no session at all
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `/content/{org}/{repo}/{path}` → the same file on the GitHub Pages CDN.
 *
 * The content proxy (`content.$org.$repo.$`) is session-gated: it resolves the
 * caller's membership before it fetches a byte. That is right for every surface
 * a person opens, and useless for the one caller that is not a person — the
 * headless browser taking a deck's thumbnail, which holds a render token and
 * nothing else. Where the delivery layer is switched ON, that deck's images
 * arrive as signed URLs and the question never comes up; where it is OFF, the
 * stored `/content/...` references would simply fail to load and the screenshot
 * would be a deck with holes in it.
 *
 * So those get the public tier the proxy itself already prefers for exactly
 * these classrooms — `preferCdn` in `contentProxy.ts`, built by the same
 * `getContentUrl`. Same bytes, same repo, minus the session the screenshot
 * service cannot have. A classroom whose content repo is private has the
 * delivery layer on by definition — that is what the layer is for — so this
 * branch cannot hand a private repo to a public URL.
 *
 * Anything that is not a reference into THIS repo — an absolute URL, a `data:`
 * URI, another classroom's content — comes back untouched. The one exception is
 * a `media://` reference, which has no public URL at all and is NEVER echoed:
 * it comes back null. `resolveDeckAssetsPublic` answers those with the
 * resolver's placeholder before this is ever asked.
 */
export function publicContentUrl(
  ref: string | null | undefined,
  gitOrgLogin: string,
  repo: string,
  /**
   * False for a classroom with no Pages site to point at: a git-less one (its
   * files are in its own store, and `{login}.github.io` would be whoever owns
   * that name on Github). Its references stay as stored.
   */
  publicCdn = true
): string | null | undefined {
  if (!ref) return ref;
  if (isMediaRef(ref)) return null;
  if (!publicCdn) return ref;
  const prefix = `/content/${gitOrgLogin}/${repo}/`;
  if (!ref.startsWith(prefix)) return ref;
  return getContentUrl({ org: gitOrgLogin, repo, path: ref.slice(prefix.length) });
}

/**
 * The image pass for a render with no session: proxy references → the CDN.
 *
 * The signed twin is `resolveDeckAssets`; this is what the same document gets
 * when there is no delivery context to sign with. Same rewriter, and the same
 * "a reference nobody claims is left exactly as it was" contract — except for
 * `media://`, which has no public form and gets the resolver's placeholder
 * (`resolveUnservedMedia`), never itself.
 */
export async function resolveDeckAssetsPublic(
  html: string | null,
  gitOrgLogin: string,
  repo: string,
  classroomId: string,
  publicCdn = true
): Promise<string | null> {
  if (!html) return html;
  html = sanitizeDeckDocumentServer(html);
  try {
    return await rewriteDeckAssetUrls(html, async refs => {
      const urls = await unservedMediaUrls(classroomId, refs);
      for (const ref of refs) {
        if (urls.has(ref)) continue;
        const next = publicContentUrl(ref, gitOrgLogin, repo, publicCdn);
        if (next && next !== ref) urls.set(ref, next);
      }
      return urls;
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[slides] Public asset rewrite failed, serving stored URLs:', message);
    return stripMediaRefs(html);
  }
}

/**
 * The shared-theme `<link>`s for a render with no session.
 *
 * `getThemeUrls` resolves WHICH files exist (offline-v1 vs v2, whether there is
 * a custom-theme.css) against the authenticated API and returns them on the
 * proxy base; only the base moves here, exactly as `resolveDeliveryThemeUrls`
 * moves it to the signed folder. The CSS's own relative `url()` references then
 * resolve against the CDN too — which is why the base is what gets swapped
 * rather than the filenames being re-derived.
 */
export function publicDeckThemeUrls(
  base: DeckThemeUrls | undefined,
  gitOrgLogin: string,
  repo: string,
  publicCdn = true
): DeckThemeUrls | undefined {
  if (!base) return base;
  return {
    ...base,
    libCssUrl: publicContentUrl(base.libCssUrl, gitOrgLogin, repo, publicCdn),
    customThemeUrl: publicContentUrl(base.customThemeUrl, gitOrgLogin, repo, publicCdn),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Deck THUMBNAILS — one stored image per deck, resolved for the index
// ─────────────────────────────────────────────────────────────────────────────

/** The slide fields a thumbnail URL is resolved from. Narrow on purpose. */
export interface ThumbnailSlide {
  id: string;
  is_public?: boolean | null;
  thumbnail_path?: string | null;
  classroom?: {
    id?: string | null;
    content_key_version?: number | null;
    content_repo?: string | null;
    content_delivery_enabled?: boolean | null;
    git_organization?: { login?: string | null } | null;
  } | null;
}

/** The one delivery call the thumbnail pass makes. A parameter so it is testable. */
export type ThumbnailResolver = (
  ctx: NonNullable<DeliveryContext>,
  refs: string[]
) => Promise<Map<string, string>>;

const defaultThumbnailResolver: ThumbnailResolver = (ctx, refs) =>
  ClassmojiService.contentDelivery.resolveMany(ctx, refs);

/**
 * Every deck's card image URL, in ONE delivery call per classroom and tier.
 *
 * The index draws up to twenty decks. It used to draw them as twenty live
 * `<iframe>`s, each a full authenticated document request that booted Reveal
 * inside a 0.2-scaled frame; they are one stored WebP each now, committed
 * beside the deck's own files, so all this has to do is turn a stored path into
 * a URL the browser may fetch.
 *
 * Three answers, and which one a deck gets is decided by its classroom and its
 * own visibility, never by who is looking:
 *
 *   - no `thumbnail_path` → `null`. The deck has never been rendered, or its
 *     render failed — which never deletes and never commits a placeholder. The
 *     card draws its own; see the index route.
 *   - delivery ON → a signed URL at the DECK's visibility tier: `month` for a
 *     public deck, `week` for the rest. Never `edit`, which mints `no-store` on
 *     an exact four-hour expiry — precisely wrong for an image whose whole
 *     purpose is to be cached hard.
 *   - delivery OFF → the legacy `/content/{org}/{repo}/{path}` proxy URL, whose
 *     binary branch is already CDN-first for exactly these classrooms. Unlike
 *     the thumbnail RENDER (which carries no session and so takes the public
 *     CDN URL above), the index is a signed-in page and the proxy's gate is
 *     already satisfied.
 *
 * Batched per classroom AND per tier, because the tier belongs to the deck: a
 * classroom holding public and private decks costs two calls, not twenty. A
 * batch that throws degrades to the proxy URL rather than to no image at all —
 * the file is committed either way, and the proxy can still serve it.
 */
export async function resolveDeckThumbnailUrls(
  slides: ThumbnailSlide[],
  opts: { resolve?: ThumbnailResolver } = {}
): Promise<Map<string, string | null>> {
  const resolve = opts.resolve ?? defaultThumbnailResolver;
  const out = new Map<string, string | null>();

  const batches = new Map<
    string,
    { ctx: NonNullable<DeliveryContext>; entries: Array<{ id: string; path: string }> }
  >();

  for (const slide of slides) {
    out.set(slide.id, null);

    const path = slide.thumbnail_path;
    const classroom = slide.classroom;
    const login = classroom?.git_organization?.login;
    const repo = classroom?.content_repo;
    if (!path || !classroom?.id || !login || !repo) continue;

    const ctx = deckDeliveryContext(
      {
        classroom: {
          id: classroom.id,
          content_key_version: classroom.content_key_version ?? 0,
          content_repo: repo,
          content_delivery_enabled: classroom.content_delivery_enabled,
        },
      },
      login,
      repo,
      { canEdit: false, isPublic: Boolean(slide.is_public) }
    );

    // No context means the layer is off for this classroom, or this deployment
    // cannot sign at all. Both are the legacy read, and both are the same URL.
    if (!ctx) {
      out.set(slide.id, legacyContentUrl(login, repo, path));
      continue;
    }

    const key = `${classroom.id}|${ctx.tier}`;
    const batch = batches.get(key) ?? { ctx, entries: [] };
    batch.entries.push({ id: slide.id, path });
    batches.set(key, batch);
  }

  await Promise.all(
    [...batches.values()].map(async ({ ctx, entries }) => {
      try {
        const urls = await resolve(
          ctx,
          entries.map(entry => entry.path)
        );
        for (const entry of entries) {
          const resolved = urls.get(entry.path);
          out.set(
            entry.id,
            isFetchableThumbnailUrl(resolved)
              ? resolved
              : legacyContentUrl(
                  ctx.classroom.git_organization.login,
                  ctx.classroom.content_repo,
                  entry.path
                )
          );
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn('[slides] Thumbnail URL resolution failed, serving proxy URLs:', message);
        for (const entry of entries) {
          out.set(
            entry.id,
            legacyContentUrl(
              ctx.classroom.git_organization.login,
              ctx.classroom.content_repo,
              entry.path
            )
          );
        }
      }
    })
  );

  return out;
}

/**
 * `/content/{org}/{repo}/{path}` — the slides app's own session-gated proxy.
 * `path` is a stored column, put in the one spelling the proxy serves.
 */
function legacyContentUrl(gitOrgLogin: string, repo: string, path: string): string {
  return `/content/${gitOrgLogin}/${repo}/${canonicalStoredPath(path)}`;
}

/**
 * The delivery layer's `/missing/` placeholder — a URL, deliberately, so a
 * render still produces a page and the same absent reference always produces the
 * same URL. `contentDelivery` mints one when the asset map has never heard of a
 * path, which for a thumbnail means "the map has not caught up with the commit
 * yet", not "there is no file".
 */
const MISSING_PLACEHOLDER =
  /\/c\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/missing\//i;

/**
 * Is this something a signed-in browser can actually fetch a picture from?
 *
 * The delivery layer answers a URL for every reference it is handed, and two of
 * its answers are not pictures:
 *
 *   - a `/missing/` placeholder, which is a deliberate 404 for a reference the
 *     asset map does not know. A thumbnail is committed and the row written in
 *     the same task, but a classroom the layer cannot serve gets no row at all —
 *     and the file is in the repo either way, so the proxy can still serve it.
 *   - anything that is neither absolute nor an app-relative `/content/…` path.
 *     A bare repo path or an empty string in an `<img src>` is a broken-image
 *     icon on a card, and this page draws twenty cards.
 *
 * Both fall back to the proxy URL rather than to nothing: the index is a
 * signed-in page, so `/content/{org}/{repo}/…` is a URL this viewer can already
 * fetch, and its binary branch is CDN-first.
 */
function isFetchableThumbnailUrl(url: string | undefined): url is string {
  if (!url) return false;
  if (MISSING_PLACEHOLDER.test(url)) return false;
  return /^https?:\/\//i.test(url) || url.startsWith('/content/');
}

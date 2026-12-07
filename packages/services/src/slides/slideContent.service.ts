/**
 * slideContent.service.ts — deck load/save choke point (content-tools plan §3).
 *
 * Single write path for the editor action, new-slide creation, the importer,
 * and MCP deck_apply. deck.json is the source of truth once it exists;
 * index.html is a build artifact regenerated on every save. Preview branches
 * carry SOURCE FILES ONLY (deck.json — never index.html, plan §3b).
 */

import getPrisma from '@classmoji/database';
import { ContentService } from '../content/ContentService.ts';
import {
  DeckParseError,
  generateDeckHtml,
  parseDeckHtml,
  type DeckThemeUrls,
  type ParseOptions,
} from './deckHtml.ts';
import type { DeckJson } from './deckTypes.ts';
import { stripDeckRuntimeAttrs } from './deckRuntimeAttrs.ts';
import { assertDeckSlide } from './slideSource.ts';
import { canonicalizeDeckAssets } from './deckAssets.ts';
import { canonicalizeDeckFrames } from './deckFrames.ts';
import { appFrameHosts } from './frameRefs.ts';
import { recordContentAssets } from '../classmoji/contentAssets.service.ts';
import { enqueueDeckThumbnail } from '../classmoji/deckThumbnail.service.ts';
import {
  canonicalizeMany,
  isOwnAssetRef,
  parseMediaUrl,
  parseMissingUrl,
  parseOwnFilesUrl,
  stripSignedMediaUrls,
  warmContentText,
  type ResolveContext,
  type WarmContext,
} from '../classmoji/contentDelivery.service.ts';
import { indexOneFile } from '../classmoji/contentIndex.service.ts';
import { mediaRef } from '../media/mediaLookup.ts';

// Structural type compatible with ContentService's (unexported) git org record.
interface GitOrgRecord {
  provider: string;
  login: string;
  github_installation_id?: string | null;
  access_token?: string | null;
  base_url?: string | null;
  gitlab_group_id?: string | null;
}

/**
 * The slice of a Slide row (with classroom + git_organization included) that
 * the content service needs. `id` is optional so createSlide can save the
 * starter deck before the DB row exists.
 */
export interface SlideContentTarget {
  id?: string;
  title: string;
  content_path: string;
  /**
   * `Slide.kind`. Optional because the two callers that build a target by hand
   * — `createSlide` before the row exists, the importer's synthetic target —
   * have no row to read it from, and both are decks. Absent therefore reads as
   * DECK; every caller holding a real row carries the column, and that is where
   * `assertDeckSlide` refuses a file or a link.
   */
  kind?: string | null;
  classroom?: {
    /** Stored content repo name — never re-derived from org + namespace. */
    content_repo: string | null;
    git_organization: GitOrgRecord | null;
    /**
     * Classroom id and delivery state, needed only by the save-time
     * canonicalization below. Optional because several callers (createSlide
     * before the row exists, the importer's synthetic target) legitimately do
     * not have them — a target without an id simply skips the pass.
     */
    id?: string;
    content_key_version?: number;
    content_delivery_enabled?: boolean | null;
  } | null;
}

export type DeckShaSource = 'deck' | 'legacy_html';

/** 409 — the deck (or legacy html) changed since the caller read it. */
export class DeckConflictError extends Error {
  status = 409 as const;
  code = 'CONTENT_CONFLICT' as const;

  constructor(message: string) {
    super(message);
    this.name = 'DeckConflictError';
  }
}

export const PREVIEW_BRANCH_PREFIX = 'preview/';

/** Singleton preview branch per resource: `preview/<content_path>` (plan §3b). */
export function previewBranchName(contentPath: string): string {
  return `${PREVIEW_BRANCH_PREFIX}${contentPath}`;
}

/**
 * Resolve the content repo (org + repo name) a slide's files live in.
 * Shared with deckPreview.service — the preview lifecycle operates on the
 * same repo the save choke point writes to.
 */
export function resolveSlideRepoContext(slide: SlideContentTarget): {
  gitOrganization: GitOrgRecord;
  repo: string;
} {
  const gitOrganization = slide.classroom?.git_organization;
  if (!gitOrganization?.login) {
    throw new Error('Git organization not configured');
  }
  const repo = slide.classroom?.content_repo;
  if (!repo) {
    throw new Error('Classroom content repo not configured');
  }
  return { gitOrganization, repo };
}

// ─────────────────────────────────────────────────────────────────────────────
// loadDeck
// ─────────────────────────────────────────────────────────────────────────────

export interface LoadDeckResult {
  deck: DeckJson;
  /** deck.json's sha when sha_source='deck', index.html's sha when 'legacy_html'. */
  sha: string;
  sha_source: DeckShaSource;
  /** Parser warnings (legacy_html reads only). */
  warnings?: string[];
}

/**
 * Load a slide's deck: deck.json first (API read, JSON parse), else parse the
 * legacy index.html. Sha-bearing reads must pass skipCache — the 60s response
 * cache is per-process and cross-instance invalidation does not exist.
 *
 * @throws {DeckParseError} deck.json malformed, or index.html unparseable.
 */
export async function loadDeck(
  slide: SlideContentTarget,
  {
    skipCache = false,
    ref,
    parseOptions,
  }: { skipCache?: boolean; ref?: string; parseOptions?: ParseOptions } = {}
): Promise<LoadDeckResult> {
  const { gitOrganization, repo } = resolveSlideRepoContext(slide);
  const deckPath = `${slide.content_path}/deck.json`;
  const htmlPath = `${slide.content_path}/index.html`;

  const deckFile = await ContentService.getContent({
    gitOrganization,
    repo,
    path: deckPath,
    ref,
    skipCache,
  });
  if (deckFile) {
    let deck: DeckJson;
    try {
      deck = JSON.parse(deckFile.content) as DeckJson;
    } catch (error: unknown) {
      throw new DeckParseError(
        `deck.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (deck?.version !== 1 || !Array.isArray(deck.slides)) {
      throw new DeckParseError(
        'deck.json has an unsupported shape (expected version 1 with slides)'
      );
    }
    // Decks committed before issue #361 carry Reveal's runtime paint
    // (`attrs.style: "top: 350px;"`, the contrast class, …). Clean it on the
    // way in so no consumer can carry it forward: an accepted preview would
    // otherwise re-write stale paint into an already-clean main (the merge
    // engine takes the winning side verbatim), an ops save would preserve it
    // on every slide the user did not touch, and deck_get would echo it back
    // to an agent. The legacy index.html branch below is already clean —
    // parseDeckHtml strips on parse.
    return { deck: stripDeckRuntimeAttrs(deck), sha: deckFile.sha, sha_source: 'deck' };
  }

  const htmlFile = await ContentService.getContent({
    gitOrganization,
    repo,
    path: htmlPath,
    ref,
    skipCache,
  });
  if (!htmlFile) {
    throw new Error(`Slide content not found: ${htmlPath}`);
  }
  const { deck, warnings } = parseDeckHtml(htmlFile.content, parseOptions);
  return { deck, sha: htmlFile.sha, sha_source: 'legacy_html', warnings };
}

// ─────────────────────────────────────────────────────────────────────────────
// saveDeck
// ─────────────────────────────────────────────────────────────────────────────

export interface SaveDeckArgs {
  slide: SlideContentTarget;
  deck: DeckJson;
  /** Sha from the paired read; omit only for first writes (create/import). */
  expectedSha?: string;
  /** Which file the paired read's sha came from. Default 'deck'. */
  shaSource?: DeckShaSource;
  message: string;
  /**
   * Branch to commit to. When it is a preview branch (`preview/…`), ONLY
   * deck.json is written (source-only rule, plan §3b) and the branch must
   * already exist (callers create it via ContentService.createBranch).
   * Omit for the default branch (main) dual-write.
   */
  branch?: string;
  /** Caller-resolved URLs for shared:/custom: themes (getThemeUrls output). */
  themeUrls?: DeckThemeUrls;
  /**
   * Called once the commit is made, with its shas, before the save records it
   * (`recordDeckCommit`): a caller that owes a row for the commit learns it
   * stands even when a step after it throws.
   */
  onCommitted?: (committed: { sha: string; commit: string }) => void;
}

export interface SaveDeckResult {
  /** deck.json's new blob sha (identical to the Contents-API file sha). */
  sha: string;
  /** The commit sha. */
  commit: string;
  /** The generated index.html (the editor's savedContent CDN-lag workaround). */
  html: string;
}

/**
 * The classroom context the save-time CANONICALIZATION needs, or null.
 *
 * Null is a normal state: `createSlide` saves a starter deck before there is a
 * row to key on, and a target assembled without the classroom join has no id.
 * Neither can be carrying one of OUR signed URLs, so skipping the pass is
 * correct rather than merely tolerable.
 *
 * The tier and the key version are both arbitrary here, and the defaults below
 * are honest for that reason: canonicalization only ever REMOVES a signature
 * and never mints one, so nothing but the classroom id is read. A caller that
 * needs to MINT one wants `deckWarmContext`, which refuses to default what it
 * would then sign with.
 */
function deckResolveContext(slide: SlideContentTarget): ResolveContext | null {
  const classroom = slide.classroom;
  const login = classroom?.git_organization?.login;
  if (!classroom?.id || !classroom.content_repo || !login) return null;
  return {
    classroom: {
      id: classroom.id,
      content_key_version: classroom.content_key_version ?? 0,
      content_repo: classroom.content_repo,
      content_delivery_enabled: classroom.content_delivery_enabled === true,
      git_organization: { login },
    },
    tier: 'edit',
  };
}

/**
 * The classroom context a deck's WARM signs with, or null.
 *
 * Separate from `deckResolveContext`, and strict where that one defaults. A
 * warm MINTS a signature, and `content_key_version` goes into it: warming at a
 * version the readers are not using fills a cache entry nobody ever asks for.
 * It would report a 200 and change nothing, with no signal on either side that
 * it had happened — so where the resolve context can shrug and pass 0, this one
 * declines the warm outright.
 *
 * `SlideContentTarget` types both fields as optional because several callers
 * genuinely lack them (`createSlide` before the row exists, the importer's
 * synthetic target). Every real save path selects the whole classroom row, so
 * the checks below are a guard against a future `select:` narrowing rather than
 * a branch taken today — and `WarmContext` requiring both is what stops that
 * narrowing from turning into a silent `?? 0` here.
 */
export function deckWarmContext(slide: SlideContentTarget): WarmContext | null {
  const classroom = slide.classroom;
  if (!classroom?.id) return null;
  if (typeof classroom.content_key_version !== 'number') return null;
  return {
    classroom: {
      id: classroom.id,
      content_key_version: classroom.content_key_version,
      // `=== true` rather than a default: "the caller did not say" must read as
      // off, exactly as it does on the read path.
      content_delivery_enabled: classroom.content_delivery_enabled === true,
    },
  };
}

/**
 * One ref canonicalized with NO database read: a `/missing/` placeholder back
 * to its reference, and a signed media URL of ours back to `media://{id}`.
 * Everything else — a signed blob url, which needs the asset map to find its
 * path — comes back unchanged.
 *
 * "Ours" is `parseMediaUrl`'s answer (the delivery host and this classroom),
 * the same one `canonicalizeAssetRef` asks, so it means one thing on both paths.
 */
function canonicalizeRefWithoutLookup(ctx: ResolveContext, ref: string): string {
  const missing = parseMissingUrl(ctx, ref);
  if (missing !== null) return missing;
  const mediaId = parseMediaUrl(ctx, ref);
  return mediaId !== null ? mediaRef(mediaId) : ref;
}

/**
 * A deck with every signed URL of ours replaced by the repo path behind it.
 *
 * Failure is swallowed on purpose. The asset map lives in Postgres, and a
 * database hiccup must not turn a save into a lost edit — the worst case of
 * skipping the full pass is the state the deck was already in before it
 * existed. With one exception: a signed MEDIA url is never committed. The
 * editor holds every `media://` reference signed, so skipping the pass would
 * freeze an expiring signature into the deck for every video on it — and
 * undoing that one needs no database at all (`canonicalizeRefWithoutLookup`).
 *
 * Exported for the editor's merge save, which runs it on the editor's side of
 * the 3-way merge BEFORE comparing: the editor holds its `media://` references
 * signed (they have no proxy to load through), and a signed URL compared with
 * the stored reference would read as an edit to every slide with a video on it.
 */
export async function canonicalizeDeckForSave(
  slide: SlideContentTarget,
  deck: DeckJson
): Promise<DeckJson> {
  // Frames first, and outside every fallback below: no database, so nothing
  // here can fail for want of one. A files URL of this classroom or this
  // deck's editor frame URL becomes the deck-relative reference it was made
  // from; display-only attributes never reach a commit.
  const classroomId = slide.classroom?.id;
  deck = canonicalizeDeckFrames(deck, {
    deckFolder: slide.content_path,
    slideId: slide.id ?? null,
    filesRef: url => (classroomId ? parseOwnFilesUrl(classroomId, url) : null),
    // The configured app origins (the slides app's among them); services has
    // no session-cookie domain to add.
    ourHosts: appFrameHosts(process.env),
  });

  const ctx = deckResolveContext(slide);
  if (!ctx) return deck;

  try {
    // The predicate is what makes the `srcset` strip safe. A responsive set is
    // DERIVED — expiring, tier-specific URLs — and the read side regenerates
    // one on every render, so ours is dropped rather than stored. An author's
    // own `<img srcset>` pointing at an external CDN is content, and the
    // predicate says no to it.
    return await canonicalizeDeckAssets(
      deck,
      refs => canonicalizeMany(ctx, refs),
      ref => isOwnAssetRef(ctx, ref)
    );
  } catch (error) {
    console.warn(
      '[slideContent] Could not canonicalize deck asset refs on save:',
      error instanceof Error ? error.message : error
    );
    try {
      return await canonicalizeDeckAssets(
        deck,
        async refs => new Map(refs.map(ref => [ref, canonicalizeRefWithoutLookup(ctx, ref)])),
        ref => isOwnAssetRef(ctx, ref)
      );
    } catch (fallbackError) {
      console.warn(
        '[slideContent] Could not canonicalize media refs on save either:',
        fallbackError instanceof Error ? fallbackError.message : fallbackError
      );
      // Last resort, at the text level: a signed media URL is never committed.
      // If even this cannot be done, the save is refused rather than storing
      // expiring signatures.
      try {
        return JSON.parse(stripSignedMediaUrls(ctx, JSON.stringify(deck))) as DeckJson;
      } catch {
        throw new Error('This deck could not be saved. Try again.');
      }
    }
  }
}

/** A deck as it is about to be committed: the PREPARE step of `saveDeck`. */
export interface PreparedDeck {
  /** Canonicalized, runtime attrs stripped — the deck the files below encode. */
  deck: DeckJson;
  deckPath: string;
  htmlPath: string;
  /** deck.json bytes (two-space indent, trailing newline). */
  deckJson: string;
  /** index.html bytes, generated from `deck`. */
  html: string;
}

/**
 * PREPARE: the kind gate, `canonicalizeDeckForSave`, `stripDeckRuntimeAttrs`,
 * `generateDeckHtml` and deck.json serialization. No reads of the repo beyond
 * what canonicalization needs, no write. Split out of `saveDeck` so the
 * live-editing checkpoint worker (which commits through git) writes exactly
 * the bytes a save would have.
 */
export async function prepareDeckForSave(
  slide: SlideContentTarget,
  deck: DeckJson,
  { themeUrls }: { themeUrls?: DeckThemeUrls } = {}
): Promise<PreparedDeck> {
  // The kind gate, before the repo context and before a single byte is
  // serialized. A FILE slide's folder holds the uploaded document and a LINK
  // slide's folder holds nothing at all; writing `deck.json` and `index.html`
  // into either would not just be wrong, it would make the slide LOOK like a
  // deck to every path that keys off those two files — the thumbnail task, the
  // search index, the class site. Every writer passes through here (the
  // editor, MCP `deck_apply`, the merge and ops save paths, the importer, the
  // checkpoint worker), so it is the only place the refusal has to exist.
  assertDeckSlide(slide, 'Saving deck content');

  // Resolved here (and thrown here) for the same ordering `saveDeck` always
  // had: a target with no git org fails before anything is canonicalized.
  resolveSlideRepoContext(slide);
  const deckPath = `${slide.content_path}/deck.json`;
  const htmlPath = `${slide.content_path}/index.html`;

  // Before anything is serialized: a signed delivery URL must not reach
  // deck.json. It would freeze one viewer's tier and one expiring signature
  // into the deck, and stop the reference following its file.
  deck = await canonicalizeDeckForSave(slide, deck);
  // Same reasoning, the other half of the boundary: Reveal's runtime paint
  // never reaches a commit, whatever the caller handed us (issue #361). Both
  // the deck.json body and the regenerated index.html below come from this.
  deck = stripDeckRuntimeAttrs(deck);

  const html = generateDeckHtml(deck, { title: slide.title, themeUrls, includeNotes: true });
  const deckJson = JSON.stringify(deck, null, 2) + '\n';
  return { deck, deckPath, htmlPath, deckJson, html };
}

/**
 * Save a deck: conflict check (§3 2×2 table) → generateDeckHtml → ONE atomic
 * uploadBatch commit (deck.json + index.html on main; deck.json only on
 * preview branches) → bump slide.updated_at (main writes only).
 *
 * Conflict table (branches on shaSource — the file the paired read's sha came from):
 *
 *   | shaSource     | deck.json state            | index.html check     | result |
 *   |---------------|----------------------------|----------------------|--------|
 *   | 'deck'        | exists, sha matches        | —                    | proceed|
 *   | 'deck'        | exists, sha differs        | —                    | 409    |
 *   | 'deck'        | missing (deleted)          | —                    | 409    |
 *   | 'legacy_html' | now exists (materialized)  | —                    | 409    |
 *   | 'legacy_html' | still absent               | sha matches          | proceed|
 *   | 'legacy_html' | still absent               | sha differs/missing  | 409    |
 *
 * Every check uses getMeta(skipCache: true) — caches are per-process and
 * cross-instance invalidation does not exist, so skipCache is REQUIRED.
 *
 * CAS note: the pre-check above gives fast, readable 409s, but the real
 * guarantee is uploadBatch's `verifyBaseTree` hook — the expected sha is
 * re-verified against EVERY retry attempt's base commit inside the git
 * operation, so a concurrent commit (including one landing during an internal
 * not-a-fast-forward retry) always surfaces as a DeckConflictError instead of
 * being clobbered. Batch writes are a true compare-and-swap.
 *
 * @throws {DeckConflictError} on any conflict row above (status 409).
 */
export async function saveDeck({
  slide,
  deck,
  expectedSha,
  shaSource = 'deck',
  message,
  branch,
  themeUrls,
  onCommitted,
}: SaveDeckArgs): Promise<SaveDeckResult> {
  // PREPARE — the kind gate, canonicalization, the runtime-attr strip and
  // the generated index.html (see `prepareDeckForSave`).
  const prepared = await prepareDeckForSave(slide, deck, { themeUrls });
  const { gitOrganization, repo } = resolveSlideRepoContext(slide);
  const { deckPath, htmlPath, deckJson, html } = prepared;

  const isPreviewBranch = branch != null && branch.startsWith(PREVIEW_BRANCH_PREFIX);
  // ASSUMED `main`, where `uploadPageAsset` ASKS — and the asymmetry is
  // deliberate, not an oversight.
  //
  // `resolveContentBranch` is an uncached GitHub call. An upload pays it gladly:
  // it happens when a teacher drops a file into the editor, which is rare. A
  // deck save is the editor's hot path, and putting a default-branch lookup in
  // front of every one of them spends the org installation's shared limit on a
  // question whose answer has not changed since the repo was created — classmoji
  // creates content repos on `main`.
  //
  // The gap this leaves is a content repo imported from an older org that is on
  // `master`: deck saves there fail on a missing ref, exactly as they did before
  // this layer existed. Worth fixing WITH a cache rather than with a call per
  // save — tracked, not done here.
  const targetBranch = branch ?? 'main';
  // Ref for conflict checks: the branch being written (main when absent) —
  // §3b: expected_sha refers to the file on the branch being written.
  const checkRef = branch;

  // Conflict check — immediately before the batch call (see CAS note above).
  if (expectedSha) {
    if (shaSource === 'deck') {
      const deckMeta = await ContentService.getMeta({
        gitOrganization,
        repo,
        path: deckPath,
        ref: checkRef,
        skipCache: true,
      });
      if (!deckMeta) {
        // Deleted out-of-band: deleted = changed.
        throw new DeckConflictError('deck.json no longer exists — re-read the deck before saving');
      }
      if (deckMeta.sha !== expectedSha) {
        throw new DeckConflictError('Deck changed since it was read — re-read before saving');
      }
    } else {
      const deckMeta = await ContentService.getMeta({
        gitOrganization,
        repo,
        path: deckPath,
        ref: checkRef,
        skipCache: true,
      });
      if (deckMeta) {
        // deck.json materialized between the legacy read and this save.
        throw new DeckConflictError(
          'deck.json was created since this deck was read — re-read before saving'
        );
      }
      const htmlMeta = await ContentService.getMeta({
        gitOrganization,
        repo,
        path: htmlPath,
        ref: checkRef,
        skipCache: true,
      });
      if (!htmlMeta || htmlMeta.sha !== expectedSha) {
        throw new DeckConflictError('Slide HTML changed since it was read — re-read before saving');
      }
    }
  }

  // ONE atomic commit. Preview branches carry source files only (§3b):
  // index.html is never committed to a preview branch.
  const files = isPreviewBranch
    ? [{ path: deckPath, content: deckJson, encoding: 'utf-8' as const }]
    : [
        { path: deckPath, content: deckJson, encoding: 'utf-8' as const },
        { path: htmlPath, content: html, encoding: 'utf-8' as const },
      ];

  const result = await ContentService.uploadBatch({
    gitOrganization,
    repo,
    files,
    branch: targetBranch,
    message,
    // Main writes prime the response cache so a same-process read right after
    // the save (editor reload, MCP re-read) sees the new content despite
    // GitHub's Contents-API replication lag.
    primeCache: !isPreviewBranch,
    // True CAS: re-verify the expected sha against EVERY retry attempt's base
    // commit, so a ref race can never retry past (and clobber) a concurrent
    // save. Mirrors the pre-check's 2×2 table rows for the sha we hold.
    verifyBaseTree: expectedSha
      ? async ({ getFileSha }) => {
          if (shaSource === 'deck') {
            const current = await getFileSha(deckPath);
            if (current !== expectedSha) {
              throw new DeckConflictError('Deck changed since it was read — re-read before saving');
            }
          } else {
            const [currentDeck, currentHtml] = await Promise.all([
              getFileSha(deckPath),
              getFileSha(htmlPath),
            ]);
            if (currentDeck !== null) {
              throw new DeckConflictError(
                'deck.json was created since this deck was read — re-read before saving'
              );
            }
            if (currentHtml !== expectedSha) {
              throw new DeckConflictError(
                'Slide HTML changed since it was read — re-read before saving'
              );
            }
          }
        }
      : undefined,
  });

  const newDeckSha = result.files.find(f => f.path === deckPath)?.sha;
  if (!newDeckSha) {
    throw new Error('uploadBatch did not return a sha for deck.json');
  }
  onCommitted?.({ sha: newDeckSha, commit: result.commit });

  // Write-through: the map learns this commit's shas NOW rather than when the
  // push webhook arrives, which is what makes `/present` fresh the instant a
  // save returns. The read side signs whatever sha the map holds, so a row that
  // is one save behind IS the previous deck on screen — the exact bug this
  // whole path exists to close.
  //
  // Main writes only. A preview branch is not in the map, and recording its
  // shas would point every reader at unpublished content.
  if (!isPreviewBranch) {
    await recordDeckCommit(slide, result.files, files);
  }

  return { sha: newDeckSha, commit: result.commit, html };
}

/**
 * RECORD: everything `saveDeck` does after a main-branch commit — the asset
 * map rows, cache warm, thumbnail and search index (`recordDeckFiles`), then
 * the `updated_at` bump. Exported for the live-editing checkpoint worker,
 * which commits through git and runs this after its push. Main writes only;
 * a preview-branch commit changes nothing students or the live viewer can see.
 */
export async function recordDeckCommit(
  slide: SlideContentTarget,
  committed: Array<{ path: string; sha: string }>,
  written: Array<{ path: string; content: string }>,
  options: RecordTailOptions = {}
): Promise<void> {
  await recordDeckFiles(slide, committed, written, options);

  if (slide.id) {
    await getPrisma().slide.update({
      where: { id: slide.id },
      data: { updated_at: new Date() },
    });
  }
}

/**
 * Put a just-committed deck's files into the asset map.
 *
 * Never throws — `recordContentAssets` swallows its own failures, and this adds
 * the one branch it cannot: a target assembled without the classroom join (the
 * importer's synthetic target) has nothing to key a row on. Such a save is
 * still committed; the map picks it up on the next sync. `createSlide` DOES
 * reach here — it passes the whole classroom row.
 *
 * Sizes come from the bytes that were actually committed, which this caller
 * still has in hand. Guessing one would be worse than omitting it: the map's
 * size column is written by tree syncs that measured it, and an invented value
 * would overwrite a measured one.
 */
interface RecordTailOptions {
  /**
   * Wait for the warm, thumbnail enqueue and index before returning (still
   * never throws). For callers whose process may stop the moment they return
   * — a Trigger.dev run — where a fire-and-forget tail would be dropped.
   */
  awaitTail?: boolean;
}

async function recordDeckFiles(
  slide: SlideContentTarget,
  committed: Array<{ path: string; sha: string }>,
  written: Array<{ path: string; content: string }>,
  { awaitTail = false }: RecordTailOptions = {}
): Promise<void> {
  const classroomId = slide.classroom?.id;
  if (!classroomId) return;

  const bytes = new Map(written.map(file => [file.path, Buffer.byteLength(file.content)]));
  await recordContentAssets(
    classroomId,
    committed.map(file => ({
      path: file.path,
      sha: file.sha,
      ...(bytes.has(file.path) ? { size: bytes.get(file.path) } : {}),
    }))
  );

  // Pull the two files this commit produced through the Worker, so the reader
  // who opens `/present` a second from now hits R2 instead of paying the cold
  // origin pull. Not awaited — the save is finished, and a cache fill is not
  // allowed to hold it open or to fail it. AFTER the rows above, because the
  // warm looks each sha up in the map.
  const tail: Promise<unknown>[] = [];
  const ctx = deckWarmContext(slide);
  if (ctx)
    tail.push(
      warmContentText(
        ctx,
        committed.map(file => file.path)
      )
    );

  // And ask for a fresh picture of slide one. Same contract as the warm above,
  // for the same reasons: after the rows (the render reads the map to decide
  // whether the deck has moved since the last screenshot), never awaited, and
  // unable to fail the save whatever Trigger.dev is doing.
  //
  // Deliberately NOT gated on `deckWarmContext`: that context exists to mint a
  // signed URL and refuses a classroom the delivery layer does not serve. A
  // thumbnail is committed into the content repo either way and is fetched
  // through the legacy proxy for those classrooms, so gating it on the delivery
  // switch would leave exactly the gate-off classrooms without cards.
  //
  // Only main-branch writes reach here — `saveDeck` skips `recordDeckFiles`
  // entirely for a preview branch — so no screenshot is ever taken of content
  // nobody has published.
  tail.push(enqueueDeckThumbnail(slide.id, classroomId));

  // And feed the search index, from the artifact this commit just wrote.
  //
  // `index.html` rather than `deck.json`: the artifact is what a reader sees,
  // it is regenerated from the deck on every save, and indexing both would put
  // one deck in the corpus twice. Ungated for the same reason as the thumbnail
  // above — the delivery switch decides how bytes are SERVED and has nothing to
  // say about whether a deck is searchable.
  //
  // Only main-branch writes reach here, so no unaccepted preview is ever
  // indexed. Never awaited; `indexOneFile` never rejects.
  const htmlPath = `${slide.content_path}/index.html`;
  const htmlSha = committed.find(file => file.path === htmlPath)?.sha;
  const htmlBody = written.find(file => file.path === htmlPath)?.content;
  if (slide.id && htmlSha && htmlBody !== undefined) {
    tail.push(
      indexOneFile({
        classroomId,
        path: htmlPath,
        sha: htmlSha,
        body: htmlBody,
        docHint: { kind: 'slide', id: slide.id, title: slide.title },
      })
    );
  }

  const settled = Promise.allSettled(tail);
  if (awaitTail) await settled;
}

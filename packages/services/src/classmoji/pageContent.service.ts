import { createHash } from 'node:crypto';
import { z } from 'zod';
import getPrisma from '@classmoji/database';
import { collectBlockAssetRefs, hasTermStyles, mapBlockAssetRefs } from '@classmoji/utils';
import {
  capArray,
  capElements,
  capKeys,
  MAX_OPS_PAYLOAD_ELEMENTS,
} from '@classmoji/utils/input-caps';
import { ContentService } from '../content/ContentService.ts';
import {
  NO_SERVICE_AUDIT,
  logAuditMiss,
  recordForActor,
  type ActorAuditRow,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
import { auditResolutions } from './auditLabel.ts';
import { recordContentAsset, resolveContentBranch } from './contentAssets.service.ts';
import { extractOwnRepoPath } from './contentRefs.ts';
import {
  canonicalizeAssetRef,
  canonicalizeMany,
  fetchContentText,
  mappedAssetsBySha,
  parseMediaRef,
  parseMissingUrl,
  resolveAssetUrl,
  signBlobUrlForClassroom,
  textReadBudget,
  uploadFileTypes,
  warmContentText,
  type ResolveContext,
  type WarmContext,
} from './contentDelivery.service.ts';
import { assertRepoTarget, type CapabilityClassroom } from '../media/uploadCapability.ts';
import { lookupReadyMedia } from '../media/mediaLookup.ts';
import { indexOneFile } from './contentIndex.service.ts';
import {
  assertTermMarksAddable,
  PageTermNotInClassroomError,
  recordTermUsesFromContent,
} from './lexicon.service.ts';
import { parseBlocksStrict as parseStoredBlocks } from './pageContentJson.ts';
import {
  dedupeMergedTreeIds,
  indexResolutions,
  mergeIdSequence3,
  PreviewResolutionError,
  type MergeChoice,
  type MergeResolution,
} from '../content/merge3.ts';

export { PreviewResolutionError } from '../content/merge3.ts';
export type { MergeChoice, MergeResolution } from '../content/merge3.ts';

/**
 * Page Content Service
 *
 * Owns page content stored in the per-classroom content repo:
 * `pages/<slug>/content.json` (BlockNote JSON, wrapper format
 * `{ blocks, coverImage? }`) with `index.html` as the legacy fallback.
 *
 * Extracted from apps/pages' content.server.ts (Phase 1 of the content-tools
 * plan) so apps/pages routes and the MCP content tools share one read/write
 * path. Deliberately framework-free: no React, no editor schema — the
 * HTML→BlockNote migration (which needs the editor schema) stays app-local
 * in apps/pages.
 */

// ─── Types ───────────────────────────────────────────────────────────────────

export interface PageCoverImage {
  url: string;
  position: number;
}

/** Minimal page shape needed to locate its content repo. */
export interface PageWithContentRepo {
  title: string;
  content_path: string;
  classroom: {
    /** Stored content repo name — never re-derived from org + namespace. */
    content_repo: string;
    /** This classroom's content-delivery switch (see contentDelivery.service). */
    content_delivery_enabled?: boolean;
    git_organization?: {
      provider: string;
      login: string;
      [key: string]: unknown;
    } | null;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface PageContentResult {
  format: 'json' | 'html' | 'none';
  /** BlockNote blocks array for 'json'; raw HTML string for 'html'; null for 'none'. */
  blocks: unknown;
  coverImage: PageCoverImage | null;
  /** Git blob sha of the file the content came from (null when format is 'none'). */
  sha: string | null;
}

/** A BlockNote-shaped block node (loosely typed — the service treats content as opaque). */
interface BlockNode {
  id?: string;
  children?: BlockNode[];
  [key: string]: unknown;
}

/** Singleton preview branch per page: `preview/<content_path>`. */
export const PAGE_PREVIEW_BRANCH_PREFIX = 'preview/';

// ─── Repo resolution ─────────────────────────────────────────────────────────

function contentRepoFor(page: PageWithContentRepo) {
  const gitOrganization = page.classroom.git_organization;
  if (!gitOrganization?.login) {
    throw new Error('Git organization not configured');
  }
  if (!page.classroom.content_repo) {
    throw new Error('Classroom content repo not configured');
  }
  return { gitOrganization, repo: page.classroom.content_repo };
}

// ─── Load / save ─────────────────────────────────────────────────────────────

/**
 * One read of one content file, with ABSENT and UNREADABLE kept apart.
 *
 * `ContentService.getContent` answers null for a 404 and THROWS for everything
 * else — a 5xx, a secondary rate limit, a network error, a revoked
 * installation. Folding those two into one answer is what made `format: 'none'`
 * ambiguous, and 'none' is the cue every writer takes to create the file: it
 * starts from a blank document and, having no sha, commits it with no
 * optimistic lock.
 *
 * So the log line stays exactly where it was and the error keeps going. Only a
 * 404 — a null — may be read as absence.
 *
 * `caller` is in the log prefix rather than hard-coded because the save path's
 * cover re-read wants the same rule (see `savePageContent`), and a failure
 * there filed under `loadPageContent` would send whoever reads the log to the
 * wrong function.
 */
async function readContentFile({
  gitOrganization,
  repo,
  path,
  ref,
  skipCache,
  caller,
  label,
}: {
  gitOrganization: NonNullable<PageWithContentRepo['classroom']['git_organization']>;
  repo: string;
  path: string;
  ref?: string;
  skipCache: boolean;
  caller: 'loadPageContent' | 'savePageContent';
  label: string;
}): Promise<{ content: string; sha: string } | null> {
  try {
    return await ContentService.getContent({
      gitOrganization,
      repo,
      path,
      ...(ref ? { ref } : {}),
      skipCache,
    });
  } catch (err) {
    console.error(`[pageContent.${caller}] ${label} fetch failed for ${repo}/${path}:`, err);
    throw err;
  }
}

/**
 * A `content.json` that exists but cannot be read as JSON. An error, never a
 * legacy page: reading a converted page as legacy HTML would take its live
 * editor away (collab refuses legacy pages) and show its readers an empty page.
 * `code` is a caller error the MCP registry reports as `invalid_params`.
 */
export class PageContentFormatError extends Error {
  readonly status = 500;
  readonly code = 'PAGE_CONTENT_UNREADABLE';
  readonly path: string;
  readonly sha: string;
  constructor(path: string, sha: string, options?: { cause?: unknown }) {
    super(`This page's saved content (${path}) can't be read: it is not valid JSON.`, options);
    this.name = 'PageContentFormatError';
    this.path = path;
    this.sha = sha;
  }
}

/**
 * A save refused because a lexicon term mark it adds names no term of the
 * page's own classroom (the lexicon service's rule, `assertTermMarksAddable`).
 * Re-exported here, beside the saves that throw it.
 */
export { PageTermNotInClassroomError };

/**
 * The classroom id of a page row: its `classroom_id`, else its classroom's
 * `id` (every caller passes the stored row with its classroom).
 */
const pageClassroomId = (page: PageWithContentRepo): unknown =>
  (page as { classroom_id?: unknown }).classroom_id ?? (page.classroom as { id?: unknown }).id;

/**
 * Throw `PageTermNotInClassroomError` when `incoming` adds a term mark (one
 * the stored document `held` does not hold) that is not a term of `page`'s
 * own classroom. Marks `held` holds pass, whatever they name.
 */
function assertTermMarksForPage(
  page: PageWithContentRepo,
  incoming: unknown,
  held: unknown
): Promise<void> {
  return assertTermMarksAddable({ classroomId: pageClassroomId(page), incoming, held });
}

/**
 * The 409 `ContentService.put` answers a write whose precondition no longer
 * holds, with its messages: the file at `path` moved or was deleted since
 * `expectedSha` was read, or a create-only write finds one.
 */
function staleSaveConflict(
  path: string,
  stored: unknown,
  createOnly: boolean
): Error & { status: 409 } {
  const message = createOnly
    ? `File already exists: ${path} (create-only write refused)`
    : stored
      ? 'File was modified by someone else'
      : 'File was deleted since it was read';
  return Object.assign(new Error(message), { status: 409 as const });
}

/**
 * Load page content from the content repo.
 * Tries `content.json` first (BlockNote — `{ blocks, coverImage? }` wrapper or
 * legacy bare blocks array), falls back to `index.html` (legacy HTML) ONLY when
 * `content.json` does not exist. One that exists but does not parse throws
 * `PageContentFormatError`.
 *
 * `format: 'none'` means BOTH files are absent — a 404 from each read — and
 * nothing else. Any other read failure REJECTS (see `readContentFile`). A
 * caller that would rather render something than fail catches at its own call
 * site, where it knows whether it is about to write.
 *
 * @param page - Page with classroom.git_organization
 * @param options.skipCache - Bypass the 60s ContentService cache (sha-bearing
 *   reads that will be used as expectedSha MUST pass true).
 * @param options.ref - Git ref (branch/sha) to read from — e.g. the page's
 *   preview branch. Ref-bearing reads always bypass the cache.
 * @param options.viaWorker - Read by SHA through the delivery layer
 *   (`fetchContentText`) rather than straight from GitHub. For RENDER reads: a
 *   save is visible the moment it returns, and a page view costs no GitHub call
 *   at all. Ignored when `ref` is set — a preview branch has no map rows to
 *   sign against, which is also why the editor's own load leaves this off.
 */
export async function loadPageContent(
  page: PageWithContentRepo,
  {
    skipCache = false,
    ref,
    viaWorker = false,
  }: { skipCache?: boolean; ref?: string; viaWorker?: boolean } = {}
): Promise<PageContentResult> {
  const { gitOrganization, repo } = contentRepoFor(page);

  if (viaWorker && !ref) {
    const viaMap = await loadPageContentViaWorker(page);
    if (viaMap) return viaMap;
  }

  // Try JSON first (BlockNote format)
  const jsonResult = await readContentFile({
    gitOrganization,
    repo,
    path: `${page.content_path}/content.json`,
    ref,
    skipCache,
    caller: 'loadPageContent',
    label: 'JSON',
  });

  // The file exists (null is a 404): it is the page, parsed or not.
  if (jsonResult) {
    const jsonPath = `${page.content_path}/content.json`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonResult.content);
    } catch (err) {
      // Never the HTML probe: a page that has content.json is not legacy, and
      // reading it as legacy would take its editor away. An error instead.
      console.error(
        `[pageContent.loadPageContent] JSON parse failed for ${repo}/${jsonPath}:`,
        err
      );
      throw new PageContentFormatError(jsonPath, jsonResult.sha, { cause: err });
    }

    // New format: { blocks, coverImage? } wrapper
    if (
      parsed &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as { blocks?: unknown }).blocks)
    ) {
      const wrapper = parsed as { blocks: unknown[]; coverImage?: unknown };
      return {
        format: 'json',
        blocks: wrapper.blocks,
        coverImage: (wrapper.coverImage as never) || null,
        sha: jsonResult.sha,
      };
    }

    // Old format: bare blocks array
    return {
      format: 'json',
      blocks: parsed as never,
      coverImage: null,
      sha: jsonResult.sha,
    };
  }

  // Fallback: HTML (legacy format), only when content.json does not exist.
  const htmlResult = await readContentFile({
    gitOrganization,
    repo,
    path: `${page.content_path}/index.html`,
    ref,
    skipCache,
    caller: 'loadPageContent',
    label: 'HTML',
  });

  if (htmlResult?.content) {
    return {
      format: 'html',
      blocks: htmlResult.content,
      coverImage: null,
      sha: htmlResult.sha,
    };
  }

  return { format: 'none', blocks: null, coverImage: null, sha: null };
}

/**
 * The map-first form of the load above: same precedence, same shapes.
 *
 * Null means "the delivery layer had nothing to say" — the classroom is not
 * opted in, the deployment cannot sign, or the map has no row for either file.
 * The caller then runs its ordinary GitHub read, so this is purely an
 * accelerator that can never be the reason a page fails to load. It is not the
 * reason one reads as EMPTY either: every failure in here is a miss rather than
 * an answer, and the GitHub read behind it is the one that tells a page with no
 * content file from a content file that could not be read.
 *
 * `workerOnly`, and it matters: `fetchContentText` would otherwise run its own
 * API-then-CDN fallback, and the caller's GitHub read is sitting right behind
 * this call — so every map miss would pay TWO contents-API reads and a CDN
 * fetch to answer one page. The caller's read is also the better of the two:
 * it carries the full `gitOrganization` record, where the fallback can only
 * pass a login and re-resolve it as GitHub.
 */
async function loadPageContentViaWorker(
  page: PageWithContentRepo
): Promise<PageContentResult | null> {
  const ctx = pageResolveContext(page);
  if (!ctx) return null;

  // One circuit for both probes: if the Worker is unreachable, the second probe
  // must not pay the timeout again to learn the same thing.
  const budget = textReadBudget();
  const opts = { label: 'page', fallback: 'none', budget } as const;
  const json = await fetchContentText(ctx, `${page.content_path}/content.json`, opts);
  if (json) {
    try {
      const parsed = JSON.parse(json.text);
      // Two stored shapes: the `{ blocks, coverImage? }` wrapper, and a bare
      // blocks array from before the wrapper existed.
      if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.blocks)) {
        return {
          format: 'json',
          blocks: parsed.blocks,
          coverImage: parsed.coverImage || null,
          sha: json.sha,
        };
      }
      return { format: 'json', blocks: parsed, coverImage: null, sha: json.sha };
    } catch {
      // Unparsed: a miss, never the HTML probe (a page with content.json is
      // not legacy). The caller's own read decides, and refuses a bad file.
      return null;
    }
  }

  const html = await fetchContentText(ctx, `${page.content_path}/index.html`, opts);
  if (html) return { format: 'html', blocks: html.text, coverImage: null, sha: html.sha };

  return null;
}

// ─── Canonicalize on save ────────────────────────────────────────────────────

/**
 * A signed URL must never reach `content.json`. This is where that is enforced.
 *
 * The pages app already canonicalizes in its route layer, and that is the right
 * place for it — it is closest to the browser that handed the URL back. But it
 * is not the only door into a save any more: `page_content_apply` reaches
 * `savePageContentFromOps` straight from MCP, an import writes through
 * `savePageContent`, and any future caller gets no route layer at all. A
 * backstop in the service is what makes the invariant a property of the WRITE
 * rather than a property of one caller.
 *
 * Applying it twice is a no-op by construction: the second pass sees repo paths,
 * `parseContentUrl` declines them, and they come back unchanged. That is what
 * lets the route keep its own pass without either of them having to know about
 * the other.
 *
 * The tier is `edit` and it does not matter, and neither does the key version
 * this defaults to 0: canonicalization only ever REMOVES a signature and never
 * mints one, so nothing in the context except the classroom id is read. A
 * caller that MINTS one wants `pageWarmContext`, which will not default what it
 * is about to sign with.
 */
function pageResolveContext(page: PageWithContentRepo): ResolveContext | null {
  const classroom = page.classroom as {
    id?: unknown;
    content_key_version?: unknown;
    content_delivery_enabled?: unknown;
    content_repo?: unknown;
  };
  const login = page.classroom.git_organization?.login;
  if (typeof classroom.id !== 'string' || !login || typeof classroom.content_repo !== 'string') {
    return null;
  }
  return {
    classroom: {
      id: classroom.id,
      content_key_version:
        typeof classroom.content_key_version === 'number' ? classroom.content_key_version : 0,
      content_repo: classroom.content_repo,
      content_delivery_enabled: classroom.content_delivery_enabled === true,
      git_organization: { login },
    },
    tier: 'edit',
  };
}

/**
 * The classroom context a page's WARM signs with, or null.
 *
 * Strict where `pageResolveContext` defaults, and for one reason: a warm MINTS
 * a signature and `content_key_version` goes into it, so warming at a version
 * the readers are not using fills a cache entry nobody will ever ask for. It
 * would log a 200 and change nothing, invisibly. A missing version therefore
 * means no warm rather than a warm at version 0.
 *
 * The `unknown` casts are this file's existing shape — `PageWithContentRepo`
 * types the classroom loosely — so the checks below are what stand in for the
 * compiler here. `WarmContext` requiring both fields is what makes them
 * unavoidable: neither can be quietly defaulted on the way in.
 */
function pageWarmContext(page: PageWithContentRepo): WarmContext | null {
  const classroom = page.classroom as {
    id?: unknown;
    content_key_version?: unknown;
    content_delivery_enabled?: unknown;
  };
  if (typeof classroom.id !== 'string') return null;
  if (typeof classroom.content_key_version !== 'number') return null;
  return {
    classroom: {
      id: classroom.id,
      content_key_version: classroom.content_key_version,
      // `=== true`, as on the read path: "the caller did not say" reads as off.
      content_delivery_enabled: classroom.content_delivery_enabled === true,
    },
  };
}

/**
 * Replace every signed URL of ours in a block tree with the path behind it.
 *
 * Returns the input by identity when there is nothing to change, so a document
 * with no assets — the common case — costs one tree walk and no allocation.
 * A failure here is swallowed: the asset map lives in Postgres, and a database
 * hiccup must not turn a save into a lost edit. The worst case is the state we
 * were already in before this existed.
 */
async function canonicalizePageBlocks<T>(page: PageWithContentRepo, blocks: T): Promise<T> {
  const ctx = pageResolveContext(page);
  if (!ctx) return blocks;

  const refs = [...new Set(collectBlockAssetRefs(blocks))];
  if (refs.length === 0) return blocks;

  try {
    const canonical = await canonicalizeMany(ctx, refs);
    return mapBlockAssetRefs(blocks, ref => canonical.get(ref) ?? ref);
  } catch (error) {
    console.warn(
      '[pageContent] Could not canonicalize asset refs on save:',
      error instanceof Error ? error.message : error
    );
    return blocks;
  }
}

/** The same pass over the cover image, which lives beside the blocks, not in them. */
async function canonicalizePageCover(
  page: PageWithContentRepo,
  cover: PageCoverImage | null | undefined
): Promise<PageCoverImage | null | undefined> {
  const ctx = pageResolveContext(page);
  if (!ctx || !cover?.url) return cover;

  try {
    const canonical = await canonicalizeMany(ctx, [cover.url]);
    const url = canonical.get(cover.url) ?? cover.url;
    return url === cover.url ? cover : { ...cover, url };
  } catch (error) {
    console.warn(
      '[pageContent] Could not canonicalize the cover image on save:',
      error instanceof Error ? error.message : error
    );
    return cover;
  }
}

/**
 * A page's `content.json` as it is about to be committed: the PREPARE step of
 * `savePageContent`, split out so the live-editing checkpoint worker (which
 * commits through git, not the Contents API) writes exactly the bytes a save
 * would have.
 */
export interface PreparedPageContent {
  /** `<content_path>/content.json`. */
  path: string;
  /** The serialized wrapper — the exact bytes to commit. */
  content: string;
  /** The cover as stored: canonicalized, or re-read when the caller omitted it. */
  coverImage: PageCoverImage | null;
}

/**
 * PREPARE: canonicalize asset refs (blocks and cover), re-read the existing
 * cover when `coverImage` is omitted, `normalizeBlockStructure`, serialize.
 * No write. See `savePageContent` for the rules each step enforces.
 *
 * @param options.coverImage - `undefined` re-reads the stored cover (on
 *   `branch` when given); `null` removes it; a value replaces it.
 * @param options.branch - Branch the cover re-read reads from.
 */
export async function preparePageContent(
  page: PageWithContentRepo,
  blocks: unknown,
  { coverImage, branch }: { coverImage?: PageCoverImage | null; branch?: string } = {}
): Promise<PreparedPageContent> {
  const { gitOrganization, repo } = contentRepoFor(page);
  const path = `${page.content_path}/content.json`;

  // The backstop, before anything is serialized. A signed URL in here would be
  // frozen into the document — one viewer's tier, one expiring signature, and a
  // reference that stops following its file.
  blocks = await canonicalizePageBlocks(page, blocks);
  coverImage = await canonicalizePageCover(page, coverImage);

  // When coverImage isn't explicitly provided, read the existing JSON to
  // preserve it (fresh read — a stale cached coverImage must not resurrect).
  //
  // A read that FAILS stops the save. A 404 means there is no file to preserve
  // a cover from, so the wrapper is simply written without the key; anything
  // else says nothing about whether this page has a cover, and the wrapper
  // below omits the key when `coverImage` is undefined — so continuing on a
  // blip would drop a live cover on a guess. Same rule as the load path, where
  // only a 404 counts as absence.
  //
  // A file we cannot PARSE is the deliberate exception: it has no cover we can
  // preserve, and the save proceeds, so a caller that rewrites the whole page
  // (an agent's replace_all, a script) repairs it. The editors cannot get here
  // for such a page: `loadPageContent` throws `PageContentFormatError` for it,
  // so the page's loaders fail before an editor is handed one. The cover goes
  // with the file it was stored in, and the line below records why.
  //
  // A caller that genuinely wants this file rewritten regardless passes
  // `coverImage` explicitly (`null` to remove it), which skips the re-read —
  // that is what the merge paths and `savePageCoverImage` already do.
  if (coverImage === undefined) {
    const existing = await readContentFile({
      gitOrganization,
      repo,
      path,
      ...(branch ? { ref: branch } : {}),
      skipCache: true,
      caller: 'savePageContent',
      label: 'cover re-read',
    });
    if (existing?.content) {
      try {
        const parsed: unknown = JSON.parse(existing.content);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const existingCover = (parsed as { coverImage?: PageCoverImage }).coverImage;
          if (existingCover) coverImage = existingCover;
        }
      } catch (err) {
        console.error(
          `[pageContent.savePageContent] cover re-read parse failed for ${repo}/${path}:`,
          err
        );
      }
    }
  }

  // The key is only written when a cover actually exists: `null` (remove) and
  // absence both serialize as no key, matching what pre-merge saves produced —
  // a semantic accept must not sprinkle `"coverImage": null` into documents
  // that never had one. Reads treat a missing key and null identically.
  // Last gate before the bytes hit the repo, so a caller that forgets to
  // normalize still cannot commit an unopenable document. Idempotent, so the
  // paths that already normalized pay only a structural walk.
  //
  // Two writers reach content.json WITHOUT coming through here, and neither is
  // covered by this line: acceptPreview's clean git merge (handled explicitly,
  // see repairMergedContent) and contentImport's byte-for-byte page copy, which
  // never parses the blocks — a broken page in a source classroom still
  // propagates to every classroom that imports it.
  const wrapper: { blocks: unknown; coverImage?: PageCoverImage } = {
    blocks: Array.isArray(blocks) ? normalizeBlockStructure(blocks) : blocks,
  };
  if (coverImage != null) {
    wrapper.coverImage = coverImage;
  }

  return {
    path,
    content: JSON.stringify(wrapper, null, 2),
    // `wrapper.coverImage` is the written truth: canonicalized above, and
    // filled in from the existing file when the caller passed nothing.
    coverImage: wrapper.coverImage ?? null,
  };
}

/**
 * WRITE: commit a prepared `content.json` through the Contents API.
 * Records nothing — see `recordPageFile`.
 */
export async function writePageContent(
  page: PageWithContentRepo,
  prepared: Pick<PreparedPageContent, 'path' | 'content'>,
  {
    expectedSha,
    createOnly,
    message,
    branch,
  }: { expectedSha?: string; createOnly?: boolean; message?: string; branch?: string } = {}
): Promise<{ sha: string; commit: string }> {
  const { gitOrganization, repo } = contentRepoFor(page);
  return ContentService.put({
    gitOrganization,
    repo,
    path: prepared.path,
    content: prepared.content,
    message: message ?? `Update page: ${page.title}`,
    ...(expectedSha ? { expectedSha } : {}),
    ...(createOnly ? { createOnly: true } : {}),
    ...(branch ? { branch } : {}),
  });
}

/**
 * Save BlockNote JSON content to `content.json` (wrapper format
 * `{ blocks, coverImage? }`). Does NOT touch the legacy `index.html`.
 *
 * prepare (`preparePageContent`) → write (`writePageContent`) → record
 * (`recordPageFile`, default branch only).
 *
 * @param page - Page with classroom.git_organization
 * @param blocks - BlockNote document blocks array
 * @param options.coverImage - Cover image metadata; `undefined` (omitted)
 *   preserves the existing coverImage via a fresh re-read, `null` removes it.
 *   A re-read that cannot be MADE rejects rather than writing without the key;
 *   one whose file will not parse proceeds without it — see the re-read in
 *   `preparePageContent`.
 * @param options.expectedSha - Optimistic-lock sha; mismatch → error with
 *   status 409 (ContentService.put's; a document carrying a term mark gets
 *   the same 409 from the read that checks its marks).
 * @param options.createOnly - The caller read NO content.json (a legacy
 *   index.html page, or no content file) and is creating one: a content.json
 *   that exists at write time — created since the read, or one too corrupt to
 *   load — is refused with status 409 instead of overwritten. Exclusive with
 *   `expectedSha`.
 * @param options.message - Commit message (default `Update page: <title>`).
 * @param options.branch - Branch to commit to (default: repo default branch).
 * @returns The new file sha, the commit sha, and the coverImage AS STORED —
 *   canonicalized, and resolved to the existing one when the caller omitted it.
 *   Returned rather than left for the caller to reconstruct because a caller
 *   that echoes its own input describes a document that may not exist: hand it
 *   a signed URL and the store holds a repo path.
 * @throws {PageTermNotInClassroomError} `blocks` adds a lexicon term mark (one
 *   the content.json it replaces, on `branch` when given, does not hold) that
 *   is not a term of the page's classroom, that file being the version the
 *   caller read (a stale save answers 409 first); nothing is written.
 */
export async function savePageContent(
  page: PageWithContentRepo,
  blocks: unknown,
  options: SavePageContentOptions = {}
): Promise<{ sha: string; commit: string; coverImage: PageCoverImage | null }> {
  if (!hasTermStyles(blocks)) return commitPageContent(page, blocks, options);

  // The marks this save adds are the ones the file it replaces does not hold:
  // one fresh read of that file. A 404 holds none; a failed read stops the save.
  const { gitOrganization, repo } = contentRepoFor(page);
  const path = `${page.content_path}/content.json`;
  const stored = await readContentFile({
    gitOrganization,
    repo,
    path,
    ...(options.branch ? { ref: options.branch } : {}),
    skipCache: true,
    caller: 'savePageContent',
    label: 'term marks read',
  });
  // A save built on another version than this one is stale: it answers the
  // write's own 409, which callers route to a merge or CONTENT_CONFLICT, never
  // a term refusal decided against a version the caller did not read. Thrown
  // here rather than left to the write, which would commit a document never
  // checked if the file returned to `expectedSha` in between.
  if (options.expectedSha ? stored?.sha !== options.expectedSha : options.createOnly && stored) {
    throw staleSaveConflict(path, stored, options.createOnly === true);
  }
  await assertTermMarksForPage(page, blocks, stored ? parseBlocksStrict(stored.content) : null);
  return commitPageContent(page, blocks, {
    ...options,
    // The file the cover re-read would fetch: its cover, so it is read once.
    ...(options.coverImage === undefined ? { coverImage: extractCover(stored?.content) } : {}),
  });
}

interface SavePageContentOptions {
  coverImage?: PageCoverImage | null;
  expectedSha?: string;
  createOnly?: boolean;
  message?: string;
  branch?: string;
}

/**
 * `savePageContent` without its term-mark read: for the documents this
 * service builds from what main or the preview branch already holds. The
 * editor save-merge checks its merged document against main before this; a
 * preview accept's merge and the post-merge repair are not checked.
 */
async function commitPageContent(
  page: PageWithContentRepo,
  blocks: unknown,
  { coverImage, expectedSha, createOnly, message, branch }: SavePageContentOptions = {}
): Promise<{ sha: string; commit: string; coverImage: PageCoverImage | null }> {
  const prepared = await preparePageContent(page, blocks, {
    ...(coverImage !== undefined ? { coverImage } : {}),
    ...(branch ? { branch } : {}),
  });
  const result = await writePageContent(page, prepared, {
    ...(expectedSha ? { expectedSha } : {}),
    ...(createOnly ? { createOnly: true } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(branch ? { branch } : {}),
  });

  // Write-through: `content.json` is READ through the map now (see
  // `fetchContentText`), so a row that is one save behind is not a stale cache,
  // it is the previous version of the page on a student's screen. The contents
  // API just told us the new blob sha; recording it here is what makes the save
  // visible the moment it returns, rather than when the push webhook lands.
  //
  // Default branch only. A preview branch is not in the map, and recording its
  // sha would publish an unaccepted draft to every reader.
  //
  // The test is on the PREFIX, not on `branch` being absent, and deliberately
  // so — it matches `saveDeck`'s. No caller passes `branch: 'main'` today, but
  // one that did would otherwise write the default branch and silently lose its
  // map row, which is exactly the stale read this path exists to close.
  if (!branch || !branch.startsWith(PAGE_PREVIEW_BRANCH_PREFIX)) {
    await recordPageFile(page, prepared.path, result.sha, prepared.content);
  }

  return { ...result, coverImage: prepared.coverImage };
}

/**
 * RECORD: put a just-committed page file into the asset map, warm the
 * delivery cache and feed the search index (the tail of `savePageContent`,
 * also run by the live-editing checkpoint worker after its git push).
 *
 * Never throws — `recordContentAsset` swallows its own failures, and this adds
 * the one branch it cannot: a page assembled without its classroom id has
 * nothing to key a row on. The commit still stands; the next sync picks it up.
 */
export async function recordPageFile(
  page: PageWithContentRepo,
  path: string,
  sha: string,
  content?: string,
  {
    awaitTail = false,
  }: {
    /**
     * Wait for the warm and the index before returning (still never throws).
     * For callers whose process may stop the moment they return — a Trigger.dev
     * run — where a fire-and-forget tail would simply be dropped. Saves from a
     * request keep the default and return as soon as the row is written.
     */
    awaitTail?: boolean;
  } = {}
): Promise<void> {
  const classroomId = (page.classroom as { id?: unknown }).id;
  if (typeof classroomId !== 'string') return;
  await recordContentAsset(classroomId, {
    path,
    sha,
    // The real byte length, but only where the writer actually has the bytes.
    // A row is a cache of what the repo holds; handing it a size it does not
    // know would overwrite a good one an earlier sync had measured.
    ...(content === undefined ? {} : { size: Buffer.byteLength(content) }),
  });

  // The page's `updated_at` moves with its content, as a deck's does in
  // `recordDeckCommit`. Without it a live-edited page (its edits reach git only
  // through the checkpoint worker) would keep the date of its last title or
  // status change, and the staff list's "Updated" sort would say nothing about
  // edits. Bound to the classroom and `updateMany`, so a page deleted while a
  // checkpoint was in flight is a no-op rather than a throw.
  const pageId = (page as { id?: unknown }).id;
  if (typeof pageId === 'string') {
    try {
      await getPrisma().page.updateMany({
        where: { id: pageId, classroom_id: classroomId },
        data: { updated_at: new Date() },
      });
    } catch (error) {
      console.warn(
        `[pageContent.recordPageFile] Could not bump updated_at for page ${pageId}:`,
        error instanceof Error ? error.message : String(error)
      );
    }

    // Which lexicon terms the page marks ("Appears on"), from the bytes this
    // save has in hand. Awaited, and it never throws, so it cannot fail the
    // save. Only for the page's content.json: other files mark nothing.
    if (content !== undefined && path.endsWith('/content.json')) {
      await recordTermUsesFromContent({ classroomId, pageId, content });
    }
  }

  // The cold pull, moved off the first reader and onto the save's tail.
  // Deliberately not awaited: a page save must return as soon as the commit and
  // the row are done, and a cache fill that is still running (or has already
  // failed) changes nothing about whether the save succeeded. AFTER the row is
  // written, because the warm reads the sha back out of the map.
  const tail: Promise<unknown>[] = [];
  const ctx = pageWarmContext(page);
  if (ctx) tail.push(warmContentText(ctx, [path]));

  // And feed the search index off the same tail, from the bytes this save
  // already has in hand.
  //
  // Deliberately NOT behind `pageWarmContext`, which refuses a classroom the
  // delivery layer does not serve — `content_delivery_enabled` is on for about
  // seven classrooms, so gating here would leave the index empty for nearly the
  // whole fleet and make the nightly reconcile the only writer. Same reasoning
  // as the thumbnail enqueue in `recordDeckFiles`.
  //
  // Same contract as the warm: after the row (the index re-reads the map's sha
  // to detect a save that overtook it), never awaited, and `indexOneFile` never
  // rejects, so an embedding failure cannot reach the person who hit save.
  //
  // Only when the bytes are actually here. The accept path calls this without
  // them and indexes from the merged file itself.
  if (content !== undefined && typeof pageId === 'string') {
    tail.push(
      indexOneFile({
        classroomId,
        path,
        sha,
        body: content,
        docHint: { kind: 'page', id: pageId, title: page.title },
      })
    );
  }

  const settled = Promise.allSettled(tail);
  if (awaitTail) await settled;
}

/**
 * Upload a binary asset to the page's `assets/` folder.
 * Takes a Buffer — callers converting from a Web API File do the
 * File→Buffer adaptation app-side.
 *
 * ## Why `url` is a repo path — but only when something can read one
 *
 * What goes INTO the document should be the reference — `pages/lab-1/assets/
 * x.png` — because that is the only form that keeps following the file: it
 * survives a re-upload, a cache bust, and a viewer in a different tier.
 * `displayUrl` is the signed URL for showing the image right now, deliberately
 * a separate field so a caller cannot store one by accident.
 *
 * That only holds while the delivery layer is CONFIGURED, because it is the
 * only thing that knows how to turn a bare path back into something a browser
 * can fetch. Unconfigured, there is no read-side translation anywhere — editor,
 * viewer, or class site — so storing a path would make every upload a 404 the
 * moment it is saved. So when nothing can be signed, `url` stays the legacy
 * absolute URL, exactly as it was before this existed. Switching the layer on
 * changes what NEW uploads store; the old absolute URLs keep resolving through
 * case 2 of the resolver.
 *
 * `displayUrl` is signed DIRECTLY from the sha the upload just returned rather
 * than looked up in the asset map, because the push webhook that would put a
 * row there has not fired yet — a map lookup here would reliably miss.
 *
 * Which is also why the row is written HERE. `displayUrl` only covers the
 * editor's own preview; the moment the page is saved and re-rendered, the
 * stored path goes through the map like any other, and a miss there renders as
 * a dangling URL. The upload already has the path, the sha and the size, so the
 * row is recorded from them rather than left to a webhook round trip.
 *
 * @returns `{ url, path, sha, displayUrl }`. `path` is always the repo path and
 *   `sha` the blob sha the commit returned. `displayUrl` is null when the
 *   delivery layer is off, and `url` is then the legacy absolute URL rather
 *   than the path.
 */
export async function uploadPageAsset(
  page: PageWithContentRepo,
  buffer: Buffer,
  filename: string,
  /**
   * `actor`: who the upload's audit row is recorded for (PAGES / UPDATE on the
   * page: `path`, `sha`, `size`), written once the file is committed; `null`
   * writes none. `storedName`: store under this exact name and skip the write
   * when the file is already there (`ContentService.upload`). The agent-upload
   * placement passes one so a retried job does not commit the file twice.
   */
  options: { actor: AuditActor | null; storedName?: string }
): Promise<{
  url: string;
  path: string;
  sha: string;
  displayUrl: string | null;
  audit: ServiceAudit;
}> {
  // The storage router first: a Pro video, or a file over the repository's cap
  // on a classroom with media, belongs in media and is refused here with
  // `MediaRoutingError('USE_MEDIA')` — before a GitHub round trip. Every
  // caller of this function (the page editor, the page cover, MCP
  // `page_asset_upload`) is covered by this one line.
  await assertRepoTarget(page.classroom as unknown as CapabilityClassroom, {
    name: filename,
    size: buffer.length,
  });

  const { gitOrganization, repo } = contentRepoFor(page);

  // Asked, not assumed — the same reason the asset sync asks. A content repo on
  // `master` would otherwise take every upload onto a branch nobody renders
  // from, and the map would then sign URLs for a blob the default branch has
  // never held.
  const branch = await resolveContentBranch(gitOrganization, gitOrganization.login, repo);

  const result = await ContentService.upload({
    gitOrganization,
    repo,
    folder: `${page.content_path}/assets`,
    file: buffer,
    filename,
    branch,
    message: `Upload asset for ${page.title || 'page'}`,
    // Any file type where the delivery layer serves this classroom; the
    // image/PDF allowlist everywhere else.
    fileTypes: uploadFileTypes(page.classroom as unknown as Parameters<typeof uploadFileTypes>[0]),
    ...(options.storedName ? { storedName: options.storedName } : {}),
  });

  const classroomId = (page.classroom as { id?: unknown }).id;
  if (typeof classroomId === 'string') {
    // Never throws, and its failure is not this caller's problem: the file is
    // already in the repo, and the next sync writes the same row.
    await recordContentAsset(classroomId, {
      path: result.path,
      sha: result.sha,
      size: buffer.length,
    });
  }

  const audit = await recordPageAudit(options.actor, page, {
    action: 'UPDATE',
    data: { path: result.path, sha: result.sha, size: buffer.length },
  });

  const displayUrl = await signUploadedAsset(page, result.path, result.sha);

  // No signature means no reader can resolve a bare path — store the legacy URL.
  return {
    url: displayUrl ? result.path : result.url,
    path: result.path,
    sha: result.sha,
    displayUrl,
    audit,
  };
}

/**
 * The audit row of a change this module made to `page`, for `actor` (PAGES,
 * the page's id), through `recordForActor`: after the change, never thrown.
 * A page row without its ids (every caller passes the stored row, so this is
 * a caller's bug) is logged as an `audit_miss` and counted as missed.
 */
async function recordPageAudit(
  actor: AuditActor | null,
  page: PageWithContentRepo,
  row: Pick<ActorAuditRow, 'action' | 'data'>
): Promise<ServiceAudit> {
  if (!actor) return NO_SERVICE_AUDIT;
  const pageId = (page as { id?: unknown }).id;
  const classroomId =
    (page as { classroom_id?: unknown }).classroom_id ?? (page.classroom as { id?: unknown }).id;
  if (typeof pageId !== 'string' || typeof classroomId !== 'string') {
    logAuditMiss('page row without its ids', { tool: actor.tool, action: row.action });
    return { written: 0, missed: 1 };
  }
  return recordForActor(actor, {
    classroomId,
    resourceType: 'PAGES',
    resourceId: pageId,
    ...row,
  });
}

/**
 * The URL a WRITER can actually open one stored page-asset reference at, or null.
 *
 * With the delivery layer on, `content.json` stores a bare repo path — a key
 * into the asset map, not an address. A browser can follow it because the page
 * is rendered through a resolve pass; an API caller holding the stored string
 * has nothing to follow. This mints that pass for a single reference at the
 * `edit` tier, the same tier `uploadPageAsset` hands back for a file it just
 * committed, since only someone who can edit the page ever asks.
 *
 * Null — never a URL that is going to 404 — in all four ways this can fail to
 * produce a real address. The caller needs to tell "here is where to look at
 * it" from "there is nowhere to look at it", and anything else returned here
 * reads as the former while behaving as the latter:
 *
 *   1. The resolver handed the reference back UNCHANGED. That is its answer for
 *      "the layer is off" and for a reference it will not claim (an external
 *      host, or a pinned raw.githubusercontent URL) — and for those the string
 *      may well be absolute, so "does it start with https" is the wrong test.
 *   2. It returned the `/missing/` placeholder, which is a deterministic 404 by
 *      construction: the map has never heard of this reference.
 *   3. Nothing could be signed at all (no context for this classroom).
 *   4. The resolve threw. A cover READ must not fail because of a signing error.
 */
export async function resolvePageAssetUrl(
  page: PageWithContentRepo,
  ref: string
): Promise<string | null> {
  if (!ref) return null;
  // Defence in depth rather than policy: `content_key_version` is `Int
  // @default(0)`, so a page row loaded from Prisma always carries a number.
  // The version goes INTO the signature, so a caller that assembled a page
  // object by hand and left it off should get no URL rather than one minted at
  // a version the readers are not on.
  if (typeof (page.classroom as { content_key_version?: unknown }).content_key_version !== 'number')
    return null;
  const ctx = pageResolveContext(page);
  if (!ctx) return null;

  try {
    const resolved = await resolveAssetUrl(ctx, ref);
    if (resolved === ref) return null;
    if (parseMissingUrl(ctx, resolved) !== null) return null;
    return resolved;
  } catch (error) {
    console.warn(
      '[pageContent] Could not resolve a page asset URL:',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

/**
 * The form a cover reference must be STORED in, or null when it may not be stored.
 *
 * Two jobs, and they belong together because the second depends on the first.
 *
 * Canonicalize: an agent hands back whatever it was shown, and what it was
 * shown is a signed, expiring `display_url`. Freezing one of those into
 * content.json is the exact failure the save-side canonicalization exists to
 * prevent — it pins one viewer's tier and one expiry into the document. This
 * undoes it, and undoes a `/missing/` placeholder the same way.
 *
 * Then require what is left to name ONE file in THIS classroom's content repo,
 * by the plain-path rule in `namesAPlainRepoFile` below — or ONE image in this
 * classroom's media store: a `media://{id}` reference (or a signed media URL,
 * which canonicalizes to one) is accepted only when the id is a READY row of
 * THIS classroom whose kind is IMAGE, looked up with the classroom in the
 * WHERE clause. A video, a deleted object, or another classroom's id is refused
 * exactly like a foreign path. Deliberately stricter
 * than the web editor's cover control, which stores whatever URL it is given: a
 * cover is rendered on the public class site, and an agent acting on text it
 * read somewhere is a great deal easier to point at the wrong host than a
 * person clicking an upload button.
 *
 * Null is "refuse", not "leave it alone" — the one caller turns it into an
 * invalid_params naming `page_asset_upload`.
 */
export async function canonicalizePageCoverRef(
  page: PageWithContentRepo,
  ref: string
): Promise<string | null> {
  const ctx = pageResolveContext(page);
  if (!ctx || !ref) return null;

  let canonical = ref;
  try {
    canonical = await canonicalizeAssetRef(ctx, ref);
  } catch (error) {
    // A lookup failure must not be read as "this reference is fine": the
    // un-canonicalized string could be a signed URL, and storing one is the
    // thing this exists to stop.
    console.warn(
      '[pageContent] Could not canonicalize a cover reference:',
      error instanceof Error ? error.message : error
    );
    return null;
  }

  if (parseMediaRef(canonical) !== null) {
    return (await coverMediaRefAllowed(page, canonical)) ? canonical : null;
  }

  return namesAPlainRepoFile(ctx, canonical) ? canonical : null;
}

/**
 * May this (canonical) reference be stored as the page's cover, as far as MEDIA
 * is concerned?
 *
 * Anything that is not a `media://` reference answers true — this is only the
 * media half of the rule, for a caller (the pages editor's `set-header-image`)
 * that keeps its own policy for repo paths and URLs. A `media://{id}` answers
 * true only when the id is a READY row of THIS classroom whose kind is IMAGE,
 * with the classroom in the WHERE clause: a video, a deleted object, another
 * classroom's id, or a lookup that failed are all "no", and the caller answers
 * them the way it answers an asset that is not there.
 */
export async function coverMediaRefAllowed(
  page: PageWithContentRepo,
  ref: string | null | undefined
): Promise<boolean> {
  if (typeof ref !== 'string') return true;
  const mediaId = parseMediaRef(ref);
  if (mediaId === null) return true;
  const classroomId = (page.classroom as { id?: unknown }).id;
  if (typeof classroomId !== 'string') return false;
  try {
    const rows = await lookupReadyMedia(classroomId, [mediaId]);
    return rows.get(mediaId)?.kind === 'IMAGE';
  } catch (error) {
    console.warn(
      '[pageContent] Could not look up a media cover reference:',
      error instanceof Error ? error.message : error
    );
    return false;
  }
}

/**
 * Does this canonical reference name one plain file in this classroom's repo?
 *
 * Two shapes are legitimate here and only two. A repo-relative path, which is
 * what an upload stores once the delivery layer is on; and an absolute URL into
 * this classroom's own repo, which is what an upload stores when it is off —
 * that one has to keep working, or `page_asset_upload` and `page_cover_set`
 * would not compose for a classroom that has not been opted in.
 *
 * Both are reduced to the path they name and held to the same rule, because
 * `extractOwnRepoPath` answers "is this URL ours" and NOT "is the path inside it
 * sane": it hands back whatever sits after the branch segment, so
 * `…/<repo>/main/../../../elsewhere/x.png` is a match whose path walks straight
 * back out of the repo. `toRepoPath` does not settle it either — it returns
 * that answer unchanged, running its own segment checks only on the relative
 * branch. Left alone, a reference like that is stored verbatim and resolves to
 * nothing.
 *
 * The rule, on the ONCE-decoded path: no scheme, no leading `/`, and no `?`,
 * `#`, `%` or backslash anywhere, then every segment non-empty and neither `.`
 * nor `..`. Refusing `%` AFTER one decode is what stops a second layer of
 * encoding (`%252e%252e`) from arriving as `%2e%2e` and being written down;
 * nothing legitimate carries one, because `sanitizeFilename` reduces every
 * uploaded name to letters, digits and dashes. A query or fragment is refused
 * rather than trimmed for the reason `..` is: a stored reference is a key into
 * the asset map, and a key with a tail on it matches nothing.
 */
function namesAPlainRepoFile(ctx: ResolveContext, ref: string): boolean {
  // The URL branch. `extractOwnRepoPath` has already stripped any `?`/`#` and
  // percent-decoded once, so its output goes to the check as it comes.
  const ownPath = extractOwnRepoPath(
    ref,
    ctx.classroom.git_organization.login,
    ctx.classroom.content_repo
  );
  if (ownPath !== null) return isPlainRepoPath(ownPath);

  // The relative branch: decode once ourselves, then the same check. Anything
  // that is neither shape — an external host, another classroom's delivery URL,
  // a `data:` — fails on its scheme.
  return isPlainRepoPath(decodeOnce(ref));
}

/** One percent-decode, leaving a malformed escape alone (the check refuses it). */
function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** See `namesAPlainRepoFile` for why each clause is here. */
function isPlainRepoPath(path: string): boolean {
  if (!path) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return false;
  if (path.startsWith('/')) return false;
  if (/[?#%\\]/.test(path)) return false;
  return path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Sign a just-uploaded blob at the `edit` tier, or null if that is not possible.
 *
 * `edit` because only a writer ever sees this URL, and a writer is by definition
 * looking at content that may be about to change. Every failure path returns
 * null: an upload
 * that succeeded must not be reported as failed because a URL could not be
 * minted for it.
 *
 * Gated on the classroom's own switch as well as the env, because this is the
 * one signing call that changes what gets STORED: `uploadPageAsset` writes the
 * bare repo path when a display URL came back and the legacy absolute URL when
 * it did not. A classroom the readers do not resolve for must keep getting the
 * legacy URL, or every upload into it would save as a path nothing can read.
 *
 * ## The one call site that carries a sha in from outside the map
 *
 * Every other signature in the app is minted from a row the resolver just read
 * by PATH for this classroom. This one starts from the sha a GitHub commit
 * returned, which is not proof of anything the map knows — so it looks the sha
 * up (`mappedAssetsBySha`) and signs only what comes back.
 *
 * That lookup is not ceremony. `recordContentAsset` above is allowed to decline
 * — a classroom on a non-GitHub provider, one with no content repo, or a write
 * that simply failed — and before this check a decline still produced a signed
 * URL, which then made `uploadPageAsset` store the BARE REPO PATH for a file
 * with no map row: an upload that saved as a reference no reader can resolve
 * and no later sync repairs. Refusing here restores the legacy absolute URL for
 * exactly those uploads: that URL resolves on a legacy PUBLIC content repo, and
 * on a private one — the default for a new delivery-enabled classroom since
 * content-repo-private — raw.githubusercontent.com 404s until the next asset
 * sync writes the map row this upload missed.
 */
async function signUploadedAsset(
  page: PageWithContentRepo,
  path: string,
  sha: string
): Promise<string | null> {
  const origin = process.env.CONTENT_DELIVERY_ORIGIN;
  const master = process.env.CONTENT_SIGNING_SECRET;
  if (!origin || !master) return null;

  const classroom = page.classroom as {
    id?: unknown;
    content_key_version?: unknown;
    content_delivery_enabled?: unknown;
  };
  if (classroom.content_delivery_enabled !== true) return null;
  if (typeof classroom.id !== 'string') return null;

  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return null;

  const asset = (await mappedAssetsBySha(classroom.id, [sha])).get(sha);
  // The row the upload just wrote is missing, so there is nothing to prove this
  // classroom's claim on these bytes. `mappedAssetsBySha` logs the refusal; the
  // caller stores the legacy absolute URL, which resolves only while the content
  // repo is public — otherwise the next asset sync is what repairs it.
  if (!asset) return null;

  return signBlobUrlForClassroom(
    {
      id: classroom.id,
      content_key_version:
        typeof classroom.content_key_version === 'number' ? classroom.content_key_version : 0,
    },
    { origin, master },
    { asset, ext: name.slice(dot + 1).toLowerCase(), tier: 'edit' }
  );
}

// ─── Blank page content ──────────────────────────────────────────────────────

/** The standard BlockNote block props every default block carries. */
const STANDARD_BLOCK_PROPS = {
  textColor: 'default',
  backgroundColor: 'default',
  textAlignment: 'left',
} as const;

/** Blocks for a fresh blank page: one empty paragraph with a stable id. */
export function blankPageBlocks(): BlockNode[] {
  return [
    {
      id: 'p1',
      type: 'paragraph',
      props: { ...STANDARD_BLOCK_PROPS },
      content: [],
      children: [],
    },
  ];
}

/** `content.json` body for a fresh blank page (wrapper format). */
export function blankPageContentJson(): string {
  return JSON.stringify({ blocks: blankPageBlocks() }, null, 2);
}

// ─── Deterministic block ids ─────────────────────────────────────────────────

/**
 * Canonical JSON: deterministic serialization with object keys sorted at
 * every level, so hashing is stable regardless of key insertion order.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

function fillBlockIds(blocks: BlockNode[], parentPath: string): void {
  blocks.forEach((block, index) => {
    if (!block || typeof block !== 'object') return;
    const path = parentPath ? `${parentPath}.${index}` : String(index);
    if (!block.id) {
      // Hash the block as given (before descendants get ids filled) salted
      // with its positional path — identical sibling blocks at different
      // positions still get distinct ids, and re-running on the same doc
      // yields the same ids every time.
      block.id =
        'b' +
        createHash('sha1')
          .update(canonicalJson(block) + ':' + path)
          .digest('hex')
          .slice(0, 10);
    }
    if (Array.isArray(block.children) && block.children.length > 0) {
      fillBlockIds(block.children, path);
    }
  });
}

/**
 * Fill missing block ids deterministically:
 * `'b' + sha1(canonicalJson(block) + ':' + positionalPath).slice(0, 10)`.
 * Existing ids are preserved; recurses into `children`. Pure — returns a new
 * array, input untouched. Stable: the same document always yields the same
 * ids, so ids derived on read match ids derived on a later read even before
 * they're persisted.
 */
export function ensureBlockIds<T = unknown>(blocks: T[]): T[] {
  const copy = structuredClone(blocks) as unknown as BlockNode[];
  fillBlockIds(copy, '');
  return copy as unknown as T[];
}

// ─── Block operations ────────────────────────────────────────────────────────

/** Typed error for applyBlockOps failures (unknown ids, bad positions, bad ops). */
export class BlockOpError extends Error {
  code: 'UNKNOWN_BLOCK_ID' | 'INVALID_POSITION' | 'INVALID_OP';

  constructor(message: string, code: 'UNKNOWN_BLOCK_ID' | 'INVALID_POSITION' | 'INVALID_OP') {
    super(message);
    this.name = 'BlockOpError';
    this.code = code;
  }
}

export type BlockPosition = { after: string } | { at: 'start' | 'end' };

/**
 * Single source of truth for the page block-op vocabulary (content-tools plan
 * §7 P8) — the pages twin of slides' deckOpSchema. Consumed by:
 *  - the pages editor save action (route.server.ts) via
 *    `pageBlockOpsPayloadSchema` (op cap 400 — an editor session may touch many
 *    blocks between saves), which 400s a malformed payload instead of letting a
 *    raw TypeError escape as a 500, and
 *  - the page_content_apply MCP tool (which keeps its own tighter `.max(25)`
 *    total-op cap as an override).
 * It also types `applyBlockOps`' input. The client diff (blockOpsDiff.ts)
 * mirrors a SUBSET of this vocabulary (it never emits replace_all); it cannot
 * import server code into the browser bundle, so its BlockOp type is a
 * hand-kept structural twin that stays assignable to this one.
 */
/**
 * Size caps on block ops, each checked before what it caps is parsed
 * (`capArray`, `capKeys`, `capElements` from @classmoji/utils/input-caps).
 * BlockNote blocks have five keys (id, type, props, content, children); the
 * largest real page measured has about 620 top-level blocks.
 */
export const PAGE_OPS_LIMITS = {
  /** Ops in one editor save. */
  MAX_OPS: 400,
  /** Blocks in one insert op. */
  MAX_INSERT_BLOCKS: 400,
  /** Top-level blocks in one replace_all op: three times the largest real page. */
  MAX_REPLACE_ALL_BLOCKS: 2_000,
  /** Keys on one block object. */
  MAX_BLOCK_KEYS: 32,
  /** Array elements and object members in one editor save, all ops together. */
  MAX_PAYLOAD_ELEMENTS: MAX_OPS_PAYLOAD_ELEMENTS,
} as const;

const BLOCK_KEYS_MESSAGE = `A block has at most ${PAGE_OPS_LIMITS.MAX_BLOCK_KEYS} keys`;
// One record for every use, as before the caps (the MCP tools/list renders
// shared schemas as $refs); the described copy is update's.
const pageBlockRecord = z.record(z.string(), z.unknown());
const pageBlockBodySchema = capKeys(
  pageBlockRecord,
  PAGE_OPS_LIMITS.MAX_BLOCK_KEYS,
  BLOCK_KEYS_MESSAGE
);
const pageBlockPositionSchema = z.union([
  z.object({ after: z.string().min(1) }).strict(),
  z.object({ at: z.enum(['start', 'end']) }).strict(),
]);

/**
 * One block op. Each op refuses a key it does not declare, so a misspelled
 * one is an error rather than ignored; a block's own fields sit in a record
 * and take any key.
 */
export const pageBlockOpSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('update'),
    id: z.string().min(1),
    block: capKeys(
      pageBlockRecord.describe('Full replacement block (its id is preserved)'),
      PAGE_OPS_LIMITS.MAX_BLOCK_KEYS,
      BLOCK_KEYS_MESSAGE
    ),
  }),
  z.strictObject({
    op: z.literal('insert'),
    blocks: capArray(
      z.array(pageBlockBodySchema).min(1).max(PAGE_OPS_LIMITS.MAX_INSERT_BLOCKS),
      PAGE_OPS_LIMITS.MAX_INSERT_BLOCKS
    ),
    position: pageBlockPositionSchema,
  }),
  z.strictObject({
    op: z.literal('move'),
    id: z.string().min(1),
    position: pageBlockPositionSchema,
  }),
  z.strictObject({
    op: z.literal('delete'),
    id: z.string().min(1),
  }),
  z.strictObject({
    op: z.literal('replace_all'),
    blocks: capArray(
      z.array(pageBlockBodySchema).max(PAGE_OPS_LIMITS.MAX_REPLACE_ALL_BLOCKS),
      PAGE_OPS_LIMITS.MAX_REPLACE_ALL_BLOCKS
    ),
  }),
]);

export type BlockOp = z.infer<typeof pageBlockOpSchema>;

/**
 * Payload schema for the editor's ops-shaped save (a JSON array of ops). The
 * MCP tool applies a tighter `.max(25)` in its own inputSchema. The whole
 * payload is counted first (`MAX_PAYLOAD_ELEMENTS`), then the op count.
 */
export const pageBlockOpsPayloadSchema = capElements(
  capArray(z.array(pageBlockOpSchema).min(1).max(PAGE_OPS_LIMITS.MAX_OPS), PAGE_OPS_LIMITS.MAX_OPS),
  PAGE_OPS_LIMITS.MAX_PAYLOAD_ELEMENTS
);

/** Collect every id in the tree (incl. nested children). */
function collectBlockIds(blocks: BlockNode[], out = new Set<string>()): Set<string> {
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (typeof block.id === 'string' && block.id) out.add(block.id);
    if (Array.isArray(block.children)) collectBlockIds(block.children, out);
  }
  return out;
}

/** A client-supplied block id that collided and was re-minted. */
export interface BlockIdRemint {
  /** Index of the op (within the ops array) whose payload carried the id. */
  op_index: number;
  from: string;
  to: string;
}

/**
 * Deterministically re-mint a colliding id: same derivation family as
 * ensureBlockIds (`'b' + sha1(canonicalJson(block-sans-id) + ':' + seed)`),
 * with a counter suffix in the (vanishingly unlikely) event of a hash clash.
 */
function remintBlockId(block: BlockNode, seed: string, used: Set<string>): string {
  const { id: _id, ...rest } = block;
  for (let n = 0; ; n++) {
    const candidate =
      'b' +
      createHash('sha1')
        .update(canonicalJson(rest) + ':' + seed + (n > 0 ? ':' + n : ''))
        .digest('hex')
        .slice(0, 10);
    if (!used.has(candidate)) return candidate;
  }
}

/**
 * Enforce id uniqueness on client-supplied blocks (mutates in place, callers
 * pass clones): any id already in `used` (existing doc ids, or an earlier
 * block in the same payload) is re-minted deterministically. Ids the payload
 * lacks are left absent — ensureBlockIds fills those downstream.
 */
function sanitizeIncomingIds(
  blocks: BlockNode[],
  used: Set<string>,
  seedPrefix: string,
  onRemint?: (from: string, to: string) => void
): void {
  blocks.forEach((block, index) => {
    if (!block || typeof block !== 'object') return;
    const seed = seedPrefix ? `${seedPrefix}.${index}` : String(index);
    if (typeof block.id === 'string' && block.id) {
      if (used.has(block.id)) {
        const to = remintBlockId(block, seed, used);
        onRemint?.(block.id, to);
        block.id = to;
      }
      used.add(block.id);
    }
    if (Array.isArray(block.children) && block.children.length > 0) {
      sanitizeIncomingIds(block.children, used, seed, onRemint);
    }
  });
}

/** Depth-first search for a block id anywhere in the tree (incl. children). */
function findBlock(blocks: BlockNode[], id: string): { parent: BlockNode[]; index: number } | null {
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block?.id === id) {
      return { parent: blocks, index: i };
    }
    if (Array.isArray(block?.children)) {
      const found = findBlock(block.children, id);
      if (found) return found;
    }
  }
  return null;
}

function mustFindBlock(blocks: BlockNode[], id: string, opName: string) {
  const found = findBlock(blocks, id);
  if (!found) {
    throw new BlockOpError(`Unknown block id '${id}' in ${opName} op`, 'UNKNOWN_BLOCK_ID');
  }
  return found;
}

function insertBlocksAt(
  doc: BlockNode[],
  newBlocks: BlockNode[],
  position: BlockPosition,
  opName: string
): void {
  if ('after' in position) {
    const target = mustFindBlock(doc, position.after, opName);
    target.parent.splice(target.index + 1, 0, ...newBlocks);
  } else if (position?.at === 'start') {
    doc.unshift(...newBlocks);
  } else if (position?.at === 'end') {
    doc.push(...newBlocks);
  } else {
    throw new BlockOpError(
      `Invalid position in ${opName} op — expected { after: <id> } or { at: 'start' | 'end' }`,
      'INVALID_POSITION'
    );
  }
}

// ─── Structural normalization (multi-column invariants) ──────────────────────
//
// `columnList` / `column` (@blocknote/xl-multi-column) are the only blocks in
// the page schema whose ProseMirror content expressions constrain their
// CHILDREN: `columnList` is `"column column+"` (every child a column, minimum
// two) and `column` is `"blockContainer+"` (at least one child, and every child
// an ordinary content block — a `columnList` is a `bnBlock`, NOT a
// `blockContainer`, so a row nested directly in a column is as fatal as a row
// with one column). Everything else accepts whatever children it is handed,
// which is why the op vocabulary can otherwise stay schema-agnostic.
//
// That gap is not theoretical. A `delete` op naming a column splices it out
// with no idea it was the second-to-last one; an `insert` positioned `after` a
// paragraph that happens to live inside a column lands a whole row inside that
// column. Either document serializes and commits perfectly happily — and then
// throws "Error creating document from blocks passed as `initialContent`" for
// EVERY reader, because
// ProseMirror refuses to build a doc that violates the schema. The viewer and
// the editor share that failure, so a page broken this way cannot be repaired
// in the editor either; the only way back is a re-commit from outside. That
// asymmetry is why the invariant is enforced on the way IN rather than left to
// render-time tolerance.

const COLUMN_LIST_TYPE = 'columnList';
const COLUMN_TYPE = 'column';

/** A structural repair made on the way into a commit. */
export interface BlockStructureRepair {
  kind:
    | 'column_list_unwrapped'
    | 'column_list_child_wrapped'
    | 'empty_column_filled'
    | 'stray_column_unwrapped'
    | 'nested_column_list_lifted';
  /** Id of the offending block, when it had one. */
  id?: string;
}

function emptyParagraph(): BlockNode {
  // Same shape blankPageBlocks persists: a repair writes to the repo, and a
  // props-less paragraph would materialize with populated props on the next
  // editor load, making the following save report a block nobody edited as
  // changed. Ids are minted by normalizeBlockStructure once repairs settle.
  return { type: 'paragraph', props: { ...STANDARD_BLOCK_PROPS }, content: [], children: [] };
}

function repairAt(block: BlockNode, kind: BlockStructureRepair['kind']): BlockStructureRepair {
  return { kind, ...(typeof block.id === 'string' && block.id ? { id: block.id } : {}) };
}

/**
 * Restore the multi-column invariants, in place (callers pass clones).
 *
 * - a `columnList` nested inside a `column` is LIFTED OUT, re-parented as the
 *   next sibling of the row that contained it. Wrapping it in a column of its
 *   own would satisfy the arity rule and still leave the document unopenable,
 *   and unwrapping it would merge two authored layouts into one column; only
 *   lifting keeps the rows distinct and the reading order intact
 * - a `column` with no children gets an empty paragraph, so emptying one slot
 *   of a row keeps the row rather than killing the document
 * - a non-column child of a `columnList` is wrapped in its own column, which
 *   keeps it exactly where it was authored — unless it is itself a row, which
 *   is lifted rather than wrapped
 * - a `columnList` left with fewer than two columns is unwrapped: its columns'
 *   children take its place, in order. This matches what the editor does when
 *   you delete the second-to-last column — the content returns to full width
 *   instead of growing a blank column nobody asked for
 * - a `column` outside any `columnList` is unwrapped the same way
 *
 * Content is never dropped: every unwrap splices the children up in place, and
 * every lift re-parents the row rather than flattening it.
 */
function repairColumnStructure(
  blocks: BlockNode[],
  insideColumnList: boolean,
  onRepair?: (repair: BlockStructureRepair) => void
): void {
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block || typeof block !== 'object') continue;

    // Depth first: a child columnList must already be valid (or gone) before
    // this level decides what its own children are.
    if (Array.isArray(block.children)) {
      repairColumnStructure(block.children, block.type === COLUMN_LIST_TYPE, onRepair);
    }

    if (block.type === COLUMN_TYPE) {
      if (!insideColumnList) {
        const lifted = Array.isArray(block.children) ? block.children : [];
        blocks.splice(i, 1, ...lifted);
        onRepair?.(repairAt(block, 'stray_column_unwrapped'));
        i += lifted.length - 1;
      } else if (!Array.isArray(block.children) || block.children.length === 0) {
        block.children = [emptyParagraph()];
        onRepair?.(repairAt(block, 'empty_column_filled'));
      }
      continue;
    }

    if (block.type !== COLUMN_LIST_TYPE) continue;

    const kids = Array.isArray(block.children) ? block.children : [];

    // Rows pulled out of this one, re-parented as its siblings below. The
    // children were already normalized on the way down, so anything still
    // shaped like a row here is a row that belongs one level up.
    const liftedRows: BlockNode[] = [];
    // Wrap repairs are held rather than reported: see the unwrap branch.
    const wrapRepairs: BlockStructureRepair[] = [];
    const columns: BlockNode[] = [];

    for (const kid of kids) {
      // A row directly inside a row. Wrapping it in a column of its own would
      // satisfy the arity rule and STILL be unopenable — `column` is
      // `blockContainer+` and a `columnList` is not one — so the wrap would
      // report a repair that fixed nothing. Lift it instead.
      if (kid?.type === COLUMN_LIST_TYPE) {
        liftedRows.push(kid);
        onRepair?.(repairAt(kid, 'nested_column_list_lifted'));
        continue;
      }

      if (kid?.type === COLUMN_TYPE) {
        // Same violation one level down, and the likelier one: an `insert`
        // positioned after a paragraph that lives in a column puts the whole
        // row inside that column.
        const grandkids = Array.isArray(kid.children) ? kid.children : [];
        const kept = grandkids.filter(grandkid => {
          if (grandkid?.type !== COLUMN_LIST_TYPE) return true;
          liftedRows.push(grandkid);
          onRepair?.(repairAt(grandkid, 'nested_column_list_lifted'));
          return false;
        });
        if (kept.length !== grandkids.length) kid.children = kept;

        // The arity rule already ran on the way down, so a column the lift
        // just emptied has to be refilled HERE or it reaches the repo childless.
        if (!Array.isArray(kid.children) || kid.children.length === 0) {
          kid.children = [emptyParagraph()];
          onRepair?.(repairAt(kid, 'empty_column_filled'));
        }
        columns.push(kid);
        continue;
      }

      // An ordinary stray becomes a column of its own so the row keeps its
      // authored order. The stray's id, not the row's: the caller is being told
      // to go look at something, and the row alone doesn't say which block moved.
      wrapRepairs.push(repairAt(kid ?? block, 'column_list_child_wrapped'));
      columns.push({
        type: COLUMN_TYPE,
        props: { width: 1 },
        children: [kid ?? emptyParagraph()],
      });
    }

    if (columns.length >= 2) {
      block.children = columns;
      // The row survived, so the wrap is visible in the finished document.
      for (const repair of wrapRepairs) onRepair?.(repair);
      if (liftedRows.length > 0) {
        blocks.splice(i + 1, 0, ...liftedRows);
        i += liftedRows.length; // already normalized — don't walk them again
      }
      continue;
    }

    // One column (or none) left — unwrap, keeping the content in place, and
    // drop the wrap reports: the row they were made for is gone, so the
    // finished document holds no trace of them and naming one would send a
    // caller looking for a column that does not exist. The unwrap below is the
    // repair that actually happened.
    const lifted = columns.flatMap(column =>
      Array.isArray(column.children) ? column.children : []
    );
    blocks.splice(i, 1, ...lifted, ...liftedRows);
    onRepair?.(repairAt(block, 'column_list_unwrapped'));
    i += lifted.length + liftedRows.length - 1;
  }
}

/**
 * Return a document that BlockNote can actually open: same blocks, with the
 * multi-column invariants restored (see `repairColumnStructure`). Pure and
 * idempotent — a document that is already valid is returned structurally
 * unchanged, so it is safe to call on every path that produces one.
 */
export function normalizeBlockStructure<T = unknown>(
  blocks: T[],
  { onRepair }: { onRepair?: (repair: BlockStructureRepair) => void } = {}
): T[] {
  const copy = structuredClone(blocks) as unknown as BlockNode[];

  let repaired = false;
  repairColumnStructure(copy, false, repair => {
    repaired = true;
    onRepair?.(repair);
  });

  // A repair invents blocks (the filler paragraph, the wrapping column) and
  // they must not reach the repo id-less: only the MCP path runs ensureBlockIds
  // afterwards, and apps/pages never id-fills on read, so BlockNote would mint
  // a random id client-side and the next ops-shaped save would name a block the
  // stored document doesn't have. Gated on an actual repair to keep the
  // documented promise that a valid document comes back unchanged.
  return (repaired ? ensureBlockIds(copy) : copy) as unknown as T[];
}

/**
 * Apply a sequence of block operations to a document. Pure — returns a new
 * blocks array, input untouched. Ops are applied sequentially, so later ops
 * see earlier ops' effects (an op may reference a block inserted by a
 * previous op in the same batch). Ids are matched anywhere in the tree,
 * including nested `children`.
 *
 * Ops:
 * - `update  { id, block }`          — replace the block wholesale; its id is preserved.
 * - `insert  { blocks, position }`   — insert after a block ({ after }) or at the
 *                                      top level ({ at: 'start' | 'end' }).
 * - `move    { id, position }`       — remove then re-insert at position.
 * - `delete  { id }`                 — remove the block (and its children).
 * - `replace_all { blocks }`         — replace the entire document.
 *
 * Client-supplied blocks (insert / replace_all payloads, and an update's
 * children) whose ids collide with existing ids — or with each other — are
 * re-minted deterministically (matching deck_apply's insert behavior); each
 * re-mint is reported through `onIdRemint`, and the ids an insert's top-level
 * blocks end up with through `onInsert` (null for one sent without an id).
 *
 * Unknown ids throw a BlockOpError naming the id (code UNKNOWN_BLOCK_ID).
 */
export function applyBlockOps(
  blocks: unknown[],
  ops: BlockOp[],
  {
    onIdRemint,
    onInsert,
    onStructureRepair,
  }: {
    onIdRemint?: (remint: BlockIdRemint) => void;
    onInsert?: (insert: { op_index: number; ids: Array<string | null> }) => void;
    onStructureRepair?: (repair: BlockStructureRepair) => void;
  } = {}
): unknown[] {
  let doc = structuredClone(blocks) as BlockNode[];

  for (const [opIndex, op] of ops.entries()) {
    const remintReporter = (from: string, to: string) =>
      onIdRemint?.({ op_index: opIndex, from, to });

    switch (op.op) {
      case 'update': {
        const target = mustFindBlock(doc, op.id, 'update');
        const replacement = structuredClone(op.block) as BlockNode;
        replacement.id = op.id; // id preserved regardless of the payload
        if (Array.isArray(replacement.children) && replacement.children.length > 0) {
          // Children ride along wholesale — their ids must not collide with
          // ids elsewhere in the doc (the replaced subtree's own ids are fair
          // game to reuse).
          const used = collectBlockIds(doc);
          for (const oldId of collectBlockIds([target.parent[target.index]])) {
            used.delete(oldId);
          }
          used.add(op.id);
          sanitizeIncomingIds(replacement.children, used, `op${opIndex}`, remintReporter);
        }
        target.parent[target.index] = replacement;
        break;
      }

      case 'insert': {
        const inserted = structuredClone(op.blocks) as BlockNode[];
        sanitizeIncomingIds(inserted, collectBlockIds(doc), `op${opIndex}`, remintReporter);
        onInsert?.({ op_index: opIndex, ids: inserted.map(block => block.id ?? null) });
        insertBlocksAt(doc, inserted, op.position, 'insert');
        break;
      }

      case 'move': {
        if ('after' in op.position && op.position.after === op.id) {
          throw new BlockOpError(
            `Cannot move block '${op.id}' relative to itself`,
            'INVALID_POSITION'
          );
        }
        const source = mustFindBlock(doc, op.id, 'move');
        const [moved] = source.parent.splice(source.index, 1);
        insertBlocksAt(doc, [moved], op.position, 'move');
        break;
      }

      case 'delete': {
        const target = mustFindBlock(doc, op.id, 'delete');
        target.parent.splice(target.index, 1);
        break;
      }

      case 'replace_all': {
        doc = structuredClone(op.blocks) as BlockNode[];
        // A fresh document may still carry internal duplicates.
        sanitizeIncomingIds(doc, new Set<string>(), `op${opIndex}`, remintReporter);
        break;
      }

      default:
        throw new BlockOpError(`Unknown op '${(op as { op?: string }).op}'`, 'INVALID_OP');
    }
  }

  // Ops are structural, not schema-aware: a delete that empties a columnList
  // below two columns applies cleanly and yields a document no reader can
  // open. Repair before the result escapes, so what callers report and what
  // gets committed are the same document.
  return normalizeBlockStructure(doc, {
    ...(onStructureRepair ? { onRepair: onStructureRepair } : {}),
  });
}

// ─── Preview branches (plan §3b) ─────────────────────────────────────────────
//
// One singleton preview branch per page, named `preview/<content_path>`.
// Pages have no generated artifact, so preview branches carry content.json
// only (savePageContent with a branch writes just that file). Accept merges
// the branch into main via the GitHub merge API and deletes it; discard
// deletes it without touching main.

/** The singleton preview branch for a content path (e.g. `preview/pages/syllabus`). */
export function previewBranchName(contentPath: string): string {
  return `${PAGE_PREVIEW_BRANCH_PREFIX}${contentPath}`;
}

export interface PreviewStatus {
  exists: boolean;
  /** Commits the preview branch has that main lacks (present iff exists). */
  commits_ahead?: number;
  /** Committer date (ISO) of the oldest preview-only commit — the preview's age. */
  oldest_commit_at?: string;
}

/**
 * Report whether the page's preview branch exists and how far ahead of main
 * it is. A 404 from the compare (branch absent) → `{ exists: false }`.
 */
export async function getPreviewStatus(page: PageWithContentRepo): Promise<PreviewStatus> {
  const { gitOrganization, repo } = contentRepoFor(page);
  const comparison = await ContentService.compareBranches({
    gitOrganization,
    repo,
    base: 'main',
    head: previewBranchName(page.content_path),
  });
  if (!comparison) {
    return { exists: false };
  }
  const oldest = comparison.commits[0]?.date;
  return {
    exists: true,
    commits_ahead: comparison.ahead_by,
    ...(oldest ? { oldest_commit_at: oldest } : {}),
  };
}

/**
 * Ensure the page's preview branch exists, creating it from main's current
 * HEAD when absent. Existing branches are left untouched (stacking — a
 * multi-step agent session accumulates commits on one preview).
 *
 * Main's HEAD sha comes from comparing main against itself (the compare
 * payload's base commit), avoiding a separate refs read.
 */
export async function ensurePreviewBranch(
  page: PageWithContentRepo
): Promise<{ branch: string; created: boolean }> {
  const { gitOrganization, repo } = contentRepoFor(page);
  const branch = previewBranchName(page.content_path);

  const existing = await ContentService.compareBranches({
    gitOrganization,
    repo,
    base: 'main',
    head: branch,
  });
  if (existing) {
    return { branch, created: false };
  }

  const main = await ContentService.compareBranches({
    gitOrganization,
    repo,
    base: 'main',
    head: 'main',
  });
  if (!main) {
    throw new Error(`Cannot resolve main HEAD for ${repo} — repository has no main branch?`);
  }

  try {
    await ContentService.createBranch({ gitOrganization, repo, branch, fromSha: main.base_sha });
  } catch (error: unknown) {
    // Creation race: a concurrent apply created the branch between our probe
    // and this call. GitHub answers 422 "Reference already exists" — treat as
    // exists (the stacking semantics the probe would have chosen).
    const { status, message } = error as { status?: number; message?: string };
    if (status === 422 && message?.includes('already exists')) {
      return { branch, created: false };
    }
    throw error;
  }
  return { branch, created: true };
}

export interface PreviewConflictUnit {
  /** Block id (or the sentinel `__order__` for a top-level ordering conflict). */
  id: string;
  /** Index in the preview's document (falls back to main's, then base's). */
  index: number;
  /** Main's version of the unit (absent = deleted on main). */
  ours?: unknown;
  /** The preview's version of the unit (absent = deleted on the preview). */
  theirs?: unknown;
  /** The merge-base version (absent = the unit was added after the fork). */
  base?: unknown;
}

export type AcceptPreviewResult =
  | {
      merged: true;
      /** content.json's blob sha on main post-merge (read at the merge commit) — the fresh expected_sha for future applies. */
      sha: string | null;
      /** Present when the git merge conflicted but the semantic 3-way auto-merge committed the result. */
      semantic?: true;
      /** Changes auto-merged by the semantic layer (present iff semantic). */
      auto_merged?: number;
      /** true when a concurrent stacking apply landed after the merge snapshot — the branch was kept, not deleted. */
      preview_kept?: boolean;
      /** Why the preview branch was retained (present iff preview_kept). */
      reason?: string;
    }
  | {
      merged: false;
      conflict: true;
      /** ONLY the true collisions — everything else auto-merges on accept. */
      units: BlockMergeConflict[];
      /**
       * Text preview of every block referenced by the `__order__` sentinel,
       * keyed by block id — lets the chooser list the two orderings as numbered
       * title/summary rows instead of raw ids. In a pure ordering conflict a
       * block's CONTENT is identical on both sides, so it is summarized ONCE
       * here. Absent when there is no order conflict. See PageUnitPreview.
       */
      unit_previews?: Record<string, PageUnitPreview>;
      /** Changes the semantic layer can merge without a decision. */
      auto_merged: number;
      ours_sha: string | null;
      theirs_sha: string | null;
    };

/** A block as the order-conflict chooser lists it (text-only; no editor mounted). */
export interface PageUnitPreview {
  /** Position in the source document. */
  index: number;
  /** Block type + a short slice of its text (≤80 chars). */
  summary: string;
}

/** Slice of a block's text kept in an order-conflict summary. */
const UNIT_PREVIEW_SUMMARY_CAP = 80;

/** Result of resolvePreviewConflicts: the resolved merge committed to main. */
export interface ResolvePreviewResult {
  merged: true;
  semantic: true;
  sha: string | null;
  auto_merged: number;
  /** The applied choices, echoed for auditing. */
  resolved: MergeResolution[];
  preview_kept?: boolean;
  reason?: string;
}

/** Parse a content.json body (wrapper or legacy bare array) into its blocks. */
function extractBlocks(content: string | null | undefined): BlockNode[] {
  if (!content) return [];
  try {
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.blocks)) return parsed.blocks;
  } catch {
    // Malformed JSON — treat as empty for diff purposes
  }
  return [];
}

/**
 * Accept the page's preview: merge the preview branch into main via the
 * GitHub merge API, then delete the branch — unless a concurrent stacking
 * apply landed on the branch after the merge snapshot, in which case the
 * branch is KEPT (deleting it would discard the newer edits) and the result
 * carries `preview_kept: true` with a reason.
 *
 * On a git-level conflict, nothing is merged and nothing is deleted; instead
 * a structured per-unit report is built by 3-way-walking content.json's
 * top-level blocks (base = merge-base version, ours = main, theirs = preview)
 * so the caller can resolve semantically and re-apply.
 */
/**
 * Normalize a document GitHub's merge API just produced, committing a repair
 * only when one was actually needed.
 *
 * @param mergedFile - the post-merge content.json read (content + blob sha).
 * @returns the sha of the repair commit, or null when nothing needed fixing.
 */
async function repairMergedContent(
  page: PageWithContentRepo,
  mergedFile: { content?: string | null; sha?: string | null } | null,
  mergedSha: string | null
): Promise<string | null> {
  const blocks = mergedFile?.content ? parseBlocksStrict(mergedFile.content) : null;
  // Unparseable content.json is not this function's problem to solve — the
  // merge stands and the existing conflict/reload flows already cover it.
  if (!blocks) return null;

  let repaired = false;
  const normalized = normalizeBlockStructure(blocks, {
    onRepair: () => {
      repaired = true;
    },
  });
  if (!repaired) return null;

  try {
    const saved = await commitPageContent(page, normalized, {
      coverImage: extractCover(mergedFile?.content),
      // CAS on the blob the merge produced: if anything landed in between,
      // that write went through savePageContent and was normalized itself, so
      // losing this race leaves a valid document either way.
      ...(mergedSha ? { expectedSha: mergedSha } : {}),
      message: `Accept preview (repaired column layout): ${page.title}`,
    });
    return saved.sha;
  } catch (error: unknown) {
    console.warn(
      `[pageContent.acceptPreview] Could not commit the post-merge column repair for ${page.content_path}:`,
      error instanceof Error ? error.message : String(error)
    );
    return null;
  }
}

/**
 * Accept the page's preview: merge it into main (git first, then the semantic
 * 3-way), as `mergePreviewIntoMain` does. A merge writes one audit row for
 * `actor` (PAGES / UPDATE: `outcome`, `new_sha`, and `semantic` with
 * `auto_merged`, `preview_kept` with `reason` when they apply) after it is
 * committed: `outcome: 'merged'`, or `'no_changes'` when main already held
 * everything the preview had (the provider answered that there was nothing to
 * merge). A conflict merged nothing and writes none, nor does `actor: null`.
 */
export async function acceptPreview(
  page: PageWithContentRepo,
  { actor }: { actor: AuditActor | null }
): Promise<AcceptPreviewResult & { audit: ServiceAudit }> {
  const { result, mergeCommit } = await mergePreviewIntoMain(page);
  const audit = result.merged
    ? await recordPageAudit(actor, page, {
        action: 'UPDATE',
        data: {
          outcome: result.semantic || mergeCommit ? 'merged' : 'no_changes',
          new_sha: result.sha,
          ...(result.semantic ? { semantic: true, auto_merged: result.auto_merged } : {}),
          ...(result.preview_kept ? { preview_kept: true, reason: result.reason } : {}),
        },
      })
    : NO_SERVICE_AUDIT;
  return { ...result, audit };
}

/**
 * The accept itself, and whether its git merge changed main (`mergeCommit`:
 * false when the provider answered that main already held the preview, or when
 * the git merge conflicted and the semantic merge ran instead, whose result
 * says `semantic`). A merge without a merge commit sha (a Gitlab fast forward)
 * still changed main.
 */
async function mergePreviewIntoMain(
  page: PageWithContentRepo
): Promise<{ result: AcceptPreviewResult; mergeCommit: boolean }> {
  const { gitOrganization, repo } = contentRepoFor(page);
  const branch = previewBranchName(page.content_path);

  const result = await ContentService.mergeBranch({
    gitOrganization,
    repo,
    base: 'main',
    head: branch,
    message: `Accept preview: ${page.title}`,
  });

  if (result.merged) {
    const path = `${page.content_path}/content.json`;

    // Report content.json's blob sha on main post-merge (aligning with the
    // deck accept's semantics). Read at the MERGE COMMIT sha — a deterministic
    // ref immune to GitHub's eventually-consistent branch reads. 204 no-op
    // merges have no merge commit; fall back to a fresh main read.
    let newSha: string | null = null;
    // Set only when the repair below actually committed. That commit went
    // through savePageContent, which records the row (with the real byte size)
    // and warms the file itself — so the write-through at the end of this block
    // must not run again for it.
    let repairedSha: string | null = null;
    /** The merged bytes at `newSha`, kept so the index does not re-fetch them. */
    let mergedContent: string | null = null;
    try {
      const mergedFile = await ContentService.getContent({
        gitOrganization,
        repo,
        path,
        ...(result.sha ? { ref: result.sha } : { skipCache: true }),
      });
      newSha = mergedFile?.sha ?? null;
      mergedContent = mergedFile?.content ?? null;

      // A CLEAN git merge is not a valid document. Both sides can individually
      // satisfy the multi-column invariants and still merge into something no
      // reader can open: deleting two different columns from the same row is
      // two non-overlapping hunks in a pretty-printed content.json, so git
      // merges them without a conflict and never runs the semantic fallback.
      // This is the default route for a published page (applies land on the
      // preview branch), so it is the likeliest way the invariant gets broken,
      // not an exotic one. Repair on top of the merge commit.
      repairedSha = await repairMergedContent(page, mergedFile, newSha);
      if (repairedSha) newSha = repairedSha;
    } catch (error: unknown) {
      // Advisory only — the merge itself stands.
      console.warn(
        `[pageContent.acceptPreview] Could not read merged content.json sha for ${repo}/${path}:`,
        error instanceof Error ? error.message : String(error)
      );
    }

    // Write-through, same as an ordinary save. A git-level merge produces a
    // commit nobody in this process wrote, so there is no put() result to take
    // a sha from — but the read above already fetched it at the merge commit,
    // which is the same value. Without this, accepting a preview would publish
    // content the read side keeps serving the pre-accept version of until the
    // webhook lands.
    if (newSha && newSha !== repairedSha) {
      await recordPageFile(page, path, newSha);

      // Accepting a preview publishes bytes the index has never seen, and this
      // path never goes through `savePageContent` — so `recordPageFile`'s own
      // hook cannot fire for it (it has no `content` to pass). The merged file
      // read above IS those bytes at exactly `newSha`, so index from it.
      // When the repair committed instead, `repairedSha` is set and that commit
      // went through `savePageContent`, which already indexed it.
      const pageId = (page as { id?: unknown }).id;
      const acceptClassroomId = (page.classroom as { id?: unknown }).id;
      if (
        mergedContent !== null &&
        typeof pageId === 'string' &&
        typeof acceptClassroomId === 'string'
      ) {
        void indexOneFile({
          classroomId: acceptClassroomId,
          path,
          sha: newSha,
          body: mergedContent,
          docHint: { kind: 'page', id: pageId, title: page.title },
        });
        // And the lexicon terms the merged page marks, for the same reason.
        // Never throws.
        await recordTermUsesFromContent({
          classroomId: acceptClassroomId,
          pageId,
          content: mergedContent,
        });
      }
    }

    // Concurrent-stacking guard: a stacking apply may have committed to the
    // preview branch AFTER the merge snapshot GitHub used. If the branch now
    // has commits main lacks, deleting it would silently discard those edits —
    // keep the branch and report it. (A compare failure also keeps the branch:
    // stranding a preview is recoverable, deleting fresh commits is not.)
    let previewKept = false;
    let reason: string | undefined;
    try {
      const after = await ContentService.compareBranches({
        gitOrganization,
        repo,
        base: 'main',
        head: branch,
      });
      if (after && after.ahead_by > 0) {
        previewKept = true;
        reason = `Preview branch gained ${after.ahead_by} new commit(s) during accept — retained with the newer edits`;
      } else if (after) {
        await ContentService.deleteBranch({ gitOrganization, repo, branch });
      }
      // after === null → branch already gone (concurrent discard) — nothing to delete.
    } catch (error: unknown) {
      previewKept = true;
      reason = 'Could not verify the preview branch was fully merged — retained for safety';
      console.warn(
        `[pageContent.acceptPreview] Post-merge branch check failed for ${repo}/${branch}:`,
        error instanceof Error ? error.message : String(error)
      );
    }

    return {
      result: {
        merged: true,
        sha: newSha,
        ...(previewKept ? { preview_kept: true, reason } : {}),
      },
      mergeCommit: !result.noop,
    };
  }

  // Git-level conflict: run the semantic 3-way merge (Phase 7). Zero true
  // collisions → the auto-merged result is committed to main (CAS'd on main's
  // pre-write sha) and the branch is deleted; genuine collisions → structured
  // report with only the units that need a decision, branch kept.
  return { result: await acceptSemanticFallback(page), mergeCommit: false };
}

// ─── Semantic merge on accept (Phase 7) ──────────────────────────────────────

type ContentRead = Awaited<ReturnType<typeof ContentService.getContent>>;

interface PreviewThreeWay {
  comparison: Awaited<ReturnType<typeof ContentService.compareBranches>>;
  ours: ContentRead;
  theirs: ContentRead;
  base: ContentRead;
}

/** Read the 3-way (ours = fresh main, theirs = the preview branch, base = merge-base). */
async function readPreviewThreeWay(page: PageWithContentRepo): Promise<PreviewThreeWay> {
  const { gitOrganization, repo } = contentRepoFor(page);
  const branch = previewBranchName(page.content_path);
  const path = `${page.content_path}/content.json`;

  const comparison = await ContentService.compareBranches({
    gitOrganization,
    repo,
    base: 'main',
    head: branch,
  });
  const [ours, theirs, base] = await Promise.all([
    ContentService.getContent({ gitOrganization, repo, path, skipCache: true }),
    ContentService.getContent({ gitOrganization, repo, path, ref: branch }),
    comparison?.merge_base_sha
      ? ContentService.getContent({ gitOrganization, repo, path, ref: comparison.merge_base_sha })
      : Promise.resolve(null),
  ]);
  return { comparison, ours, theirs, base };
}

/** Read a fresh copy of main's content.json (retry path after a CAS loss). */
async function readFreshOurs(page: PageWithContentRepo) {
  const { gitOrganization, repo } = contentRepoFor(page);
  return ContentService.getContent({
    gitOrganization,
    repo,
    path: `${page.content_path}/content.json`,
    skipCache: true,
  });
}

/** Pull the coverImage out of a raw content.json body (wrapper format only). */
function extractCover(content: string | null | undefined): PageCoverImage | null {
  if (!content) return null;
  try {
    const parsed = JSON.parse(content);
    if (parsed && !Array.isArray(parsed) && parsed.coverImage) {
      return parsed.coverImage as PageCoverImage;
    }
  } catch {
    // Malformed JSON — no cover.
  }
  return null;
}

/**
 * 3-way cover merge: a preview-side change wins (the accept publishes the
 * preview's intent), anything else keeps main's. MCP previews never touch the
 * cover, so a genuine double-change is out of scope — main's survives.
 */
function mergeCover(
  base: PageCoverImage | null,
  ours: PageCoverImage | null,
  theirs: PageCoverImage | null
): PageCoverImage | null {
  const oursChanged = canonicalJson(ours) !== canonicalJson(base);
  const theirsChanged = canonicalJson(theirs) !== canonicalJson(base);
  if (theirsChanged && !oursChanged) return theirs;
  return ours;
}

/**
 * Commit a semantically merged document to main (CAS'd on main's pre-write
 * sha via savePageContent's expectedSha), then delete the preview branch —
 * unless the branch's content moved past the `theirs` we merged (a concurrent
 * stacking apply), in which case it is kept. Note: `compareBranches.ahead_by`
 * cannot make that call here — the semantic commit is a NEW commit on main,
 * so the branch's commits are never git-ancestors; the branch's content blob
 * sha vs the merged theirs sha is the reliable signal.
 */
async function commitSemanticMergeToMain(
  page: PageWithContentRepo,
  mergedBlocks: unknown[],
  {
    oursSha,
    theirsSha,
    coverImage,
  }: { oursSha: string; theirsSha: string | null; coverImage: PageCoverImage | null }
): Promise<{ sha: string; preview_kept?: boolean; reason?: string }> {
  const { gitOrganization, repo } = contentRepoFor(page);
  const branch = previewBranchName(page.content_path);
  const path = `${page.content_path}/content.json`;

  // oursSha is REQUIRED: the merge commit is always CAS'd on main's pre-write
  // content.json sha. Callers guard the main-file-deleted degenerate
  // (MAIN_CONTENT_MISSING) before reaching here — never an unguarded write.
  const saved = await commitPageContent(page, mergedBlocks, {
    coverImage,
    expectedSha: oursSha,
    message: `Accept preview (auto-merged): ${page.title}`,
  });

  // TOCTOU note: this guard is a compare-THEN-delete — a stacking apply can
  // still land on the branch between the getMeta read and the deleteBranch
  // call below, and would be discarded with the branch. Accepted: GitHub's
  // refs DELETE has no precondition (no CAS delete), so the window cannot be
  // closed API-side; the guard shrinks it from the whole merge duration to
  // one request round-trip, and an apply racing an in-flight accept has no
  // ordering guarantee either way.
  let previewKept = false;
  let reason: string | undefined;
  try {
    const branchMeta = await ContentService.getMeta({
      gitOrganization,
      repo,
      path,
      ref: branch,
      skipCache: true,
    });
    if (branchMeta && theirsSha && branchMeta.sha !== theirsSha) {
      previewKept = true;
      reason = 'Preview branch gained new edits during accept — retained with the newer changes';
    } else {
      try {
        await ContentService.deleteBranch({ gitOrganization, repo, branch });
      } catch (error: unknown) {
        const status = (error as { status?: number }).status;
        if (status !== 404 && status !== 422) throw error; // already gone is fine
      }
    }
  } catch (error: unknown) {
    previewKept = true;
    reason = 'Could not verify the preview branch was unchanged — retained for safety';
    console.warn(
      `[pageContent.acceptPreview] Post-merge branch check failed for ${repo}/${branch}:`,
      error instanceof Error ? error.message : String(error)
    );
  }

  return { sha: saved.sha, ...(previewKept ? { preview_kept: true, reason } : {}) };
}

/**
 * Typed refusal for the main-file-deleted degenerate: without main's
 * content.json there is no sha to CAS the merge commit on, so committing
 * would be an unguarded write over whatever deleted it.
 */
function mainContentMissing(): PreviewResolutionError {
  return new PreviewResolutionError(
    "Main's content.json was deleted while this preview was pending — discard the preview " +
      'or re-apply it as a fresh document',
    'MAIN_CONTENT_MISSING'
  );
}

/**
 * Typed refusal for a missing/unparseable merge base (plan §7 P3): without the
 * content.json the preview forked from there is no trustworthy 3-way base, and
 * merging against an EMPTY base silently resurrects deletions and duplicates
 * blocks (the add/add case, where content.json was created independently on
 * both sides). Refuse rather than commit a corrupt document — mirroring the
 * save path's readSaveMergeBase refusal.
 */
function mergeBaseMissing(): PreviewResolutionError {
  return new PreviewResolutionError(
    'This preview has no common merge base with the live page (its content.json was created ' +
      'or replaced independently on both sides) — discard the preview or re-apply it as a fresh ' +
      'document',
    'MERGE_BASE_MISSING'
  );
}

/** Flatten a block's inline content (styled text, links, table rows) to plain text. */
function blockInlineText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(node => {
        const inline = node as { text?: unknown; content?: unknown };
        if (typeof inline.text === 'string') return inline.text;
        if (inline.content !== undefined) return blockInlineText(inline.content);
        return '';
      })
      .join('');
  }
  const rows = (content as { rows?: { cells?: unknown[] }[] } | null | undefined)?.rows;
  if (Array.isArray(rows)) {
    return rows
      .map(row => (Array.isArray(row?.cells) ? row.cells.map(blockInlineText).join(' · ') : ''))
      .join('\n');
  }
  return '';
}

/** A one-line `type: text…` summary of a block for the order-conflict list. */
function blockPreviewSummary(block: BlockNode): string {
  const type = typeof block.type === 'string' ? block.type : 'block';
  const text = blockInlineText(block.content).replace(/\s+/g, ' ').trim();
  if (!text) return type;
  const shown =
    text.length > UNIT_PREVIEW_SUMMARY_CAP
      ? `${text.slice(0, UNIT_PREVIEW_SUMMARY_CAP - 1)}…`
      : text;
  return `${type}: ${shown}`;
}

/**
 * Build the `unit_previews` map for a block-order conflict: every block id the
 * `__order__` sentinel references, summarized ONCE from the ours document
 * (falling back to theirs for ids only present there). Undefined when there is
 * no order conflict. Blocks are id-normalized to align with the merge engine's
 * conflict ids (merge3Blocks fills derived ids internally).
 */
function buildPageUnitPreviews(
  conflicts: BlockMergeConflict[],
  oursBlocks: BlockNode[],
  theirsBlocks: BlockNode[]
): Record<string, PageUnitPreview> | undefined {
  const ids = new Set<string>();
  for (const conflict of conflicts) {
    if (conflict.reason === 'order') {
      for (const list of [conflict.ours, conflict.theirs, conflict.base]) {
        if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') ids.add(id);
      }
    }
  }
  if (ids.size === 0) return undefined;

  const index = new Map<string, { block: BlockNode; index: number }>();
  for (const blocks of [ensureBlockIds(oursBlocks), ensureBlockIds(theirsBlocks)]) {
    (blocks as BlockNode[]).forEach((block, i) => {
      if (block?.id && !index.has(block.id)) index.set(block.id, { block, index: i });
    });
  }
  const previews: Record<string, PageUnitPreview> = {};
  for (const id of ids) {
    const entry = index.get(id);
    if (!entry) continue;
    previews[id] = { index: entry.index, summary: blockPreviewSummary(entry.block) };
  }
  return Object.keys(previews).length > 0 ? previews : undefined;
}

/** The accept path taken when the git merge reports a conflict. */
async function acceptSemanticFallback(page: PageWithContentRepo): Promise<AcceptPreviewResult> {
  const threeWay = await readPreviewThreeWay(page);
  const { theirs, base } = threeWay;
  let ours = threeWay.ours;
  // P7: a concurrent discard can delete the preview branch between the git
  // merge conflict and this 3-way read — with no preview there is nothing to
  // accept, and merging against the vanished theirs would auto-merge junk.
  // Mirror the resolvePreviewConflicts NO_PREVIEW guard.
  if (!threeWay.comparison) {
    throw new PreviewResolutionError(
      'No pending preview for this page — nothing to accept',
      'NO_PREVIEW'
    );
  }
  // P3: the 3-way needs a real merge base. A missing/unparseable base (the
  // add/add degenerate) would degrade to [] and silently resurrect deletions
  // or duplicate blocks — refuse instead.
  const baseBlocks = base?.content ? parseBlocksStrict(base.content) : null;
  if (!baseBlocks) throw mergeBaseMissing();
  const theirsBlocks = extractBlocks(theirs?.content);

  for (let attempt = 0; attempt < 2; attempt++) {
    // Main's content.json vanished (deleted while the preview was pending):
    // never commit without a CAS precondition — refuse with a typed error.
    if (!ours?.sha) throw mainContentMissing();

    const oursBlocks = extractBlocks(ours.content);
    const merge = merge3Blocks(baseBlocks, oursBlocks, theirsBlocks);
    if (merge.conflicts.length > 0) {
      // Only the true collisions are reported; the branch is left alone so
      // the caller can resolve (resolvePreviewConflicts), re-apply, or discard.
      const unitPreviews = buildPageUnitPreviews(merge.conflicts, oursBlocks, theirsBlocks);
      return {
        merged: false,
        conflict: true,
        units: merge.conflicts,
        ...(unitPreviews ? { unit_previews: unitPreviews } : {}),
        auto_merged: merge.autoMerged,
        ours_sha: ours.sha,
        theirs_sha: theirs?.sha ?? null,
      };
    }

    const coverImage = mergeCover(
      extractCover(base?.content),
      extractCover(ours.content),
      extractCover(theirs?.content)
    );
    try {
      const committed = await commitSemanticMergeToMain(page, merge.merged, {
        oursSha: ours.sha,
        theirsSha: theirs?.sha ?? null,
        coverImage,
      });
      return { merged: true, semantic: true, auto_merged: merge.autoMerged, ...committed };
    } catch (error: unknown) {
      if ((error as { status?: number }).status !== 409 || attempt === 1) throw error;
      // Main moved while we were auto-merging — one retry against fresh main.
      ours = await readFreshOurs(page);
    }
  }
  /* c8 ignore next */
  throw new Error('unreachable');
}

/**
 * Apply chooser decisions to a conflicted preview accept: re-runs the 3-way
 * merge, requires the resolutions to exactly cover the current conflict set
 * (`ours` = keep main's version, `theirs` = keep the preview's; the sentinel
 * `__order__` addresses a top-level order conflict), commits the resolved
 * merge to main exactly like a semantic accept, and deletes the branch.
 *
 * @param options.expectedOursSha - pin the resolution to the conflict report
 *   the choices were made against (the report's `ours_sha`). When provided
 *   and main's content.json no longer matches, the resolve fails with
 *   CONTENT_CONFLICT instead of applying reviewed choices to unseen content.
 * @param options.expectedTheirsSha - same pin for the preview side
 *   (the report's `theirs_sha`).
 *
 * @throws {PreviewResolutionError} NO_PREVIEW / NOTHING_TO_RESOLVE /
 *   UNRESOLVED_CONFLICTS / UNKNOWN_RESOLUTIONS / DUPLICATE_RESOLUTIONS /
 *   INVALID_RESOLUTIONS / CONTENT_CONFLICT / MAIN_CONTENT_MISSING.
 */
export async function resolvePreviewConflicts(
  page: PageWithContentRepo,
  {
    actor,
    ...options
  }: {
    resolutions: MergeResolution[];
    expectedOursSha?: string;
    expectedTheirsSha?: string;
    /**
     * Who the resolved merge is recorded for (PAGES / UPDATE: `outcome:
     * 'merged'`, `semantic`, the picks applied (`auditResolutions`:
     * `resolutions`, `resolutions_count`), `auto_merged`, `new_sha`, and
     * `preview_kept` with `reason` when it applies), after it is committed;
     * `null` writes none. A refusal writes none.
     */
    actor: AuditActor | null;
  }
): Promise<ResolvePreviewResult & { audit: ServiceAudit }> {
  const result = await resolvePreviewMerge(page, options);
  const audit = await recordPageAudit(actor, page, {
    action: 'UPDATE',
    data: {
      outcome: 'merged',
      semantic: true,
      ...auditResolutions(options.resolutions),
      auto_merged: result.auto_merged,
      new_sha: result.sha,
      ...(result.preview_kept ? { preview_kept: true, reason: result.reason } : {}),
    },
  });
  return { ...result, audit };
}

async function resolvePreviewMerge(
  page: PageWithContentRepo,
  {
    resolutions,
    expectedOursSha,
    expectedTheirsSha,
  }: {
    resolutions: MergeResolution[];
    expectedOursSha?: string;
    expectedTheirsSha?: string;
  }
): Promise<ResolvePreviewResult> {
  if (!resolutions?.length) {
    throw new PreviewResolutionError(
      'No resolutions supplied — pass one {id, choose} per conflict',
      'UNRESOLVED_CONFLICTS'
    );
  }
  const chosen = indexResolutions(resolutions);

  const threeWay = await readPreviewThreeWay(page);
  if (!threeWay.comparison) {
    throw new PreviewResolutionError(
      'No pending preview for this page — nothing to resolve',
      'NO_PREVIEW'
    );
  }
  const { theirs, base } = threeWay;
  let ours = threeWay.ours;
  // P3: refuse a missing/unparseable merge base (add/add degenerate) rather
  // than apply reviewed choices over an empty base that resurrects/duplicates.
  const baseBlocks = base?.content ? parseBlocksStrict(base.content) : null;
  if (!baseBlocks) throw mergeBaseMissing();
  const theirsBlocks = extractBlocks(theirs?.content);

  if (expectedTheirsSha && (theirs?.sha ?? null) !== expectedTheirsSha) {
    throw new PreviewResolutionError(
      'The preview changed since the conflict report these choices were made against — ' +
        're-run accept for a fresh report',
      'CONTENT_CONFLICT'
    );
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    // Re-checked every attempt: a CAS-loss retry re-reads main, and choices
    // pinned to the reviewed report must not silently apply to newer content.
    if (expectedOursSha && (ours?.sha ?? null) !== expectedOursSha) {
      throw new PreviewResolutionError(
        'The live page changed since the conflict report these choices were made against — ' +
          're-run accept for a fresh report',
        'CONTENT_CONFLICT'
      );
    }
    if (!ours?.sha) throw mainContentMissing();

    const oursBlocks = extractBlocks(ours.content);
    const current = merge3Blocks(baseBlocks, oursBlocks, theirsBlocks);
    const conflictIds = new Set(current.conflicts.map(unit => unit.id));
    if (conflictIds.size === 0) {
      throw new PreviewResolutionError(
        'Nothing to resolve — the preview now merges cleanly; accept it without resolutions',
        'NOTHING_TO_RESOLVE'
      );
    }
    const missing = [...conflictIds].filter(id => !(id in chosen));
    if (missing.length > 0) {
      throw new PreviewResolutionError(
        `Every conflict needs a choice — missing: ${missing.join(', ')}`,
        'UNRESOLVED_CONFLICTS',
        missing
      );
    }
    const unknown = Object.keys(chosen).filter(id => !conflictIds.has(id));
    if (unknown.length > 0) {
      throw new PreviewResolutionError(
        `Not current conflict ids: ${unknown.join(', ')} — re-run accept for the current report`,
        'UNKNOWN_RESOLUTIONS',
        unknown
      );
    }

    const resolved = merge3Blocks(baseBlocks, oursBlocks, theirsBlocks, { resolutions: chosen });
    if (resolved.conflicts.length > 0) {
      throw new Error(
        `Resolution pass left conflicts standing (${resolved.conflicts.map(u => u.id).join(', ')}) — this is a bug`
      );
    }

    const coverImage = mergeCover(
      extractCover(base?.content),
      extractCover(ours.content),
      extractCover(theirs?.content)
    );
    try {
      const committed = await commitSemanticMergeToMain(page, resolved.merged, {
        oursSha: ours.sha,
        theirsSha: theirs?.sha ?? null,
        coverImage,
      });
      return {
        merged: true,
        semantic: true,
        auto_merged: resolved.autoMerged,
        resolved: resolutions,
        ...committed,
      };
    } catch (error: unknown) {
      if ((error as { status?: number }).status !== 409 || attempt === 1) throw error;
      // Main moved under us — re-read, re-validate the conflict set, retry once.
      ours = await readFreshOurs(page);
    }
  }
  /* c8 ignore next */
  throw new Error('unreachable');
}

// ─── Semantic merge for EDITOR saves (plan §3b Phase 7.5) ────────────────────

/**
 * Fallback conflict for the save-merge path: carries `status: 409` so the
 * existing route handling (the "page changed — reload" banner) applies
 * unchanged. Thrown when no trustworthy 3-way exists (base blob unreadable,
 * main's content.json gone) or when the CAS retry lost twice.
 */
export class PageSaveConflictError extends Error {
  status = 409 as const;
  code = 'CONTENT_CONFLICT' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PageSaveConflictError';
  }
}

/** Strict content.json parse — wrapper or legacy bare array; anything else null. */
const parseBlocksStrict = (content: string) => parseStoredBlocks<BlockNode>(content);

export interface SavePageMergeArgs {
  /** The editor's conflict token — content.json's blob sha when the editor read it (the 3-way base). */
  baseSha: string;
  /** Chooser decisions from a prior conflict report (save re-submit). */
  resolutions?: MergeResolution[];
  /**
   * Pin to the conflict report the resolutions were reviewed against (its
   * `ours_sha`). When main's content.json no longer matches, the save fails
   * with CONTENT_CONFLICT instead of applying reviewed choices to unseen
   * content.
   */
  expectedOursSha?: string;
  message?: string;
}

export type SavePageMergeResult =
  | {
      merged: true;
      /** content.json's new blob sha — the editor's fresh conflict token. */
      sha: string;
      commit: string;
      /**
       * The merged blocks as committed — the editor must adopt this document
       * (its own local copy lacks the folded-in concurrent changes, and a
       * fresh token over a stale document would clobber them on the NEXT save).
       */
      document: unknown[];
      /** Block-level changes (both sides) that merged without a conflict. */
      auto_merged: number;
      /** Concurrent (main-side) block changes folded into this save — the toast count. */
      concurrent: number;
    }
  | {
      merged: false;
      conflict: true;
      /** ONLY the true collisions (incl. the `__order__` sentinel). */
      units: BlockMergeConflict[];
      auto_merged: number;
      /** Main's content.json sha the report was built from — the resolution pin. */
      ours_sha: string;
    };

/**
 * Read + parse the save-merge base: the document at the editor's conflict
 * token, fetched content-addressed via ContentService.getBlobContent. A
 * failed or unparseable read means no trustworthy 3-way exists — throw the
 * fallback conflict rather than merging against a guessed base.
 *
 * @throws {PageSaveConflictError}
 */
async function readSaveMergeBase(page: PageWithContentRepo, baseSha: string): Promise<BlockNode[]> {
  const { gitOrganization, repo } = contentRepoFor(page);
  let baseFile: { content: string } | null = null;
  try {
    baseFile = await ContentService.getBlobContent({ gitOrganization, repo, sha: baseSha });
  } catch (error: unknown) {
    console.warn(
      `[pageContent.saveMerge] Base blob read failed for ${repo}@${baseSha}:`,
      error instanceof Error ? error.message : String(error)
    );
  }
  const baseBlocks = baseFile ? parseBlocksStrict(baseFile.content) : null;
  if (!baseBlocks) {
    throw new PageSaveConflictError('This page changed since it was read — reload before saving');
  }
  return baseBlocks;
}

/**
 * Save an editor's posted blocks over a stale conflict token by 3-way
 * semantic merge (plan §3b Phase 7.5). The token IS the merge base: it is
 * content.json's blob sha at editor-load time, fetched content-addressed via
 * ContentService.getBlobContent. ours = fresh main, theirs = the posted
 * blocks. Zero collisions → the merged document is committed (CAS'd on
 * main's pre-write sha, main's current coverImage preserved) and the save
 * succeeds with the concurrent-change count; true collisions → a structured
 * per-unit report for the editor's conflict chooser. The client re-submits
 * the SAME posted blocks plus resolutions and the report's `ours_sha` pin.
 *
 * @throws {PageTermNotInClassroomError} the merged document (after any
 *   resolutions) adds a lexicon term mark (one main does not hold) that is not
 *   a term of the page's classroom; nothing is written.
 * @throws {PageSaveConflictError} fallback to the plain 409 reload flow.
 * @throws {PreviewResolutionError} CONTENT_CONFLICT (ours pin stale) /
 *   NOTHING_TO_RESOLVE / UNRESOLVED_CONFLICTS / UNKNOWN_RESOLUTIONS /
 *   DUPLICATE_RESOLUTIONS / INVALID_RESOLUTIONS.
 */
export async function savePageContentWithMerge(
  page: PageWithContentRepo,
  theirs: unknown[],
  { baseSha, resolutions, expectedOursSha, message }: SavePageMergeArgs
): Promise<SavePageMergeResult> {
  const baseBlocks = await readSaveMergeBase(page, baseSha);
  return runSaveMerge(page, theirs, baseBlocks, { resolutions, expectedOursSha, message });
}

/**
 * The save-merge core shared by the whole-document entry
 * (savePageContentWithMerge) and the ops entry (savePageContentFromOps):
 * 3-way merge of base (the token's document) / ours (fresh main) / theirs
 * (the posted or materialized document), the resolutions validation, the
 * concurrent-change count, and the CAS'd commit with one retry.
 *
 * Every term mark the document about to be committed (merged, resolutions
 * applied) adds to ours, main as read on each attempt, must be a term of the
 * page's classroom (`PageTermNotInClassroomError`); never checked against the
 * base, whose sha the client names. So a block the merge takes from main keeps
 * main's marks, and a conflict is reported before anything is refused: the
 * person's choice decides what is committed.
 */
async function runSaveMerge(
  page: PageWithContentRepo,
  theirs: unknown[],
  baseBlocks: BlockNode[],
  {
    resolutions,
    expectedOursSha,
    message,
  }: Pick<SavePageMergeArgs, 'resolutions' | 'expectedOursSha' | 'message'>
): Promise<SavePageMergeResult> {
  const { gitOrganization, repo } = contentRepoFor(page);
  const path = `${page.content_path}/content.json`;

  // `theirs` is the only side that came from a browser (or from an MCP caller),
  // so it is the only side that can be carrying a signed URL. `ours` was just
  // read from the repo and `base` from a commit — both are already canonical.
  // Done once, outside the CAS retry loop: a retry re-reads main, it does not
  // re-receive the posted document.
  theirs = await canonicalizePageBlocks(page, theirs);

  const chosen = resolutions ? indexResolutions(resolutions) : null;

  for (let attempt = 0; attempt < 2; attempt++) {
    // Ours = fresh main. skipCache REQUIRED — this read pins the CAS sha.
    const ours = await ContentService.getContent({ gitOrganization, repo, path, skipCache: true });

    // Re-checked every attempt: a CAS-loss retry re-reads main, and choices
    // reviewed against one report must not silently apply to newer content.
    if (expectedOursSha && (ours?.sha ?? null) !== expectedOursSha) {
      throw new PreviewResolutionError(
        'The page changed since the conflict report these choices were made against — ' +
          'save again for a fresh report',
        'CONTENT_CONFLICT'
      );
    }

    const oursBlocks = ours ? parseBlocksStrict(ours.content) : null;
    if (!ours || !oursBlocks) {
      // content.json deleted or unreadable on main: no CAS anchor, no 3-way.
      throw new PageSaveConflictError(
        'content.json no longer exists — reload the page before saving'
      );
    }

    if (chosen) {
      // The resolutions must exactly cover the CURRENT conflict set (same
      // validation as resolvePreviewConflicts).
      const current = merge3Blocks(baseBlocks, oursBlocks, theirs);
      const conflictIds = new Set(current.conflicts.map(unit => unit.id));
      if (conflictIds.size === 0) {
        throw new PreviewResolutionError(
          'Nothing to resolve — the save now merges cleanly; save again without resolutions',
          'NOTHING_TO_RESOLVE'
        );
      }
      const missing = [...conflictIds].filter(id => !(id in chosen));
      if (missing.length > 0) {
        throw new PreviewResolutionError(
          `Every conflict needs a choice — missing: ${missing.join(', ')}`,
          'UNRESOLVED_CONFLICTS',
          missing
        );
      }
      const unknown = Object.keys(chosen).filter(id => !conflictIds.has(id));
      if (unknown.length > 0) {
        throw new PreviewResolutionError(
          `Not current conflict ids: ${unknown.join(', ')} — save again for the current report`,
          'UNKNOWN_RESOLUTIONS',
          unknown
        );
      }
    }

    const merge = merge3Blocks(
      baseBlocks,
      oursBlocks,
      theirs,
      chosen ? { resolutions: chosen } : {}
    );
    if (merge.conflicts.length > 0) {
      if (chosen) {
        throw new Error(
          `Resolution pass left conflicts standing (${merge.conflicts.map(u => u.id).join(', ')}) — this is a bug`
        );
      }
      return {
        merged: false,
        conflict: true,
        units: merge.conflicts,
        auto_merged: merge.autoMerged,
        ours_sha: ours.sha,
      };
    }

    // Concurrent (main-side) changes folded into this save: a theirs-less
    // merge (theirs = base) counts exactly the blocks ours changed vs base.
    const concurrent = merge3Blocks(baseBlocks, oursBlocks, baseBlocks).autoMerged;

    // Commit message: a resolution pass or a genuine concurrent fold-in is
    // recorded distinctly so the git history isn't indistinguishable from a
    // plain save (the routes no longer override with a plain message — plan
    // "commit-message" finding). A clean save with no concurrency and no
    // resolutions keeps the plain message (nothing was actually merged).
    const resolvedCount = chosen ? Object.keys(chosen).length : 0;
    const committedMessage =
      message ??
      (resolvedCount > 0
        ? `Update page (merged; resolved ${resolvedCount} conflict${resolvedCount === 1 ? '' : 's'}): ${page.title}`
        : concurrent > 0
          ? `Update page (merged): ${page.title}`
          : `Update page: ${page.title}`);

    // Both sides can be individually valid and still merge into a document
    // that isn't (each deletes a different column of the same three-column
    // row). Normalize once, so the commit and the document handed back to the
    // client are the same blocks — the client adopts what main now holds.
    const merged = normalizeBlockStructure(merge.merged);
    // The term rule, on exactly what is written: whatever the save brings, a
    // chosen resolution, or a base block it carries over (a child kept under
    // an updated parent) adds no mark, beyond main's, that is not a term of
    // this page's classroom.
    await assertTermMarksForPage(page, merged, oursBlocks);

    try {
      const saved = await commitPageContent(page, merged, {
        // Preserve main's CURRENT cover explicitly (the editor save carries no
        // cover; passing it avoids savePageContent's extra preserve re-read).
        coverImage: extractCover(ours.content),
        expectedSha: ours.sha,
        message: committedMessage,
      });
      return {
        merged: true,
        sha: saved.sha,
        commit: saved.commit,
        document: merged,
        auto_merged: merge.autoMerged,
        concurrent,
      };
    } catch (error: unknown) {
      if ((error as { status?: number }).status !== 409 || attempt === 1) throw error;
      // Main moved mid-commit — one retry re-runs the 3-way against fresh ours.
    }
  }
  /* c8 ignore next */
  throw new Error('unreachable');
}

// ─── Ops saves (diff-at-save) ────────────────────────────────────────────────

/**
 * Typed refusal for an ops save whose operations don't apply to the document
 * at base_sha (unknown block id or anchor, bad position, malformed op). The
 * client's recovery is ONE whole-document save of its current editor content —
 * that path needs no base to replay against. Carries `status: 409` so an
 * unhandled propagation degrades to the reload-banner flow, never a 500.
 */
export class PageOpsBaseMismatchError extends Error {
  status = 409 as const;
  code = 'OPS_BASE_MISMATCH' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PageOpsBaseMismatchError';
  }
}

export interface SavePageOpsArgs extends SavePageMergeArgs {
  /**
   * Block operations the client diffed against the document at baseSha.
   * Ids and positions resolve against that BASE document.
   */
  ops: BlockOp[];
}

export type SavePageOpsResult =
  | (Omit<Extract<SavePageMergeResult, { merged: true }>, 'document'> & {
      /**
       * The merged blocks as committed, when they differ from the
       * ops-materialized document (concurrent main-side changes folded in, or
       * server-side id re-mints) — the editor must adopt them. `null` = the
       * committed document is exactly base+ops, i.e. the document the client
       * already shows; no adoption/remount needed.
       */
      document: unknown[] | null;
    })
  | Extract<SavePageMergeResult, { merged: false }>;

/**
 * Save an editor's diff-at-save block operations: materialize
 * `theirs = applyBlockOps(base, ops)` where base is the document at the
 * editor's conflict token (same blob-addressed base as
 * savePageContentWithMerge), then run the SAME 3-way merge/commit/report/
 * resolutions machinery. Untouched blocks never transmit, and concurrent
 * saves to different blocks auto-merge by construction. coverImage: ops
 * never carry it — main's current cover is preserved exactly like the
 * whole-document merge path.
 *
 * A conflict report's chooser re-submit carries the SAME ops plus
 * resolutions and the report's `ours_sha` pin.
 *
 * @throws {PageTermNotInClassroomError} the merged document (after any
 *   resolutions) adds a lexicon term mark (one main does not hold) that is not
 *   a term of the page's classroom; nothing is written.
 * @throws {PageOpsBaseMismatchError} the ops don't apply to the document at
 *   baseSha — the client falls back to one whole-document save.
 * @throws {PageSaveConflictError} unreadable base → the plain 409 reload flow.
 * @throws {PreviewResolutionError} same resolution-validation errors as
 *   savePageContentWithMerge.
 */
export async function savePageContentFromOps(
  page: PageWithContentRepo,
  { ops, baseSha, resolutions, expectedOursSha, message }: SavePageOpsArgs
): Promise<SavePageOpsResult> {
  const baseBlocks = await readSaveMergeBase(page, baseSha);

  // Materialize theirs = base + ops. Any BlockOpError (unknown id/anchor —
  // the client diffed against a different document than the token names — or
  // a malformed op) is the typed mismatch, NOT a merge conflict.
  let theirs: unknown[];
  let reminted = 0;
  try {
    theirs = applyBlockOps(baseBlocks, ops, { onIdRemint: () => reminted++ });
  } catch (error: unknown) {
    if (error instanceof BlockOpError) {
      throw new PageOpsBaseMismatchError(
        `Ops do not apply to the document at base_sha — ${error.message}`
      );
    }
    throw error;
  }

  const result = await runSaveMerge(page, theirs, baseBlocks, {
    resolutions,
    expectedOursSha,
    message,
  });
  if (!result.merged) return result;

  // Adoption signal: when the committed document is exactly the materialized
  // base+ops, the client's editor already shows it — `document: null` skips
  // the adopt/remount (a clean ops save must not cost cursor position).
  // Compared against ensureBlockIds(theirs) because the merge engine fills
  // missing ids on every side; any server-side id re-mint forces adoption
  // (the client's copy carries the pre-remint ids).
  const unchanged =
    reminted === 0 && canonicalJson(result.document) === canonicalJson(ensureBlockIds(theirs));
  return unchanged ? { ...result, document: null } : result;
}

/**
 * Discard the page's preview branch (delete it; main is untouched).
 * 404-tolerant: an already-gone branch reports `existed: false` instead of
 * throwing (GitHub answers 422 "Reference does not exist" — some proxies 404).
 *
 * A branch that was deleted writes one audit row for `actor` (PAGES / DELETE,
 * `existed: true`); one already gone deleted nothing and writes none. The
 * accepts that delete the branch once it is merged pass `actor: null`: their
 * own row records the accept.
 */
export async function discardPreview(
  page: PageWithContentRepo,
  { actor }: { actor: AuditActor | null }
): Promise<{ discarded: true; existed: boolean; audit: ServiceAudit }> {
  const { gitOrganization, repo } = contentRepoFor(page);
  const branch = previewBranchName(page.content_path);

  try {
    await ContentService.deleteBranch({ gitOrganization, repo, branch });
  } catch (error: unknown) {
    const status = (error as { status?: number }).status;
    if (status === 404 || status === 422) {
      return { discarded: true, existed: false, audit: NO_SERVICE_AUDIT };
    }
    throw error;
  }
  const audit = await recordPageAudit(actor, page, {
    action: 'DELETE',
    data: { existed: true },
  });
  return { discarded: true, existed: true, audit };
}

// ─── 3-way block diff (conflict reporting) ───────────────────────────────────

/** Sentinel unit id for a top-level ordering conflict. */
export const ORDER_CONFLICT_ID = '__order__';

const idsOf = (blocks: BlockNode[]): string[] =>
  blocks.map(block => block?.id).filter((id): id is string => typeof id === 'string');

// NOTE (plan §7 P10): the Level-1 `diffBlockUnits` walker was removed here — it
// had zero production callers after Phase 7 (accept/save conflict reports come
// straight from merge3Blocks' `conflicts`), and its raw-string unit comparison
// diverged from the shipping engine's canonical, serialization-tolerant merge
// (re-adopting it would regress the Phase 7.5 phantom-conflict fix). The
// authoritative 3-way is `merge3Blocks` below.

// ─── merge3Blocks — semantic 3-way merge (Phase 7) ───────────────────────────

/** A true collision the semantic merge cannot decide. Same shape as
 * PreviewConflictUnit (absent ours/theirs = deleted on that side; the
 * `__order__` sentinel carries id arrays) plus the machine-readable reason. */
export interface BlockMergeConflict extends PreviewConflictUnit {
  reason: 'content' | 'delete_vs_edit' | 'both_added' | 'order';
}

export interface BlockMergeResult {
  /**
   * The merged document. Fully authoritative when `conflicts` is empty; while
   * conflicts are pending, conflicted units carry the theirs side (or ours
   * when theirs deleted) provisionally.
   */
  merged: unknown[];
  conflicts: BlockMergeConflict[];
  /** Block-level changes (edits/adds/deletes) that merged without a conflict. */
  autoMerged: number;
}

/**
 * Semantic 3-way merge of a BlockNote document by TOP-LEVEL block id
 * (base = merge-base, ours = main, theirs = preview). Pure. The unit is the
 * top-level block — its `children` subtree rides with it and compares
 * deep-equal (a slide-style per-child merge does not apply to pages).
 *
 * Rules (mirroring the deck engine):
 * - changed on one side only → take that side; identical changes → take either
 * - changed differently on both sides → conflict
 * - added on a side → keep (position woven from that side's order)
 * - deleted on one side + unchanged other → the delete wins
 * - deleted on one side + edited other → conflict (side absent = deleted)
 * - top-level order 3-way merged; both reordered differently → the
 *   `__order__` sentinel conflict
 * - a CROSS-SCOPE MOVE (an id that is top-level on one side but nested inside
 *   a block's subtree on another) merges as its own top-level unit: each
 *   side's copy is harvested from wherever it lives and the nested copies are
 *   stripped from their old parents, so a parent conflict card never carries
 *   a block with an independent fate — and a resolution can never commit a
 *   duplicated id. A move-out on one side + an edit-in-place on the other
 *   auto-merges (the edit follows the moved block).
 *
 * Ids are the merge identity: blocks missing one get the deterministic
 * derived id first (identical unedited blocks derive identical ids across
 * versions, so they still align).
 *
 * @param opts.resolutions - chooser decisions keyed by conflict id
 *   (`ours` = main's version, `theirs` = the preview's); a resolved conflict
 *   is applied and not reported.
 */
export function merge3Blocks(
  base: unknown[],
  ours: unknown[],
  theirs: unknown[],
  opts: { resolutions?: Record<string, MergeChoice> } = {}
): BlockMergeResult {
  const resolutions = opts.resolutions ?? {};
  const b = ensureBlockIds((base ?? []) as BlockNode[]) as BlockNode[];
  const o = ensureBlockIds((ours ?? []) as BlockNode[]) as BlockNode[];
  const t = ensureBlockIds((theirs ?? []) as BlockNode[]) as BlockNode[];

  const byId = (blocks: BlockNode[]): Map<string, { block: BlockNode; index: number }> => {
    const map = new Map<string, { block: BlockNode; index: number }>();
    blocks.forEach((block, index) => {
      if (block && typeof block.id === 'string' && !map.has(block.id)) {
        map.set(block.id, { block, index });
      }
    });
    return map;
  };

  // ── Cross-scope moves ──
  // Ids that are top-level on one side and nested on another are promoted to
  // top-level units everywhere they exist; the nested copies are stripped.
  const nestedById = (blocks: BlockNode[]): Map<string, BlockNode> => {
    const map = new Map<string, BlockNode>();
    const walk = (list: BlockNode[]): void => {
      for (const node of list) {
        if (!node || typeof node !== 'object') continue;
        if (typeof node.id === 'string' && node.id && !map.has(node.id)) {
          map.set(node.id, node);
        }
        if (Array.isArray(node.children)) walk(node.children);
      }
    };
    for (const top of blocks) {
      if (top && Array.isArray(top.children)) walk(top.children);
    }
    return map;
  };
  const topLevelIds = new Set([...idsOf(b), ...idsOf(o), ...idsOf(t)]);
  const nestedSides = [nestedById(b), nestedById(o), nestedById(t)];
  const escapedIds = new Set(
    [...topLevelIds].filter(id => nestedSides.some(nested => nested.has(id)))
  );
  if (escapedIds.size > 0) {
    const stripNested = (blocks: BlockNode[]): void => {
      const prune = (list: BlockNode[]): void => {
        for (let i = list.length - 1; i >= 0; i--) {
          const node = list[i];
          if (!node || typeof node !== 'object') continue;
          if (typeof node.id === 'string' && escapedIds.has(node.id)) {
            list.splice(i, 1);
            continue;
          }
          if (Array.isArray(node.children)) prune(node.children);
        }
      };
      for (const top of blocks) {
        if (top && Array.isArray(top.children)) prune(top.children);
      }
    };
    stripNested(b);
    stripNested(o);
    stripNested(t);
  }

  const bMap = byId(b);
  const oMap = byId(o);
  const tMap = byId(t);

  if (escapedIds.size > 0) {
    // Promote each escaped id to a synthetic top-level entry on the sides
    // where it only existed nested (its harvested copy is that side's
    // version). Display index comes from wherever it is genuinely top-level.
    const maps = [bMap, oMap, tMap] as const;
    for (const id of escapedIds) {
      const displayIndex = tMap.get(id)?.index ?? oMap.get(id)?.index ?? bMap.get(id)?.index ?? -1;
      maps.forEach((map, side) => {
        const harvested = nestedSides[side].get(id);
        if (!map.has(id) && harvested) {
          map.set(id, { block: harvested, index: displayIndex });
        }
      });
    }
  }

  const seen = new Set<string>();
  const allIds = [...tMap.keys(), ...oMap.keys(), ...bMap.keys()].filter(id => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });

  const sig = (entry: { block: BlockNode } | undefined): string =>
    entry ? canonicalJson(entry.block) : 'absent';

  const conflicts: BlockMergeConflict[] = [];
  let autoMerged = 0;
  /** Survivors: id → the block the merged doc carries (chosen or provisional). */
  const kept = new Map<string, BlockNode>();
  /** Ids that were (initially) conflicts — resolved or not (dedupe preference). */
  const conflictedIds = new Set<string>();

  for (const id of allIds) {
    const inB = bMap.get(id);
    const inO = oMap.get(id);
    const inT = tMap.get(id);

    const makeEntry = (reason: BlockMergeConflict['reason']): BlockMergeConflict => ({
      id,
      index: inT?.index ?? inO?.index ?? inB?.index ?? -1,
      reason,
      ...(inO ? { ours: structuredClone(inO.block) } : {}),
      ...(inT ? { theirs: structuredClone(inT.block) } : {}),
      ...(inB ? { base: structuredClone(inB.block) } : {}),
    });

    type Fate =
      | { kind: 'drop' }
      | { kind: 'keep'; block: BlockNode }
      | { kind: 'conflict'; entry: BlockMergeConflict; provisional: BlockNode };
    let fate: Fate;

    if (inB && inO && inT) {
      const oursChanged = sig(inO) !== sig(inB);
      const theirsChanged = sig(inT) !== sig(inB);
      if (!oursChanged && !theirsChanged) fate = { kind: 'keep', block: inB.block };
      else if (oursChanged && !theirsChanged) {
        fate = { kind: 'keep', block: inO.block };
        autoMerged++;
      } else if (!oursChanged && theirsChanged) {
        fate = { kind: 'keep', block: inT.block };
        autoMerged++;
      } else if (sig(inO) === sig(inT)) {
        fate = { kind: 'keep', block: inO.block }; // identical edits
        autoMerged++;
      } else {
        fate = { kind: 'conflict', entry: makeEntry('content'), provisional: inT.block };
      }
    } else if (inB && !inO && !inT) {
      fate = { kind: 'drop' }; // deleted on both sides
      autoMerged++;
    } else if (inB && !inO && inT) {
      // Deleted on ours (main).
      if (sig(inT) === sig(inB)) {
        fate = { kind: 'drop' }; // the delete wins over an unchanged block
        autoMerged++;
      } else {
        fate = { kind: 'conflict', entry: makeEntry('delete_vs_edit'), provisional: inT.block };
      }
    } else if (inB && inO && !inT) {
      // Deleted on theirs (the preview).
      if (sig(inO) === sig(inB)) {
        fate = { kind: 'drop' };
        autoMerged++;
      } else {
        fate = { kind: 'conflict', entry: makeEntry('delete_vs_edit'), provisional: inO.block };
      }
    } else if (!inB && inO && !inT) {
      fate = { kind: 'keep', block: inO.block }; // added on main
      autoMerged++;
    } else if (!inB && !inO && inT) {
      fate = { kind: 'keep', block: inT.block }; // added on the preview
      autoMerged++;
    } else if (sig(inO) === sig(inT)) {
      fate = { kind: 'keep', block: inO!.block }; // added identically on both
      autoMerged++;
    } else {
      fate = { kind: 'conflict', entry: makeEntry('both_added'), provisional: inT!.block };
    }

    if (fate.kind === 'conflict') conflictedIds.add(id);
    const choice = resolutions[id];
    if (fate.kind === 'conflict' && choice) {
      const chosenBlock = (choice === 'ours' ? fate.entry.ours : fate.entry.theirs) as
        | BlockNode
        | undefined;
      fate = chosenBlock == null ? { kind: 'drop' } : { kind: 'keep', block: chosenBlock };
    }

    if (fate.kind === 'keep') {
      kept.set(id, fate.block);
    } else if (fate.kind === 'conflict') {
      kept.set(id, fate.provisional);
      conflicts.push(fate.entry);
    }
  }

  // Top-level order: 3-way sequence merge with the survivors as members.
  const members = new Set(kept.keys());
  const seq = mergeIdSequence3(
    idsOf(b),
    idsOf(o),
    idsOf(t),
    members,
    resolutions[ORDER_CONFLICT_ID]
  );
  let order: string[];
  if (seq.conflict) {
    conflicts.push({
      id: ORDER_CONFLICT_ID,
      index: -1,
      reason: 'order',
      base: seq.base,
      ours: seq.ours,
      theirs: seq.theirs,
    });
    order = seq.provisional;
  } else {
    order = seq.order;
  }
  // Safety net: every survivor must land somewhere.
  for (const id of members) {
    if (!order.includes(id)) order.push(id);
  }

  const merged = order.map(id => structuredClone(kept.get(id)!));

  // Final safety assertion: no id may appear twice anywhere in the assembled
  // document (a duplicate committed to main corrupts the page for every
  // future merge and confuses id-addressed applies). Unreachable through the
  // cross-scope-move promotion above, but deeply-nested cross-parent moves
  // could still smuggle two copies in. Preference goes to the copy inside a
  // conflict unit's subtree — that copy is what the chooser card showed.
  const duplicateIds = dedupeMergedTreeIds(merged, conflictedIds);
  if (duplicateIds.length > 0) {
    console.warn(
      `[pageContent.merge3Blocks] merged document carried duplicate block id(s) ` +
        `${duplicateIds.join(', ')} — kept the conflict-resolution copy and dropped the stale one(s)`
    );
  }

  return { merged, conflicts, autoMerged };
}

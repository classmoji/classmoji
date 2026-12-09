/**
 * deckPreview.service.ts — deck preview-branch lifecycle (content-tools plan §3b).
 *
 * Mirrors the pages preview helpers (pageContent.service) for slide decks.
 * One singleton preview branch per deck, named `preview/<content_path>`.
 * Preview branches carry SOURCE FILES ONLY (deck.json — never index.html):
 * saveDeck enforces that on write, and accept regenerates the artifact.
 *
 * Accept = GitHub merge (main ← preview) → on a clean merge, regenerate
 * index.html on main FROM THE MERGED deck.json (CAS'd on its sha via
 * uploadBatch verifyBaseTree) → delete the branch. On a git-level conflict,
 * the semantic 3-way merge takes over (merge3Units: base = merge-base,
 * ours = main, theirs = preview): zero true collisions → the auto-merged deck
 * is committed to main via saveDeck and the branch deleted; genuine
 * collisions → structured per-unit report (branch kept) that the caller
 * resolves via resolveDeckPreviewConflicts or by re-applying.
 *
 * Discard = delete the branch; main untouched.
 */

import getPrisma from '@classmoji/database';
import { ContentService } from '../content/ContentService.ts';
import { NATIVE_NO_BRANCHES } from '../content/nativeContent.ts';
import { isNativeOrg, NativeClassroomError } from '@classmoji/utils';
import {
  NO_SERVICE_AUDIT,
  logAuditMiss,
  recordForActor,
  type ActorAuditRow,
  type AuditActor,
  type ServiceAudit,
} from '../classmoji/audit.service.ts';
import { auditResolutions } from '../classmoji/auditLabel.ts';
import { recordContentAssets } from '../classmoji/contentAssets.service.ts';
import { warmContentText } from '../classmoji/contentDelivery.service.ts';
import { enqueueDeckThumbnail } from '../classmoji/deckThumbnail.service.ts';
import { indexOneFile } from '../classmoji/contentIndex.service.ts';
import { generateDeckHtml, type DeckThemeUrls } from './deckHtml.ts';
import { assertDeckSlide } from './slideSource.ts';
import {
  indexResolutions,
  merge3Units,
  PreviewResolutionError,
  splitDeckConflicts,
  type DeckMergeConflict,
  type MergeResolution,
} from './deckMerge.ts';
import {
  DeckConflictError,
  deckWarmContext,
  previewBranchName,
  resolveSlideRepoContext,
  saveDeck,
  type SlideContentTarget,
} from './slideContent.service.ts';
import type { DeckJson, DeckSlide } from './deckTypes.ts';

const THEMES_FOLDER = '.slidesthemes';

// ─────────────────────────────────────────────────────────────────────────────
// Status
// ─────────────────────────────────────────────────────────────────────────────

export interface DeckPreviewStatus {
  exists: boolean;
  /** Commits the preview branch has that main lacks (present iff exists). */
  commits_ahead?: number;
  /** Committer date (ISO) of the oldest preview-only commit — the preview's age. */
  oldest_commit_at?: string;
}

/**
 * Report whether the deck's preview branch exists and how far ahead of main
 * it is. A 404 from the compare (branch absent) → `{ exists: false }`.
 */
export async function getDeckPreviewStatus(slide: SlideContentTarget): Promise<DeckPreviewStatus> {
  const { gitOrganization, repo } = resolveSlideRepoContext(slide);
  const comparison = await ContentService.compareBranches({
    gitOrganization,
    repo,
    base: 'main',
    head: previewBranchName(slide.content_path),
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

// ─────────────────────────────────────────────────────────────────────────────
// Create / extend
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Ensure the deck's preview branch exists, creating it from main's current
 * HEAD when absent. Existing branches are left untouched (stacking — a
 * multi-step agent session accumulates commits on one preview).
 *
 * Main's HEAD sha comes from comparing main against itself (the compare
 * payload's base commit), avoiding a separate refs read.
 */
export async function ensureDeckPreviewBranch(
  slide: SlideContentTarget
): Promise<{ branch: string; created: boolean }> {
  assertDeckSlide(slide, 'Previewing deck edits');
  const { gitOrganization, repo } = resolveSlideRepoContext(slide);
  const branch = previewBranchName(slide.content_path);
  // A git-less classroom has no branches: a preview is refused before any read.
  if (isNativeOrg(gitOrganization)) throw new NativeClassroomError(NATIVE_NO_BRANCHES);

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

// ─────────────────────────────────────────────────────────────────────────────
// Accept
// ─────────────────────────────────────────────────────────────────────────────

export type AcceptDeckPreviewResult =
  | {
      merged: true;
      /** Merged deck.json's blob sha on main — the fresh expected_sha for future applies (null when unreadable). */
      sha: string | null;
      /** false when regeneration was skipped (concurrent writer already regenerated, or merged deck unreadable). */
      html_regenerated: boolean;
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
      /**
       * ONLY the true collisions (everything else auto-merges on accept):
       * per-slide conflicts, per-stack child-order conflicts
       * (`__order__:<stackId>`), and the `__meta__` sentinel.
       */
      units: DeckMergeConflict[];
      /** Present when both sides reordered the root slide sequence differently (conflict id `__order__`). */
      order_conflict?: { base: string[]; ours: string[]; theirs: string[] };
      /**
       * Lightweight render of every slide referenced by an order / child-order
       * (and placement) conflict, keyed by slide id — lets the chooser draw the
       * two orderings as visual filmstrips instead of raw id lists. In a pure
       * ordering conflict a slide's CONTENT is identical on both sides, so it is
       * rendered ONCE here and shown in both orderings. Absent when no ordering
       * conflict is present. See DeckUnitPreview for the per-slide shape.
       */
      unit_previews?: Record<string, DeckUnitPreview>;
      /** Changes the semantic layer can merge without a decision. */
      auto_merged: number;
      ours_sha: string | null;
      theirs_sha: string | null;
    };

/**
 * A slide as the order-conflict filmstrip renders it (built from the ours deck,
 * falling back to theirs for ids only present there).
 */
export interface DeckUnitPreview {
  /** Dotted position in the source deck ('4' or '4.2'). */
  index: string;
  /** First heading / text, ≤60 chars (empty when the slide carries no text). */
  title: string;
  /**
   * Renderable slide html (stack containers: children joined like the chooser's
   * SlideFrame). OMITTED for slides whose html exceeds ~50KB — the card falls
   * back to the index + title so the payload never balloons.
   */
  html?: string;
}

/** Slides whose rendered html exceeds this drop `html` (title-only fallback). */
const UNIT_PREVIEW_HTML_CAP = 50 * 1024;

/** Result of resolveDeckPreviewConflicts: the resolved merge committed to main. */
export interface ResolveDeckPreviewResult {
  merged: true;
  semantic: true;
  /** The new deck.json blob sha on main — the fresh expected_sha. */
  sha: string | null;
  html_regenerated: true;
  auto_merged: number;
  /** The applied choices, echoed for auditing. */
  resolved: MergeResolution[];
  preview_kept?: boolean;
  reason?: string;
}

/** Parse a deck.json body into a DeckJson; malformed/missing → empty deck (diff-only use). */
function parseDeckForDiff(content: string | null | undefined): DeckJson {
  const empty: DeckJson = { version: 1, theme: 'white', codeTheme: 'github', slides: [] };
  if (!content) return empty;
  try {
    const parsed = JSON.parse(content) as DeckJson;
    if (parsed?.version === 1 && Array.isArray(parsed.slides)) return parsed;
  } catch {
    // Malformed JSON — treat as empty for diff purposes
  }
  return empty;
}

/**
 * STRICT parse for the merge BASE: null when the deck.json is missing or
 * unparseable. Unlike parseDeckForDiff, the base is NEVER degraded to an empty
 * deck — see baseDeckUnavailable for why.
 */
function parseBaseDeckStrict(content: string | null | undefined): DeckJson | null {
  if (!content) return null;
  try {
    const parsed = JSON.parse(content) as DeckJson;
    if (parsed?.version === 1 && Array.isArray(parsed.slides)) return parsed;
  } catch {
    // Malformed — reported as unavailable by the caller.
  }
  return null;
}

/**
 * Accept the deck's preview: merge the preview branch into main via the
 * GitHub merge API, regenerate the index.html artifact on main from the
 * MERGED deck.json, then delete the branch — unless a concurrent stacking
 * apply landed on the branch after the merge snapshot, in which case the
 * branch is KEPT (deleting it would discard the newer edits) and the result
 * carries `preview_kept: true` with a reason.
 *
 * Regeneration mechanics (§3b): the merged deck.json is read from main with
 * skipCache, rendered via generateDeckHtml (theme URLs come from the caller's
 * `resolveThemeUrls` — the service never resolves themes itself), and written
 * as a single-file uploadBatch whose verifyBaseTree hook pins deck.json's
 * merged sha — a concurrent saveDeck between merge and regenerate surfaces as
 * a conflict instead of clobbering, and since that concurrent save already
 * regenerated the artifact itself, the accept simply skips regeneration.
 *
 * On a git-level conflict, the semantic 3-way merge (merge3Units) takes over:
 * zero true collisions → the auto-merged deck is committed to main and the
 * branch deleted (result carries `semantic: true`); genuine collisions →
 * structured per-unit report (branch kept) with ONLY the units needing a
 * decision plus the auto_merged count.
 */
export async function acceptDeckPreview(
  slide: SlideContentTarget,
  {
    actor,
    ...options
  }: {
    /** Resolver for shared:/custom: theme URLs, called with the MERGED deck. */
    resolveThemeUrls?: (deck: DeckJson) => Promise<DeckThemeUrls | undefined>;
    /**
     * Who a merge is recorded for (SLIDES / UPDATE: `outcome`, `new_sha`,
     * `html_regenerated`, and `semantic` with `auto_merged`, `preview_kept`
     * with `reason` when they apply), after it is committed: `outcome:
     * 'merged'`, or `'no_changes'` when main already held everything the
     * preview had (the provider answered that there was nothing to merge; a
     * merge without a merge commit sha still changed main). A step that fails
     * after the commit still writes the row, with `step_failed` naming the
     * step, and its error is then thrown as it came. A conflict merged nothing and writes
     * none, nor does `null`.
     */
    actor: AuditActor | null;
  }
): Promise<AcceptDeckPreviewResult & { audit: ServiceAudit }> {
  const progress = startedMerge();
  let result: AcceptDeckPreviewResult;
  try {
    result = await mergeDeckPreviewIntoMain(slide, options, progress);
  } catch (error: unknown) {
    await recordUnfinishedMerge(actor, slide, progress);
    throw error;
  }
  const audit = result.merged
    ? await recordDeckAudit(actor, slide, {
        action: 'UPDATE',
        data: {
          outcome: result.semantic || progress.mergeCommit ? 'merged' : 'no_changes',
          new_sha: result.sha,
          html_regenerated: result.html_regenerated,
          ...(result.semantic ? { semantic: true, auto_merged: result.auto_merged } : {}),
          ...(result.preview_kept ? { preview_kept: true, reason: result.reason } : {}),
        },
      })
    : NO_SERVICE_AUDIT;
  return { ...result, audit };
}

/** A step of an accept or a resolve that runs after its commit. */
type DeckMergeStep = 'read_merged_deck' | 'regenerate_html' | 'record_commit';

/**
 * How far an accept or a resolve got, kept up to date as it runs, so that a
 * step failing after the commit still leaves the row that commit owes.
 */
interface DeckMergeProgress {
  /**
   * The git merge changed main (false: the provider answered that main
   * already held the preview).
   */
  mergeCommit: boolean;
  /** A commit of this merge stands on main. */
  committed: boolean;
  /** deck.json's blob sha on main, once known. */
  sha: string | null;
  /** The artifact was committed with the merged deck. */
  htmlRegenerated: boolean;
  /** Present when the semantic 3-way made the commit. */
  semantic: { autoMerged: number } | null;
  /** The step running now, which a failure leaves undone. */
  step: DeckMergeStep | null;
}

const startedMerge = (): DeckMergeProgress => ({
  mergeCommit: false,
  committed: false,
  sha: null,
  htmlRegenerated: false,
  semantic: null,
  step: null,
});

/**
 * The row of a merge whose commit stands although a later step threw
 * (`outcome: 'merged'`, `step_failed` naming that step, and what is known of
 * the commit); nothing when no commit was made. Never thrown, so the caller
 * throws the step's own error.
 */
async function recordUnfinishedMerge(
  actor: AuditActor | null,
  slide: SlideContentTarget,
  progress: DeckMergeProgress,
  extra: () => Record<string, unknown> = () => ({})
): Promise<void> {
  if (!progress.committed) return;
  try {
    await recordDeckAudit(actor, slide, {
      action: 'UPDATE',
      data: {
        outcome: 'merged',
        ...(progress.semantic
          ? { semantic: true, ...extra(), auto_merged: progress.semantic.autoMerged }
          : extra()),
        new_sha: progress.sha,
        html_regenerated: progress.htmlRegenerated,
        step_failed: progress.step ?? 'after_commit',
      },
    });
  } catch {
    // Never in the way of the step's own error.
  }
}

/**
 * The audit row of a change this module made to `slide`'s deck, for `actor`
 * (SLIDES, the deck's id), through `recordForActor`: after the change, never
 * thrown. A target without its ids (every caller passes the stored row, so
 * this is a caller's bug) is logged as an `audit_miss` and counted as missed.
 */
async function recordDeckAudit(
  actor: AuditActor | null,
  slide: SlideContentTarget,
  row: Pick<ActorAuditRow, 'action' | 'data'>
): Promise<ServiceAudit> {
  if (!actor) return NO_SERVICE_AUDIT;
  const slideId = slide.id;
  const classroomId = (slide as { classroom_id?: unknown }).classroom_id ?? slide.classroom?.id;
  if (typeof slideId !== 'string' || typeof classroomId !== 'string') {
    logAuditMiss('deck target without its ids', { tool: actor.tool, action: row.action });
    return { written: 0, missed: 1 };
  }
  return recordForActor(actor, {
    classroomId,
    resourceType: 'SLIDES',
    resourceId: slideId,
    ...row,
  });
}

async function mergeDeckPreviewIntoMain(
  slide: SlideContentTarget,
  {
    resolveThemeUrls,
  }: {
    resolveThemeUrls?: (deck: DeckJson) => Promise<DeckThemeUrls | undefined>;
  },
  progress: DeckMergeProgress
): Promise<AcceptDeckPreviewResult> {
  assertDeckSlide(slide, 'Accepting a deck preview');
  const { gitOrganization, repo } = resolveSlideRepoContext(slide);
  const branch = previewBranchName(slide.content_path);
  const deckPath = `${slide.content_path}/deck.json`;
  const htmlPath = `${slide.content_path}/index.html`;

  const result = await ContentService.mergeBranch({
    gitOrganization,
    repo,
    base: 'main',
    head: branch,
    message: `Accept slides preview: ${slide.title}`,
  });

  if (!result.merged) {
    // Git-level conflict: run the semantic 3-way merge (Phase 7). Zero true
    // collisions → the auto-merged deck is committed to main (saveDeck: CAS'd
    // on main's pre-write deck.json sha, artifact regenerated in the same
    // atomic batch) and the branch is deleted; genuine collisions →
    // structured report with only the units that need a decision, branch kept.
    return acceptDeckSemanticFallback(slide, progress, resolveThemeUrls);
  }

  // The merge is on main (unless main already held the preview): from here a
  // failing step still owes its row.
  progress.mergeCommit = !result.noop;
  progress.committed = progress.mergeCommit;
  progress.step = 'read_merged_deck';

  // Clean merge: regenerate the artifact on main from the merged deck.json.
  // The deck is read at the MERGE COMMIT sha when available — a deterministic
  // ref immune to GitHub's eventually-consistent branch reads (a plain main
  // read, even with skipCache, can serve a pre-merge deck right after the
  // merge). 204 no-op merges have no merge commit; fall back to a fresh main
  // read (skipCache REQUIRED — the read pins the CAS sha).
  const readDeckFile = (ref?: string) =>
    ContentService.getContent({
      gitOrganization,
      repo,
      path: deckPath,
      ...(ref ? { ref } : { skipCache: true }),
    });

  const parseDeck = (content: string): DeckJson | null => {
    try {
      const parsed = JSON.parse(content) as DeckJson;
      if (parsed?.version === 1 && Array.isArray(parsed.slides)) return parsed;
    } catch {
      // Malformed — reported by the caller.
    }
    return null;
  };

  /**
   * index.html's sha from whichever regenerate actually landed, or null.
   *
   * Written by `regenerateFrom` rather than returned from it because the retry
   * path below calls it twice and only the successful call's sha is the one the
   * map should hold.
   */
  let htmlSha: string | null = null;

  /**
   * The artifact those bytes are, kept beside its sha for the same reason: the
   * index writes from what was committed rather than re-reading it, and only
   * the successful regenerate's html is the one that landed.
   */
  let htmlBody: string | null = null;

  // Render + commit the artifact, CAS-pinned on the deck.json sha it was
  // generated from: if a concurrent save moves deck.json, the write aborts
  // (DeckConflictError) instead of publishing a stale artifact.
  const regenerateFrom = async (deck: DeckJson, pinnedSha: string): Promise<void> => {
    const themeUrls = await resolveThemeUrls?.(deck);
    const html = generateDeckHtml(deck, {
      title: slide.title,
      themeUrls,
      includeNotes: true,
    });
    const written = await ContentService.uploadBatch({
      gitOrganization,
      repo,
      files: [{ path: htmlPath, content: html, encoding: 'utf-8' as const }],
      branch: 'main',
      message: `Regenerate slides artifact: ${slide.title}`,
      verifyBaseTree: async ({ getFileSha }) => {
        const current = await getFileSha(deckPath);
        if (current !== pinnedSha) {
          throw new DeckConflictError(
            'deck.json changed while regenerating the artifact — the artifact must be generated from the current deck'
          );
        }
      },
    });
    htmlSha = written.files.find(file => file.path === htmlPath)?.sha ?? null;
    htmlBody = htmlSha ? html : null;
  };

  let mergedSha: string | null = null;
  let htmlRegenerated = false;
  const mergedFile = await readDeckFile(result.sha);
  progress.step = 'regenerate_html';
  if (mergedFile) {
    mergedSha = mergedFile.sha;
    progress.sha = mergedSha;
    const deck = parseDeck(mergedFile.content);
    if (deck) {
      try {
        await regenerateFrom(deck, mergedFile.sha);
        htmlRegenerated = true;
        progress.htmlRegenerated = true;
      } catch (error: unknown) {
        if (!(error instanceof DeckConflictError)) throw error;
        // A concurrent writer moved deck.json between the merge and this
        // regenerate. Retry ONCE against fresh main (regenerating from the
        // fresh deck is idempotent even if that writer already regenerated);
        // a second conflict means writes are actively racing — skip, the last
        // writer's own save regenerates.
        console.warn(`[deckPreview] ${error.message} — retrying against fresh main`);
        try {
          const freshFile = await readDeckFile();
          const freshDeck = freshFile ? parseDeck(freshFile.content) : null;
          if (freshFile && freshDeck) {
            await regenerateFrom(freshDeck, freshFile.sha);
            mergedSha = freshFile.sha;
            htmlRegenerated = true;
            progress.sha = mergedSha;
            progress.htmlRegenerated = true;
          } else {
            console.error(
              `[deckPreview] Fresh deck.json at ${deckPath} is unreadable on retry — artifact NOT regenerated`
            );
          }
        } catch (retryError: unknown) {
          if (!(retryError instanceof DeckConflictError)) throw retryError;
          console.warn(
            `[deckPreview] ${retryError.message} — skipping regeneration (the concurrent save regenerated it)`
          );
        }
      }
    } else {
      console.error(
        `[deckPreview] Merged deck.json at ${deckPath} is unreadable — artifact NOT regenerated`
      );
    }
  } else {
    // Preview never wrote deck.json (nothing but the branch point) — the
    // merge was a no-op for content; there is nothing to regenerate.
    console.warn(`[deckPreview] No deck.json on main after merge for ${deckPath}`);
  }
  progress.step = null;

  // Write-through. A git merge produces a commit nobody in this process wrote,
  // so there is no put() result to take shas from — but both are already in
  // hand: `mergedSha` came from reading deck.json at the merge commit, and
  // `htmlSha` from the regenerate's own batch. Without this, accepting a
  // preview would publish a deck that `/present` keeps serving the pre-accept
  // version of until the push webhook lands.
  if (slide.classroom?.id) {
    const written: Array<{ path: string; sha: string }> = [];
    if (mergedSha) written.push({ path: deckPath, sha: mergedSha });
    if (htmlSha) written.push({ path: htmlPath, sha: htmlSha });
    await recordContentAssets(slide.classroom.id, written);

    // Accepting a preview publishes shas the Worker has never seen, exactly as
    // an ordinary save does — and the person who accepts is usually the person
    // who opens the deck a second later. Warm them off the accept's tail rather
    // than making that first read pay the cold origin pull. Not awaited: the
    // merge has landed and the rows are written, so nothing here may fail or
    // delay the accept.
    const ctx = deckWarmContext(slide);
    if (ctx)
      void warmContentText(
        ctx,
        written.map(file => file.path)
      );

    // Accepting a preview is a publish: the deck on main is now different from
    // the one the current card was taken of. Enqueue on the same terms as the
    // warm — after the rows, never awaited, never able to fail the accept.
    // This path commits its own `index.html` rather than going through
    // `saveDeck`, so `recordDeckFiles`' enqueue never fires for it.
    void enqueueDeckThumbnail(slide.id, slide.classroom.id);

    // And the search index, from the artifact the regenerate above committed.
    // This path never goes through `saveDeck`, so `recordDeckFiles`' own index
    // hook cannot fire for it — the accept is a publish, and a deck the index
    // still holds at its pre-accept text answers questions out of a draft
    // nobody accepted. Same contract as the two calls above.
    if (slide.id && htmlSha && htmlBody !== null) {
      void indexOneFile({
        classroomId: slide.classroom.id,
        path: htmlPath,
        sha: htmlSha,
        body: htmlBody,
        docHint: { kind: 'slide', id: slide.id, title: slide.title },
      });
    }
  }

  // Concurrent-stacking guard: a stacking apply may have committed to the
  // preview branch AFTER the merge snapshot GitHub used. If the branch now has
  // commits main lacks, deleting it would silently discard those edits — keep
  // the branch and report it. (A compare failure also keeps the branch:
  // stranding a preview is recoverable, deleting fresh commits is not.)
  let previewKept = false;
  let keptReason: string | undefined;
  try {
    const after = await ContentService.compareBranches({
      gitOrganization,
      repo,
      base: 'main',
      head: branch,
    });
    if (after && after.ahead_by > 0) {
      previewKept = true;
      keptReason = `Preview branch gained ${after.ahead_by} new commit(s) during accept — retained with the newer edits`;
    } else if (after) {
      await ContentService.deleteBranch({ gitOrganization, repo, branch });
    }
    // after === null → branch already gone (concurrent discard) — nothing to delete.
  } catch (error: unknown) {
    previewKept = true;
    keptReason = 'Could not verify the preview branch was fully merged — retained for safety';
    console.warn(
      `[deckPreview] Post-merge branch check failed for ${repo}/${branch}:`,
      error instanceof Error ? error.message : String(error)
    );
  }

  // The accept published changes to main — bump updated_at like saveDeck does.
  if (slide.id) {
    try {
      await getPrisma().slide.update({
        where: { id: slide.id },
        data: { updated_at: new Date() },
      });
    } catch (error: unknown) {
      console.error('[deckPreview] Failed to bump slide.updated_at after accept:', error);
    }
  }

  return {
    merged: true,
    sha: mergedSha,
    html_regenerated: htmlRegenerated,
    ...(previewKept ? { preview_kept: true, reason: keptReason } : {}),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Semantic merge on accept (Phase 7)
// ─────────────────────────────────────────────────────────────────────────────

type ThemeUrlResolver = (deck: DeckJson) => Promise<DeckThemeUrls | undefined>;
type ContentRead = Awaited<ReturnType<typeof ContentService.getContent>>;

interface DeckThreeWay {
  comparison: Awaited<ReturnType<typeof ContentService.compareBranches>>;
  ours: ContentRead;
  theirs: ContentRead;
  base: ContentRead;
}

/** Read the 3-way (ours = fresh main, theirs = the preview branch, base = merge-base). */
async function readDeckThreeWay(slide: SlideContentTarget): Promise<DeckThreeWay> {
  const { gitOrganization, repo } = resolveSlideRepoContext(slide);
  const branch = previewBranchName(slide.content_path);
  const deckPath = `${slide.content_path}/deck.json`;

  const comparison = await ContentService.compareBranches({
    gitOrganization,
    repo,
    base: 'main',
    head: branch,
  });
  const [ours, theirs, base] = await Promise.all([
    ContentService.getContent({ gitOrganization, repo, path: deckPath, skipCache: true }),
    ContentService.getContent({ gitOrganization, repo, path: deckPath, ref: branch }),
    comparison?.merge_base_sha
      ? ContentService.getContent({
          gitOrganization,
          repo,
          path: deckPath,
          ref: comparison.merge_base_sha,
        })
      : Promise.resolve(null),
  ]);
  return { comparison, ours, theirs, base };
}

/**
 * Commit a semantically merged deck to main via saveDeck (ONE atomic commit:
 * deck.json + regenerated index.html, CAS'd on main's pre-write deck.json sha
 * through both the pre-check and the verifyBaseTree hook), then delete the
 * preview branch — unless the branch's deck.json moved past the `theirs` we
 * merged (a concurrent stacking apply), in which case it is kept. Note:
 * `compareBranches.ahead_by` cannot make that call here — the semantic commit
 * is a NEW commit on main, so the branch's commits are never git-ancestors;
 * the branch's blob sha vs the merged theirs sha is the reliable signal.
 */
async function commitSemanticDeckMerge(
  slide: SlideContentTarget,
  deck: DeckJson,
  {
    oursSha,
    theirsSha,
    resolveThemeUrls,
    autoMerged,
    progress,
  }: {
    oursSha: string;
    theirsSha: string | null;
    resolveThemeUrls?: ThemeUrlResolver;
    autoMerged: number;
    progress: DeckMergeProgress;
  }
): Promise<{ sha: string; preview_kept?: boolean; reason?: string }> {
  const { gitOrganization, repo } = resolveSlideRepoContext(slide);
  const branch = previewBranchName(slide.content_path);
  const deckPath = `${slide.content_path}/deck.json`;

  const themeUrls = await resolveThemeUrls?.(deck);
  const saved = await saveDeck({
    slide,
    deck,
    expectedSha: oursSha,
    shaSource: 'deck',
    message: `Accept slides preview (auto-merged): ${slide.title}`,
    ...(themeUrls ? { themeUrls } : {}),
    // deck.json and the artifact are one commit: from here a failing step
    // (the save recording it) still owes the merge's row.
    onCommitted: ({ sha }) => {
      Object.assign(progress, {
        committed: true,
        sha,
        htmlRegenerated: true,
        semantic: { autoMerged },
        step: 'record_commit',
      });
    },
  });
  progress.step = null;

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
      path: deckPath,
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
      `[deckPreview] Post-merge branch check failed for ${repo}/${branch}:`,
      error instanceof Error ? error.message : String(error)
    );
  }

  return { sha: saved.sha, ...(previewKept ? { preview_kept: true, reason } : {}) };
}

/**
 * Typed refusal for the main-file-deleted degenerate: without main's
 * deck.json there is no sha to CAS the commit on, so committing would be an
 * unguarded write over whatever deleted it.
 */
function mainDeckMissing(): PreviewResolutionError {
  return new PreviewResolutionError(
    "Main's deck.json was deleted while this preview was pending — discard the preview " +
      'or re-apply it as a fresh deck',
    'MAIN_CONTENT_MISSING'
  );
}

/**
 * Typed refusal for a missing/unparseable merge BASE. Preview branches always
 * fork from main, so a git-conflicting accept has a real merge base with a
 * real deck.json — if that read is empty or malformed, degrading it to an
 * empty deck would treat every slide as "added on both sides": the preview's
 * deletions get resurrected and legacy add/add decks (both sides materialized
 * deck.json after the fork point) duplicate wholesale. There is no trustworthy
 * 3-way, so refuse rather than commit — mirroring the 7.5 editor-save
 * readBaseDeck refusal. Uses the shared MERGE_BASE_MISSING code (aligned with
 * the pages twin, which raises the same code for the identical add/add
 * merge-base degenerate).
 */
function baseDeckUnavailable(): PreviewResolutionError {
  return new PreviewResolutionError(
    'The merge base is unavailable (deck.json was missing or unreadable at the fork point) — ' +
      're-apply your changes onto the current deck or discard the preview',
    'MERGE_BASE_MISSING'
  );
}

/** Renderable html for one slide side: its own html, or a stack's children
 * joined with the same dashed separator the chooser's SlideFrame uses. */
function deckPreviewHtml(slide: DeckSlide): string {
  if (typeof slide.html === 'string' && slide.html.trim()) return slide.html;
  if (Array.isArray(slide.children) && slide.children.length > 0) {
    return slide.children
      .map(child => (typeof child?.html === 'string' ? child.html : ''))
      .filter(Boolean)
      .join('\n<hr style="border:none;border-top:1px dashed #bbb;margin:12px 0">\n');
  }
  return '';
}

/** First heading (else first text), tags stripped, ≤60 chars. */
function deckPreviewTitle(html: string): string {
  if (!html) return '';
  const heading = html.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i)?.[1] ?? html;
  const text = heading
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

/** Index a deck's slides AND their stack children by id → { slide, dotted index }. */
function indexDeckUnits(...decks: DeckJson[]): Map<string, { slide: DeckSlide; index: string }> {
  const map = new Map<string, { slide: DeckSlide; index: string }>();
  for (const deck of decks) {
    deck.slides.forEach((slide, i) => {
      if (slide?.id && !map.has(slide.id)) map.set(slide.id, { slide, index: String(i + 1) });
      slide?.children?.forEach((child, j) => {
        if (child?.id && !map.has(child.id))
          map.set(child.id, { slide: child, index: `${i + 1}.${j + 1}` });
      });
    });
  }
  return map;
}

/**
 * Build the `unit_previews` map for an order/child-order/placement conflict
 * report: every slide id those conflicts reference, rendered ONCE from the ours
 * deck (falling back to theirs for ids only present there). Returns undefined
 * when no ordering/placement conflict is present so the field stays absent.
 */
function buildDeckUnitPreviews(
  conflicts: DeckMergeConflict[],
  oursDeck: DeckJson,
  theirsDeck: DeckJson
): Record<string, DeckUnitPreview> | undefined {
  const ids = new Set<string>();
  for (const conflict of conflicts) {
    if (conflict.reason === 'order' || conflict.reason === 'child_order') {
      for (const list of [conflict.ours, conflict.theirs, conflict.base]) {
        if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') ids.add(id);
      }
    } else if (conflict.reason === 'placement') {
      ids.add(conflict.id);
    }
  }
  if (ids.size === 0) return undefined;

  const index = indexDeckUnits(oursDeck, theirsDeck);
  const previews: Record<string, DeckUnitPreview> = {};
  for (const id of ids) {
    const entry = index.get(id);
    if (!entry) continue;
    const html = deckPreviewHtml(entry.slide);
    const preview: DeckUnitPreview = { index: entry.index, title: deckPreviewTitle(html) };
    if (html && html.length <= UNIT_PREVIEW_HTML_CAP) preview.html = html;
    previews[id] = preview;
  }
  return Object.keys(previews).length > 0 ? previews : undefined;
}

/** The accept path taken when the git merge reports a conflict. */
async function acceptDeckSemanticFallback(
  slide: SlideContentTarget,
  progress: DeckMergeProgress,
  resolveThemeUrls?: ThemeUrlResolver
): Promise<AcceptDeckPreviewResult> {
  const threeWay = await readDeckThreeWay(slide);
  const { theirs, base } = threeWay;
  let ours = threeWay.ours;
  // A trustworthy 3-way needs a real merge base — never degrade a missing or
  // unparseable base to an empty deck and commit (S3).
  const baseDeck = parseBaseDeckStrict(base?.content);
  if (!baseDeck) throw baseDeckUnavailable();
  const theirsDeck = parseDeckForDiff(theirs?.content);

  const report = (merge: ReturnType<typeof merge3Units>): AcceptDeckPreviewResult => {
    const { units, orderConflict } = splitDeckConflicts(merge.conflicts);
    const unitPreviews = buildDeckUnitPreviews(
      merge.conflicts,
      parseDeckForDiff(ours?.content),
      theirsDeck
    );
    return {
      merged: false,
      conflict: true,
      units,
      ...(orderConflict ? { order_conflict: orderConflict } : {}),
      ...(unitPreviews ? { unit_previews: unitPreviews } : {}),
      auto_merged: merge.autoMerged,
      ours_sha: ours?.sha ?? null,
      theirs_sha: theirs?.sha ?? null,
    };
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    // Main's deck.json vanished (deleted while the preview was pending):
    // never commit without a CAS precondition, and never return an empty
    // conflict report the caller cannot act on — refuse with a typed error.
    if (!ours?.sha) throw mainDeckMissing();

    const merge = merge3Units(baseDeck, parseDeckForDiff(ours.content), theirsDeck);
    if (merge.conflicts.length > 0) {
      return report(merge);
    }
    try {
      const committed = await commitSemanticDeckMerge(slide, merge.merged, {
        oursSha: ours.sha,
        theirsSha: theirs?.sha ?? null,
        resolveThemeUrls,
        autoMerged: merge.autoMerged,
        progress,
      });
      return {
        merged: true,
        semantic: true,
        html_regenerated: true,
        auto_merged: merge.autoMerged,
        ...committed,
      };
    } catch (error: unknown) {
      if (!(error instanceof DeckConflictError) || attempt === 1) throw error;
      // Main moved while we were auto-merging — one retry against fresh main.
      const { gitOrganization, repo } = resolveSlideRepoContext(slide);
      ours = await ContentService.getContent({
        gitOrganization,
        repo,
        path: `${slide.content_path}/deck.json`,
        skipCache: true,
      });
    }
  }
  /* c8 ignore next */
  throw new Error('unreachable');
}

/**
 * Apply chooser decisions to a conflicted deck accept: re-runs the 3-way
 * merge, requires the resolutions to exactly cover the current conflict set
 * (`ours` = keep main's version, `theirs` = keep the preview's; sentinels:
 * `__order__` for the top-level order, `__order__:<stackId>` for a stack's
 * child order, `__meta__` for deck-level theme/config collisions), commits
 * the resolved merge to main exactly like a semantic accept (saveDeck: CAS +
 * artifact regeneration), and deletes the branch.
 *
 * @param options.expectedOursSha - pin the resolution to the conflict report
 *   the choices were made against (the report's `ours_sha`). When provided
 *   and main's deck.json no longer matches, the resolve fails with
 *   CONTENT_CONFLICT instead of applying reviewed choices to unseen content.
 * @param options.expectedTheirsSha - same pin for the preview side
 *   (the report's `theirs_sha`).
 *
 * @throws {PreviewResolutionError} NO_PREVIEW / NOTHING_TO_RESOLVE /
 *   UNRESOLVED_CONFLICTS / UNKNOWN_RESOLUTIONS / DUPLICATE_RESOLUTIONS /
 *   INVALID_RESOLUTIONS / CONTENT_CONFLICT / MAIN_CONTENT_MISSING /
 *   MERGE_BASE_MISSING.
 */
export async function resolveDeckPreviewConflicts(
  slide: SlideContentTarget,
  {
    actor,
    ...options
  }: {
    resolutions: MergeResolution[];
    resolveThemeUrls?: ThemeUrlResolver;
    expectedOursSha?: string;
    expectedTheirsSha?: string;
    /**
     * Who the resolved merge is recorded for (SLIDES / UPDATE: `outcome:
     * 'merged'`, `semantic`, the picks applied (`auditResolutions`:
     * `resolutions`, `resolutions_count`), `auto_merged`, `new_sha`,
     * `html_regenerated`, and `preview_kept` with `reason` when it applies),
     * after it is committed; `null` writes none. A step that fails after the
     * commit still writes the row, with `step_failed`, and its error is then
     * thrown as it came. A refusal writes none.
     */
    actor: AuditActor | null;
  }
): Promise<ResolveDeckPreviewResult & { audit: ServiceAudit }> {
  const progress = startedMerge();
  // Read only once a commit stands: by then the merge has checked every pick.
  const picks = () => auditResolutions(options.resolutions);
  let result: ResolveDeckPreviewResult;
  try {
    result = await resolveDeckPreviewMerge(slide, options, progress);
  } catch (error: unknown) {
    await recordUnfinishedMerge(actor, slide, progress, picks);
    throw error;
  }
  const audit = await recordDeckAudit(actor, slide, {
    action: 'UPDATE',
    data: {
      outcome: 'merged',
      semantic: true,
      ...picks(),
      auto_merged: result.auto_merged,
      new_sha: result.sha,
      html_regenerated: result.html_regenerated,
      ...(result.preview_kept ? { preview_kept: true, reason: result.reason } : {}),
    },
  });
  return { ...result, audit };
}

async function resolveDeckPreviewMerge(
  slide: SlideContentTarget,
  {
    resolutions,
    resolveThemeUrls,
    expectedOursSha,
    expectedTheirsSha,
  }: {
    resolutions: MergeResolution[];
    resolveThemeUrls?: ThemeUrlResolver;
    expectedOursSha?: string;
    expectedTheirsSha?: string;
  },
  progress: DeckMergeProgress
): Promise<ResolveDeckPreviewResult> {
  assertDeckSlide(slide, 'Resolving deck preview conflicts');
  if (!resolutions?.length) {
    throw new PreviewResolutionError(
      'No resolutions supplied — pass one {id, choose} per conflict',
      'UNRESOLVED_CONFLICTS'
    );
  }
  const chosen = indexResolutions(resolutions);

  const threeWay = await readDeckThreeWay(slide);
  if (!threeWay.comparison) {
    throw new PreviewResolutionError(
      'No pending preview for this deck — nothing to resolve',
      'NO_PREVIEW'
    );
  }
  const { theirs, base } = threeWay;
  let ours = threeWay.ours;
  // Same base-availability guard as the accept path (S3): no trustworthy 3-way
  // without a real merge base — refuse instead of resolving against an empty one.
  const baseDeck = parseBaseDeckStrict(base?.content);
  if (!baseDeck) throw baseDeckUnavailable();
  const theirsDeck = parseDeckForDiff(theirs?.content);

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
        'The live deck changed since the conflict report these choices were made against — ' +
          're-run accept for a fresh report',
        'CONTENT_CONFLICT'
      );
    }
    if (!ours?.sha) throw mainDeckMissing();

    const oursDeck = parseDeckForDiff(ours.content);
    const current = merge3Units(baseDeck, oursDeck, theirsDeck);
    const conflictIds = new Set(current.conflicts.map(conflict => conflict.id));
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

    const resolved = merge3Units(baseDeck, oursDeck, theirsDeck, { resolutions: chosen });
    if (resolved.conflicts.length > 0) {
      throw new Error(
        `Resolution pass left conflicts standing (${resolved.conflicts.map(c => c.id).join(', ')}) — this is a bug`
      );
    }

    try {
      const committed = await commitSemanticDeckMerge(slide, resolved.merged, {
        oursSha: ours.sha,
        theirsSha: theirs?.sha ?? null,
        resolveThemeUrls,
        autoMerged: resolved.autoMerged,
        progress,
      });
      return {
        merged: true,
        semantic: true,
        html_regenerated: true,
        auto_merged: resolved.autoMerged,
        resolved: resolutions,
        ...committed,
      };
    } catch (error: unknown) {
      if (!(error instanceof DeckConflictError) || attempt === 1) throw error;
      // Main moved under us — re-read, re-validate the conflict set, retry once.
      const { gitOrganization, repo } = resolveSlideRepoContext(slide);
      ours = await ContentService.getContent({
        gitOrganization,
        repo,
        path: `${slide.content_path}/deck.json`,
        skipCache: true,
      });
    }
  }
  /* c8 ignore next */
  throw new Error('unreachable');
}

// ─────────────────────────────────────────────────────────────────────────────
// Discard
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Discard the deck's preview branch (delete it; main is untouched).
 * 404-tolerant: an already-gone branch reports `existed: false` instead of
 * throwing (GitHub answers 422 "Reference does not exist" — some proxies 404).
 *
 * A branch that was deleted writes one audit row for `actor` (SLIDES /
 * DELETE, `existed: true`); one already gone deleted nothing and writes none.
 * The accepts that delete the branch once it is merged pass `actor: null`:
 * their own row records the accept.
 */
export async function discardDeckPreview(
  slide: SlideContentTarget,
  { actor }: { actor: AuditActor | null }
): Promise<{ discarded: true; existed: boolean; audit: ServiceAudit }> {
  assertDeckSlide(slide, 'Discarding a deck preview');
  const { gitOrganization, repo } = resolveSlideRepoContext(slide);
  const branch = previewBranchName(slide.content_path);

  try {
    await ContentService.deleteBranch({ gitOrganization, repo, branch });
  } catch (error: unknown) {
    const status = (error as { status?: number }).status;
    if (status === 404 || status === 422) {
      return { discarded: true, existed: false, audit: NO_SERVICE_AUDIT };
    }
    throw error;
  }
  const audit = await recordDeckAudit(actor, slide, {
    action: 'DELETE',
    data: { existed: true },
  });
  return { discarded: true, existed: true, audit };
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared-theme URL resolution (services-side, for MCP callers)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve `shared:*` theme URLs for a deck via ContentService — the
 * services-side twin of apps/slides' getThemeUrls (same file layout, same
 * root-relative `/content/...` proxy URLs, so no base URL is needed).
 *
 * Read-path semantics: a resolve failure must not mutate the deck — returns
 * undefined and generateDeckHtml renders without theme links (with a warning).
 * Builtin and `custom:*` themes need no resolution (custom themes are loaded
 * dynamically by the viewer).
 */
export async function resolveSharedThemeUrls(
  slide: SlideContentTarget,
  deck: DeckJson
): Promise<DeckThemeUrls | undefined> {
  if (!deck.theme?.startsWith('shared:')) return undefined;
  const themeName = deck.theme.slice('shared:'.length);
  const { gitOrganization, repo } = resolveSlideRepoContext(slide);
  const themePath = `${THEMES_FOLDER}/${themeName}`;
  const baseUrl = `/content/${gitOrganization.login}/${repo}/${themePath}`;

  try {
    const manifestFile = await ContentService.getContent({
      gitOrganization,
      repo,
      path: `${themePath}/theme.json`,
    });
    if (!manifestFile) {
      throw new Error(`theme.json not found for shared theme '${themeName}'`);
    }
    const manifest = JSON.parse(manifestFile.content) as { bodyClasses?: unknown };

    // Prefer the v2 lib bundle when it exists (parity with getThemeUrls).
    const v2 = await ContentService.getMeta({
      gitOrganization,
      repo,
      path: `${themePath}/lib/offline-v2.css`,
    });
    const libCssFile = v2 ? 'lib/offline-v2.css' : 'lib/offline-v1.css';

    const custom = await ContentService.getMeta({
      gitOrganization,
      repo,
      path: `${themePath}/custom-theme.css`,
    });

    return {
      libCssUrl: `${baseUrl}/${libCssFile}`,
      customThemeUrl: custom ? `${baseUrl}/custom-theme.css` : null,
      bodyClasses: typeof manifest.bodyClasses === 'string' ? manifest.bodyClasses : '',
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[deckPreview] Could not resolve shared theme '${themeName}':`, message);
    return undefined;
  }
}

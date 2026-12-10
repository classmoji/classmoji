/**
 * classroomImport.ts — the background half of "create a classroom from an
 * existing one".
 *
 * The create-classroom action keeps only what finishes in seconds (the
 * classroom/settings/membership transaction, the settings+scales+calendar copy,
 * the repository/assignment/quiz clone and the form copy — all pure DB), then
 * hands every
 * GitHub-bound phase to this orchestrator and returns immediately. Before this
 * existed the whole copy ran inside the request: a real course spent 40+
 * minutes in it, with the browser watching a spinner and no way to tell a slow
 * import from a dead one.
 *
 * Topology — one orchestrator, seven children, each awaited in order:
 *
 *   classroom-import (orchestrator, maxAttempts 1, maxDuration 3600)
 *     ├─ import-content-repo   provision the target content repo   (before templates)
 *     ├─ import-templates      duplicate + relink template repos
 *     ├─ import-lexicon        the lexicon's terms                 (before content)
 *     ├─ import-content        clone/push the content repo, then Page/Slide rows
 *     ├─ import-media          the rest of the source's media library
 *     ├─ import-modules        module containers, remapped onto every earlier id
 *     └─ import-links          coursework ↔ content and calendar links (last)
 *
 * Children rather than inline steps because each is a separately retryable unit
 * of work with its own failure surface, and because a child's output is visible
 * per-phase in the Trigger.dev run tree. Every task is `maxAttempts: 1`: none of
 * these phases is idempotent enough to replay blindly, so recovery is the
 * explicit user-driven retry (which resumes, skipping phases already `done`).
 *
 * ALL task input comes from the `ImportJob` row, never the payload — the
 * payload is `{ importJobId }`, plus the `auditActor` of whoever started this
 * attempt, which only names whom the finished row is recorded for. That is
 * what makes a run replayable and what lets the retry endpoint resume a
 * half-finished import by editing the row.
 *
 * When the job reaches a final state the orchestrator writes ONE audit row in
 * the classroom imported into: IMPORT_JOB / UPDATE, `event: 'import_finished'`
 * (`recordImportFinished`). The phases write none.
 */

import { task, logger } from '@trigger.dev/sdk';
import { retryOnGitBlip } from '../helpers/gitRetry.ts';
import { retryOnDatabaseBlip } from '../helpers/databaseRetry.ts';
import getPrisma from '@classmoji/database';
import { ClassmojiService, describeTokenMintError, getGitProvider } from '@classmoji/services';
import { LEXICON_LIMITS } from '@classmoji/utils';
import { parseAuditActor, type AuditActor } from '@classmoji/services/audit';
import { sourceMembershipWhere } from '@classmoji/services/import-source-access';
import {
  CLASSROOM_IMPORT_TASK_ID,
  type ClassroomImportPayload,
} from '@classmoji/services/classroom-import-contract';
import { parseStoredSelections } from '@classmoji/services/classroom-import-request';
/*
 * The zero-import progress module, via its package subpath export; tsc and the
 * bundler both resolve it.
 */
import {
  applyPhaseUpdates,
  buildSummaryParts,
  FREE_PLAN_COPY_NOTE,
  MODULE_ORDER_WARNING,
  importFinishedAuditData,
  overallPercent,
  withImportNote,
  withMediaLibraryWarnings,
  withCounts,
  withIdMaps,
  withModulesOrdered,
  withSummaryParts,
  CONTENT_PHASE_KEYS,
  type ImportIdMaps,
  type ImportJobSelections,
  type ImportPhaseUpdate,
  type ImportProgress,
  type ImportSummaryCounts,
} from '@classmoji/services/import-progress';
import {
  cloneContentRepo,
  type CloneSkipReason,
  type ContentRepoCoordinates,
  type RolloverMediaCopy,
} from '../helpers/cloneContentRepo.ts';
import {
  importedContentId,
  isUniqueViolation,
  planContentRows,
  type ContentRowPlan,
} from '../helpers/importContentPlan.ts';

/**
 * Minimum spacing between `progress` writes.
 *
 * The per-item callbacks fire far faster than anything needs to be persisted (a
 * page-row loop can tick dozens of times a second), and every write is a row
 * update the banner polls at 2s anyway. Debouncing to 1s keeps the bar live
 * without turning progress reporting into the job's dominant DB load.
 */
const PROGRESS_WRITE_INTERVAL_MS = 1000;

/** Cap on retained warnings, mirroring the services' own bound. */
const MAX_WARNINGS = 50;

type PrismaClient = ReturnType<typeof getPrisma>;

/** The ImportJob row as every task here reads it, with the Json columns typed. */
interface LoadedImportJob {
  id: string;
  classroom_id: string;
  source_classroom_id: string;
  requested_by: string;
  status: string;
  phase: string | null;
  selections: ImportJobSelections;
  progress: ImportProgress;
  warnings: string[];
}

/**
 * Load the job row and give its Json columns their real shapes. Throws when the
 * row is gone — a run whose job was deleted (the classroom was removed
 * mid-import) has nothing to do and nowhere to report — and when its
 * `selections` are not of the shape a create stores (`parseStoredSelections`:
 * the switches are read as booleans, the repositories as `{ id, includeQuizzes }`),
 * which ends the run FAILED.
 */
async function loadJob(prisma: PrismaClient, importJobId: string): Promise<LoadedImportJob> {
  const job = await prisma.importJob.findUnique({ where: { id: importJobId } });
  if (!job) {
    throw new Error(`ImportJob ${importJobId} no longer exists`);
  }
  const selections = parseStoredSelections(job.selections);
  if (!selections) {
    throw new Error(`ImportJob ${importJobId} has selections of an unexpected shape`);
  }
  return {
    id: job.id,
    classroom_id: job.classroom_id,
    source_classroom_id: job.source_classroom_id,
    requested_by: job.requested_by,
    status: job.status,
    phase: job.phase,
    selections,
    progress: (job.progress ?? {}) as unknown as ImportProgress,
    warnings: (job.warnings ?? []) as unknown as string[],
  };
}

/**
 * Debounced, WHOLESALE writer for one job's `progress`.
 *
 * Owns the canonical progress object in memory and persists it entire, never
 * read-modify-write: the pure reducer already guarantees a new object per
 * patch, and a wholesale write cannot lose a field to a racing read. That is
 * safe here because exactly one task writes a given job at a time —
 * `triggerAndWait` serializes the children, and the orchestrator re-reads the
 * row after each child returns rather than keeping a stale copy.
 *
 * Writes are spaced by PROGRESS_WRITE_INTERVAL_MS on a TRAILING timer, so a
 * single late patch (a rate-limit note posted just after a write) still lands
 * about a second later instead of waiting for the next patch — which for a 15s
 * pacing sleep would be the whole point of the note, lost.
 */
class ProgressWriter {
  readonly #prisma: PrismaClient;
  readonly #jobId: string;
  #progress: ImportProgress;
  #warnings: string[];
  #timer: ReturnType<typeof setTimeout> | null = null;
  #lastWriteAt = 0;
  #dirty = false;
  #chain: Promise<void> = Promise.resolve();

  constructor(prisma: PrismaClient, job: LoadedImportJob) {
    this.#prisma = prisma;
    this.#jobId = job.id;
    this.#progress = job.progress;
    this.#warnings = job.warnings;
  }

  get progress(): ImportProgress {
    return this.#progress;
  }

  /** Patch one or more phases (counts, status, note). */
  patch(...updates: ImportPhaseUpdate[]): void {
    this.#progress = applyPhaseUpdates(this.#progress, updates);
    this.#schedule();
  }

  /** Record ids this phase minted, for the modules hand-off and for resume. */
  mergeIdMaps(maps: ImportIdMaps): void {
    this.#progress = withIdMaps(this.#progress, maps);
    this.#schedule();
  }

  /** Record that the links phase has ordered the copied modules (once per import). */
  markModulesOrdered(): void {
    this.#progress = withModulesOrdered(this.#progress);
    this.#schedule();
  }

  /** Record what this phase imported, for the final success line. */
  mergeCounts(counts: ImportSummaryCounts): void {
    this.#progress = withCounts(this.#progress, counts);
    this.#schedule();
  }

  /** Append best-effort per-item failures (bounded, same cap as the services). */
  addWarnings(warnings: readonly string[]): void {
    if (warnings.length === 0) return;
    this.#warnings = [...this.#warnings, ...warnings].slice(0, MAX_WARNINGS);
    this.#schedule();
  }

  /** The media phase's summaries, in place of any an earlier attempt of it stored. */
  setMediaLibraryWarnings(details: readonly string[]): void {
    this.#warnings = withMediaLibraryWarnings(this.#warnings, details, MAX_WARNINGS);
    this.#schedule();
  }

  #schedule(): void {
    this.#dirty = true;
    if (this.#timer) return;
    const wait = Math.max(0, PROGRESS_WRITE_INTERVAL_MS - (Date.now() - this.#lastWriteAt));
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#write();
    }, wait);
  }

  /** Serialized so a timer write and a flush can never interleave. */
  #write(): Promise<void> {
    this.#chain = this.#chain.then(() => this.#persist());
    return this.#chain;
  }

  async #persist(): Promise<void> {
    if (!this.#dirty) return;
    this.#dirty = false;
    this.#lastWriteAt = Date.now();
    const progress = this.#progress;
    const warnings = this.#warnings;
    try {
      await this.#prisma.importJob.update({
        where: { id: this.#jobId },
        data: {
          progress: progress as unknown as object,
          warnings: warnings as unknown as object,
        },
      });
    } catch (error: unknown) {
      // Progress must never fail the import it is describing. Stay dirty so the
      // next tick (or the awaited final flush) retries the same snapshot.
      this.#dirty = true;
      logger.warn('import progress write failed', { jobId: this.#jobId, error });
    }
  }

  /**
   * Persist immediately and await it. Every child calls this before returning,
   * so the row is never left describing a phase that already finished.
   */
  async flush(): Promise<void> {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#dirty = true;
    await this.#write();
  }
}

/**
 * Fire-and-forget progress callback plumbing for the services, which invoke
 * `onProgress` without awaiting it. Patching is synchronous (the writer batches
 * the DB work itself), so nothing here can slow or fail an import.
 */
function phaseProgress(
  writer: ProgressWriter,
  phase: ImportPhaseUpdate['phase']
): (update: {
  done: number;
  total: number;
  note?: string | null;
  note_level?: 'info' | 'warn';
}) => void {
  return ({ done, total, note, note_level }) => {
    writer.patch({ phase, status: 'running', done, total, note, note_level });
  };
}

/**
 * Re-verify that the requester still owns or teaches the source classroom,
 * once, when the run starts (each run, a retry's included, checks the job's
 * `requested_by`).
 *
 * Defense in depth: `classroomImport.prepare` already checked this before the
 * classroom and its job were made, but the run starts later, in a different
 * process, from data on a row, and the membership can be revoked in between.
 *
 * Membership is all this checks. The owner-only distinction — copying the
 * source's API keys — is settled in `prepare` (`resolveSourceAccess`), which
 * strips the selection before it is ever persisted here. This task never
 * applies `selections.config`; it reads `selections.content` only.
 */
export async function assertSourceAccess(
  prisma: PrismaClient,
  job: LoadedImportJob
): Promise<void> {
  // `sourceMembershipWhere`: the rule the picker and the check before the
  // create read too (accepted OWNER or TEACHER).
  const membership = await prisma.classroomMembership.findFirst({
    where: {
      classroom_id: job.source_classroom_id,
      ...sourceMembershipWhere(job.requested_by),
    },
    select: { id: true },
  });
  if (!membership) {
    throw new Error('Requester no longer has access to the source classroom — import refused');
  }
}

/** A classroom's org login + content repo, or null when either is unconfigured. */
async function contentRepoCoordinates(
  prisma: PrismaClient,
  classroomId: string
): Promise<ContentRepoCoordinates | null> {
  const classroom = await prisma.classroom.findUnique({
    where: { id: classroomId },
    include: { git_organization: true },
  });
  const org = classroom?.git_organization;
  if (!classroom || !org?.login || !classroom.content_repo) return null;

  // Name the org on a mint failure. The provider's own error is a bare "Failed
  // to retrieve GitHub installation token (404)", which as a phase error in the
  // banner tells the user nothing — least of all that the real cause is an
  // installation id belonging to a different environment's GitHub App. Both the
  // source and target org come through here, so the org login is what
  // identifies which side is unreachable. getGitProvider is inside the try: it
  // throws synchronously when the row has no installation id.
  try {
    const token = await getGitProvider(org).getAccessToken();
    // GitLab: the content project lives in the class subgroup, on the org's
    // own instance.
    const gitlab =
      org.provider === 'GITLAB' && classroom.git_namespace
        ? {
            host:
              org.base_url ||
              (await ClassmojiService.gitlabInstance.hostFor(org.gitlab_instance_id)),
            namespace: classroom.git_namespace,
          }
        : undefined;
    if (gitlab) await ClassmojiService.gitlabInstance.assertPublicGitlabHost(gitlab.host);
    return { orgLogin: org.login, repo: classroom.content_repo, token, gitlab };
  } catch (error: unknown) {
    throw new Error(describeTokenMintError(org.login, error));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Children
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Provision the TARGET content repo, before anything wants to write to it.
 *
 * Runs ahead of templates deliberately: repo creation is the operation GitHub's
 * secondary rate limit punishes, and the content repo is the one the rest of
 * the import cannot proceed without. Idempotent (ensureContentRepo adopts an
 * existing repo), so a resumed run simply re-confirms it.
 */
export const importContentRepoTask = task({
  id: 'import-content-repo',
  // Repo creation is what Github blips break, and ensureContentRepo adopts an
  // existing repo, so a retry is safe.
  ...retryOnGitBlip,
  maxDuration: 600,
  run: async ({ importJobId }: { importJobId: string }) => {
    const prisma = getPrisma();
    const job = await loadJob(prisma, importJobId);
    const writer = new ProgressWriter(prisma, job);

    // The content phases own this step: it has no chip of its own, and a
    // failure here is a content failure as far as the user is concerned.
    const running = CONTENT_PHASE_KEYS.filter(
      key => job.progress.phases[key]?.status !== 'skipped'
    );
    writer.patch(
      ...running.map(phase => ({
        phase,
        status: 'running' as const,
        note: 'preparing the content repository',
      }))
    );
    await writer.flush();

    try {
      const { repoName } = await ClassmojiService.page.ensureContentRepo(job.classroom_id);
      logger.info('import: content repo ready', { repo: repoName });
      return { repo: repoName };
    } finally {
      writer.patch(...running.map(phase => ({ phase, note: null })));
      await writer.flush();
    }
  },
});

/**
 * Duplicate the template repos the imported assignments point at, into the
 * target org, and repoint the imported rows at the copies.
 *
 * The slowest phase by design: creates are paced 15s apart to stay under
 * GitHub's secondary content-creation limit (see templateImport.service), and
 * that pacing surfaces as a phase note so the wait reads as a wait.
 */
export const importTemplatesTask = task({
  id: 'import-templates',
  retry: { maxAttempts: 1 },
  // Pacing alone costs 15s per template, and a tripped secondary limit adds up
  // to 3 backoffs of up to 2 minutes each — well past the 900s config default.
  maxDuration: 3600,
  run: async ({ importJobId }: { importJobId: string }) => {
    const prisma = getPrisma();
    const job = await loadJob(prisma, importJobId);
    const writer = new ProgressWriter(prisma, job);

    const importedRepositoryIds = Object.values(job.progress.id_maps?.repositories ?? {});
    writer.patch({ phase: 'templates', status: 'running' });

    const summary = await ClassmojiService.templateImport.duplicateImportedTemplates(
      job.source_classroom_id,
      job.classroom_id,
      importedRepositoryIds,
      {
        onProgress: phaseProgress(writer, 'templates'),
        // Resume: templates a previous attempt already duplicated are relinked,
        // not made a second time.
        knownTemplateMap: job.progress.id_maps?.templates ?? {},
        // Each copy is on the job row before its rows are repointed, so a
        // worker that dies mid-phase leaves the retry a record of every copy
        // it made.
        onCopied: async (sourceRef, newName) => {
          writer.mergeIdMaps({ templates: { [sourceRef]: newName } });
          await writer.flush();
        },
      }
    );

    writer.mergeIdMaps({ templates: summary.template_map });
    // Counted from the map the job now holds, so the count and the map agree:
    // a copy recorded this run whose relink then failed is in both.
    writer.mergeCounts({
      duplicated_templates: Object.keys(writer.progress.id_maps?.templates ?? {}).length,
    });
    writer.addWarnings(summary.warnings);
    writer.patch({ phase: 'templates', status: 'done', note: null });
    await writer.flush();

    return { duplicated: summary.duplicated, relinked: summary.relinked };
  },
});

/**
 * Copy the source's lexicon terms into the new class, before the content: the
 * pushed pages' term marks are repointed at the copies
 * (`ClassmojiService.lexiconImport.copyTermsForImport`). Each copy's id is
 * derived from the job and the source term (`importedContentId`), and a term
 * of the same name the class already holds is adopted rather than copied, so
 * a retry makes nothing twice. A term whose module is not copied yet gets
 * none; the modules phase fills it in (`placeImportedTermModules`). Terms past
 * the lexicon's cap are left out, with one warning.
 *
 * Database only and idempotent, so a connection blip retries. Writes no audit
 * row: the import's one finished row counts the terms (`lexicon_terms`).
 */
export const importLexiconTask = task({
  id: 'import-lexicon',
  ...retryOnDatabaseBlip,
  maxDuration: 600,
  run: async ({ importJobId }: { importJobId: string }) => {
    const prisma = getPrisma();
    const job = await loadJob(prisma, importJobId);
    const writer = new ProgressWriter(prisma, job);

    writer.patch({ phase: 'lexicon', status: 'running' });
    await writer.flush();

    const result = await ClassmojiService.lexiconImport.copyTermsForImport({
      sourceClassroomId: job.source_classroom_id,
      targetClassroomId: job.classroom_id,
      importedBy: job.requested_by,
      deriveId: sourceId => importedContentId(job.id, 'term', sourceId),
      known: job.progress.id_maps?.lexicon_terms ?? {},
      // The modules the create request already made; the rest are filled in
      // after the modules phase.
      modules: job.progress.id_maps?.modules ?? {},
    });

    writer.mergeIdMaps({ lexicon_terms: result.idMap });
    const terms = Object.keys(writer.progress.id_maps?.lexicon_terms ?? {}).length;
    writer.mergeCounts({ lexicon_terms: terms });
    if (result.overLimit > 0) {
      writer.addWarnings([
        `lexicon: ${result.overLimit} term${result.overLimit === 1 ? '' : 's'} not copied — ` +
          `a class lexicon holds at most ${LEXICON_LIMITS.maxTermsPerClassroom} terms`,
      ]);
    }
    writer.patch({
      phase: 'lexicon',
      status: 'done',
      summary: `${terms} term${terms === 1 ? '' : 's'}`,
    });
    await writer.flush();

    return { terms, created: result.created, adopted: result.adopted };
  },
});

/**
 * The term map the content phase rewrites the pushed pages' marks through
 * (`ImportLinkContext.terms`), from the job's lexicon phase:
 *  - absent (a job made before the lexicon was copied): undefined, and the
 *    marks are pushed as they were;
 *  - skipped (the lexicon not asked for, or a source with no terms): an
 *    empty map, so every mark is dropped and its text kept;
 *  - otherwise the copied terms (`id_maps.lexicon_terms`, keys lower case).
 */
export function importTermMap(progress: ImportProgress): ReadonlyMap<string, string> | undefined {
  const phase = progress.phases.lexicon;
  if (!phase) return undefined;
  if (phase.status === 'skipped') return new Map();
  return new Map(
    Object.entries(progress.id_maps?.lexicon_terms ?? {}).map(([source, copy]) => [
      source.toLowerCase(),
      copy,
    ])
  );
}

/**
 * Copy the source classroom's page + slide-deck content.
 *
 * Two halves: one git clone+force-push of the whole content repo (see
 * helpers/cloneContentRepo — minutes rather than the 40+ the file-by-file
 * Contents API path cost), then the Page/Slide rows that point into it.
 *
 * Because the target repo is FRESH, every item keeps its source `content_path`
 * verbatim — no dedupe, no suffixing, no path rewriting. That is what lets the
 * bulk copy be a single tree push instead of a per-item staged commit.
 */
export const importContentTask = task({
  id: 'import-content',
  retry: { maxAttempts: 1 },
  maxDuration: 3600,
  // Content repos carry full course assets (CS52 26W is 813MB); git's pack
  // compression during the whole-repo push OOMs the default small-2x (1GB).
  machine: 'large-1x',
  run: async ({ importJobId }: { importJobId: string }) => {
    const prisma = getPrisma();
    const job = await loadJob(prisma, importJobId);
    const writer = new ProgressWriter(prisma, job);
    // Whatever this run recorded — the media copies above all — reaches the
    // row before a failure propagates: the writer is debounced, and a copy
    // whose pair was never persisted is one a retry would make again.
    try {
      const wantPages = job.progress.phases.pages?.status !== 'skipped';
      const wantSlides = job.progress.phases.slides?.status !== 'skipped';
      const activePhases = CONTENT_PHASE_KEYS.filter(key =>
        key === 'pages' ? wantPages : wantSlides
      );

      const [source, target] = await Promise.all([
        contentRepoCoordinates(prisma, job.source_classroom_id),
        contentRepoCoordinates(prisma, job.classroom_id),
      ]);
      if (!source) {
        // A source with no content repo has no content — zeros and a warning,
        // exactly as the per-file importer behaved.
        writer.addWarnings(['source: source classroom has no configured content repository']);
        writer.patch(
          ...activePhases.map(phase => ({ phase, status: 'done' as const, note: null }))
        );
        await writer.flush();
        return { pages: 0, slides: 0, pushed: false };
      }
      if (!target) {
        throw new Error('Target classroom content repository is not configured');
      }

      writer.patch(
        ...activePhases.map(phase => ({
          phase,
          status: 'running' as const,
          note: 'copying the content repository',
        }))
      );
      await writer.flush();

      // ONE media copy for the whole content phase. The clone copies what the
      // tree references before it pushes; the page covers and the FILE slides'
      // media documents below go through the same session, so an object named
      // in both places is copied once. Nothing loads and nothing is queried
      // unless some text actually holds a media reference.
      const media = ClassmojiService.contentImport.openImportMediaCopy({
        sourceClassroomId: job.source_classroom_id,
        targetClassroomId: job.classroom_id,
        importedBy: job.requested_by,
        warn: detail => writer.addWarnings([`media: ${detail}`]),
        // Resume: copies an earlier attempt made are reused while still READY,
        // and every copy this attempt makes is recorded as it lands. That record
        // is a debounced, best-effort write, so it is not what a retry relies
        // on: each copy's id is derived from this job's id and the source id,
        // and a retry finds the copy by that id even when the pair never
        // reached the row.
        knownCopies: job.progress.id_maps?.media ?? {},
        onCopied: (sourceMediaId, copyMediaId) =>
          writer.mergeIdMaps({ media: { [sourceMediaId]: copyMediaId } }),
        copyIdSeed: job.id,
      });

      // The rows' ids are decided BEFORE the push (see importContentPlan.ts),
      // so the one pushed commit already links the target's own pages and
      // decks. The row loops below create exactly these rows, with these ids.
      const [pagePlan, slidePlan, slugs] = await Promise.all([
        wantPages ? planPageRows(prisma, job, writer.progress) : null,
        wantSlides ? planSlideRows(prisma, job, writer.progress) : null,
        prisma.classroom.findMany({
          where: { id: { in: [job.source_classroom_id, job.classroom_id] } },
          select: { id: true, slug: true },
        }),
      ]);
      const slugOf = (id: string) => slugs.find(row => row.id === id)?.slug ?? '';
      const targetSlug = slugOf(job.classroom_id);
      // The pages' term marks: repointed at the copied terms, or all dropped
      // when the lexicon was not copied (`importTermMap`).
      const terms = wantPages ? importTermMap(writer.progress) : undefined;

      const clone = await cloneContentRepo({
        source,
        target,
        keepPages: wantPages,
        keepSlides: wantSlides,
        commitMessage: `Import content from ${source.repo}`,
        onStep: note => writer.patch(...activePhases.map(phase => ({ phase, note }))),
        warn: detail => writer.addWarnings([`content: ${detail}`]),
        media,
        // No target slug, no link rewrite at all: a link must never be built
        // without the class it points into. (An empty SOURCE slug only turns
        // the slugged shapes off; deck links need no slug.) The term marks
        // are rewritten either way.
        ...(targetSlug
          ? {
              links: {
                sourceSlug: slugOf(job.source_classroom_id),
                targetSlug,
                pages: pagePlan?.ids ?? new Map(),
                slides: slidePlan?.ids ?? new Map(),
                // Absolute URLs are rewritten only on the product's own hosts.
                ownHosts: ClassmojiService.contentImport.ownHostsOf([
                  process.env.WEBAPP_URL,
                  process.env.PAGES_URL,
                  process.env.SLIDES_URL,
                ]),
                ...(terms ? { terms } : {}),
              },
            }
          : terms
            ? {
                links: {
                  sourceSlug: '',
                  targetSlug: '',
                  pages: new Map(),
                  slides: new Map(),
                  ownHosts: new Set<string>(),
                  terms,
                },
              }
            : {}),
      });
      writer.patch(...activePhases.map(phase => ({ phase, note: null })));
      await writer.flush();

      if (clone.skipped === 'missing') {
        // GitHub answers 404 both for a repo that never existed and for one this
        // installation cannot see — but here the DB breaks the tie. Every page
        // and slide row is created only after `ensureContentRepo` (page.service
        // `createPage`, slide.service `create`), so a single source row proves
        // the repo was created at some point. Rows present + a 404 therefore
        // means deleted, renamed, or out of the installation's reach: a real
        // failure, and one the user can act on.
        //
        // It has to THROW rather than warn. Warning marks the phases `done`,
        // which finalizes the job COMPLETED — and a completed job cannot be
        // retried (the retry endpoint refuses anything but FAILED) while a
        // `done` phase is skipped on resume. That would strand an instructor
        // with an empty term-rollover classroom and no way back. Failing keeps
        // the job retryable, so granting access and retrying recovers content.
        const [sourcePages, sourceSlides] = await Promise.all([
          wantPages ? prisma.page.count({ where: { classroom_id: job.source_classroom_id } }) : 0,
          wantSlides ? prisma.slide.count({ where: { classroom_id: job.source_classroom_id } }) : 0,
        ]);
        if (sourcePages + sourceSlides > 0) {
          throw new Error(
            `source content repository ${source.orgLogin}/${source.repo} could not be cloned, but ` +
              `the source classroom has ${sourcePages + sourceSlides} item(s) of content to copy. ` +
              `The repository may have been deleted or renamed, or the Classmoji GitHub App may no ` +
              `longer have access to it. Nothing was changed — fix the access and retry.`
          );
        }
      }

      if (!clone.pushed) {
        // Nothing reached the target repo. Creating rows now would point every
        // page and deck at a path that does not exist — a classroom full of
        // broken content, which is worse than an empty one. Say why and stop.
        writer.addWarnings([describeEmptyCopy(source, clone.skipped)]);
        writer.patch(
          ...activePhases.map(phase => ({ phase, status: 'done' as const, note: null }))
        );
        await writer.flush();
        return { pages: 0, slides: 0, pushed: false, files: clone.files };
      }

      const counts = { pages: 0, slides: 0 };
      if (wantPages) {
        counts.pages = await importPageRows({
          prisma,
          job,
          writer,
          source,
          target,
          copied: clone.copied,
          media,
          ...(pagePlan ? { plan: pagePlan } : {}),
        });
        // "Appears on" for the copied terms, from the pushed pages.
        if (job.progress.phases.lexicon?.status === 'done' && clone.termUses && pagePlan) {
          await recordCopiedPageTermUses({
            classroomId: job.classroom_id,
            sourcePages: pagePlan.sourceRows,
            pages: writer.progress.id_maps?.pages ?? {},
            termUses: clone.termUses,
            warn: detail => writer.addWarnings([detail]),
          });
        }
      }
      if (wantSlides) {
        counts.slides = await importSlideRows({
          prisma,
          job,
          writer,
          copied: clone.copied,
          media,
          ...(slidePlan ? { plan: slidePlan } : {}),
        });
      }

      // Rebuilt wholesale from the TARGET's rows — the source's manifest was
      // deliberately dropped from the pushed tree.
      if (counts.pages > 0 || counts.slides > 0) {
        try {
          await ClassmojiService.contentManifest.saveManifest(job.classroom_id);
        } catch (error: unknown) {
          writer.addWarnings([`manifest: failed to refresh target manifest: ${errText(error)}`]);
        }
      }

      writer.patch(...activePhases.map(phase => ({ phase, status: 'done' as const, note: null })));
      writer.mergeCounts(counts);
      await writer.flush();

      return { ...counts, pushed: clone.pushed, files: clone.files };
    } catch (error: unknown) {
      await writer.flush();
      throw error;
    }
  },
});

/**
 * How long the media step copies before it stops starting new files: well
 * inside its `maxDuration`, so a library too large for one run stops cleanly
 * (every copy so far recorded, the job FAILED on this phase) rather than being
 * cut off in the middle of a copy. Retry continues where it stopped.
 */
export const MEDIA_LIBRARY_BUDGET_MS = 50 * 60 * 1000;

/**
 * Copy the source's media library into the new class: every file of it, so
 * the new class's library holds what the source's does — the ones the copied
 * pages and decks reference (the content phase copied those, and they are
 * reused here, never copied twice) and the ones nothing references.
 *
 * The same copy as the content phase's (`openImportMediaCopy`), reopened from
 * the job row exactly as a retried content phase reopens it: the pairs the
 * content phase recorded (`id_maps.media`) and the job's id as the seed every
 * copy's id is derived from. That is what lets this run, and every retry of
 * it, find each copy already made, by its recorded pair or its derived id.
 * Reads only the job's source classroom (which `assertSourceAccess` proved the
 * requester owns or teaches) and writes only into the job's own classroom.
 *
 * Writes no audit row: the import's one finished row counts the files
 * (`media_files`).
 */
export async function copyMediaLibrary({
  job,
  writer,
  deadline,
  now = Date.now,
}: {
  job: LoadedImportJob;
  writer: Pick<
    ProgressWriter,
    'patch' | 'mergeCounts' | 'mergeIdMaps' | 'addWarnings' | 'setMediaLibraryWarnings' | 'flush'
  >;
  /** When to stop starting copies (a `now()` value). */
  deadline: number;
  now?: () => number;
}): Promise<{ total: number; inPlace: number }> {
  writer.patch({ phase: 'media', status: 'running', note: null });
  await writer.flush();

  const media = ClassmojiService.contentImport.openImportMediaCopy({
    sourceClassroomId: job.source_classroom_id,
    targetClassroomId: job.classroom_id,
    importedBy: job.requested_by,
    warn: detail => writer.addWarnings([`media: ${detail}`]),
    knownCopies: job.progress.id_maps?.media ?? {},
    onCopied: (sourceMediaId, copyMediaId) =>
      writer.mergeIdMaps({ media: { [sourceMediaId]: copyMediaId } }),
    copyIdSeed: job.id,
  });

  const result = await media.copyLibrary({
    shouldStop: () => now() >= deadline,
    // `done` is the files in place, the same number `media_files` records.
    onProgress: ({ done, total }) =>
      writer.patch({ phase: 'media', status: 'running', done, total }),
  });
  writer.mergeCounts({ media_files: result.inPlace });
  // A few summaries for this run, replacing an earlier attempt's: a retried
  // phase never adds to them, and a large library cannot fill the job's
  // bounded list before the later phases write theirs.
  writer.setMediaLibraryWarnings(result.warnings);

  if (result.stopped) {
    await writer.flush();
    throw new Error(
      `Copied ${result.inPlace} of ${result.total} media files. Retry the import to copy the rest.`
    );
  }

  writer.patch({
    phase: 'media',
    status: 'done',
    done: result.inPlace,
    total: result.total,
    note: null,
  });
  await writer.flush();
  return { total: result.total, inPlace: result.inPlace };
}

/**
 * Copy the source's media library (`copyMediaLibrary`), after the content.
 *
 * A step of its own rather than the content phase's tail: the content phase
 * is skipped once its chips are done and returns early when it pushed nothing,
 * and a library can be far larger than any content pass — on its own, a
 * library that does not fit one run fails just this phase, and the retry
 * continues it without cloning and pushing the content again.
 */
export const importMediaTask = task({
  id: 'import-media',
  retry: { maxAttempts: 1 },
  maxDuration: 3600,
  run: async ({ importJobId }: { importJobId: string }) => {
    const prisma = getPrisma();
    const job = await loadJob(prisma, importJobId);
    const writer = new ProgressWriter(prisma, job);
    try {
      return await copyMediaLibrary({
        job,
        writer,
        deadline: Date.now() + MEDIA_LIBRARY_BUDGET_MS,
      });
    } catch (error: unknown) {
      // The pairs recorded so far reach the row before the failure does.
      await writer.flush();
      throw error;
    }
  },
});

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The banner line for a content copy that moved nothing.
 *
 * Worth distinguishing, because only one of these is the user's to act on. The
 * 'missing' wording can state plainly that the source never had content: the
 * caller has already proven it, by failing instead of warning whenever the
 * source classroom still owns page or slide rows.
 */
function describeEmptyCopy(
  source: { orgLogin: string; repo: string },
  skipped: CloneSkipReason
): string {
  const repo = `${source.orgLogin}/${source.repo}`;
  const reason = {
    missing: `the source classroom never published any content (it has no ${repo} repository)`,
    empty: `the source content repository ${repo} is empty`,
    pruned: 'the source had no content of the types you selected',
  }[skipped];
  return `content: nothing was copied — ${reason}. No pages or decks were created.`;
}

type SourcePageRow = Awaited<ReturnType<PrismaClient['page']['findMany']>>[number];
type SourceSlideRow = Awaited<ReturnType<PrismaClient['slide']['findMany']>>[number];

/**
 * Rows an earlier attempt of this job created but never recorded: it died
 * before its id pairs reached `id_maps`. Found by their derived ids, in the
 * TARGET classroom (the query is scoped to it), and taken only when the row is
 * at the content path the copy gives that source row. Source id → row id.
 *
 * Without this a retry would plan new rows for them under the same derived
 * ids, and each insert would have to be adopted one by one after a unique
 * violation (`adoptsEarlierRow`); the clone's link rewrite needs the ids before
 * any insert runs.
 */
async function unrecordedRows<Row extends { id: string; content_path: string }>(
  sourceRows: readonly Row[],
  existing: Readonly<Record<string, string>>,
  deriveId: (sourceId: string) => string,
  findInTarget: (ids: string[]) => Promise<{ id: string; content_path: string }[]>
): Promise<Record<string, string>> {
  const bySourceRow = new Map<string, Row>();
  for (const row of sourceRows) {
    if (!Object.hasOwn(existing, row.id)) bySourceRow.set(deriveId(row.id), row);
  }
  if (bySourceRow.size === 0) return {};
  const found: Record<string, string> = {};
  for (const row of await findInTarget([...bySourceRow.keys()])) {
    const source = bySourceRow.get(row.id);
    if (source && row.content_path === source.content_path) found[source.id] = row.id;
  }
  return found;
}

/**
 * Which source pages get a row and with which id: the job's recorded ids, then
 * every other page, oldest first, with the id derived from the job
 * (`importedContentId`). Computed once, before the clone, and handed to both
 * the clone (its link rewrite) and `importPageRows`.
 *
 * No plan limit: an import copies every page whatever the target's plan
 * (decided for #1127). The Free plan's limit refuses only what is created
 * afterwards (`planLimits.assertCanCreateContent`), and the finished import
 * says so (`FREE_PLAN_COPY_NOTE`, `freePlanNoteDue`).
 */
export async function planPageRows(
  prisma: PrismaClient,
  job: Pick<LoadedImportJob, 'id' | 'classroom_id' | 'source_classroom_id'>,
  progress: ImportProgress
): Promise<ContentRowPlan<SourcePageRow>> {
  const sourceRows = await prisma.page.findMany({
    where: { classroom_id: job.source_classroom_id },
    orderBy: { created_at: 'asc' },
  });
  const existing = progress.id_maps?.pages ?? {};
  const deriveId = (id: string) => importedContentId(job.id, 'page', id);
  const recovered = await unrecordedRows(sourceRows, existing, deriveId, ids =>
    prisma.page.findMany({
      where: { classroom_id: job.classroom_id, id: { in: ids } },
      select: { id: true, content_path: true },
    })
  );
  return planContentRows({
    sourceRows,
    existing,
    recovered,
    remaining: null,
    limit: null,
    deriveId,
  });
}

/**
 * Slide equivalent of `planPageRows`: every deck, file and link gets a row (and
 * an id), whatever the target's plan.
 */
export async function planSlideRows(
  prisma: PrismaClient,
  job: Pick<LoadedImportJob, 'id' | 'classroom_id' | 'source_classroom_id'>,
  progress: ImportProgress
): Promise<ContentRowPlan<SourceSlideRow>> {
  const sourceRows = await prisma.slide.findMany({
    where: { classroom_id: job.source_classroom_id },
    orderBy: { created_at: 'asc' },
  });
  const existing = progress.id_maps?.slides ?? {};
  const deriveId = (id: string) => importedContentId(job.id, 'slide', id);
  const recovered = await unrecordedRows(sourceRows, existing, deriveId, ids =>
    prisma.slide.findMany({
      where: { classroom_id: job.classroom_id, id: { in: ids } },
      select: { id: true, content_path: true },
    })
  );
  return planContentRows({
    sourceRows,
    existing,
    recovered,
    remaining: null,
    limit: null,
    deriveId,
  });
}

/**
 * May this failed insert adopt the row already holding its planned id?
 *
 * The ids are derived, so a retry whose earlier attempt created the row but
 * died before its id pair reached `id_maps` inserts the same id again. That
 * row is this import's own work, and it is adopted instead of failing — but
 * only when it is provably that row: in the TARGET classroom, at the SAME
 * content path. Decided by the row, never by which constraint the error
 * names: an orphan collides on id, title and slug at once, and Postgres
 * reports one of them. A unique violation with no row at the planned id (a
 * title or slug clash with some other row) is never adopted.
 */
async function adoptsEarlierRow(
  error: unknown,
  findById: () => Promise<{ classroom_id: string; content_path: string } | null>,
  expected: { classroom_id: string; content_path: string }
): Promise<boolean> {
  if (!isUniqueViolation(error)) return false;
  try {
    const row = await findById();
    return (
      row !== null &&
      row.classroom_id === expected.classroom_id &&
      row.content_path === expected.content_path
    );
  } catch {
    return false;
  }
}

/**
 * Create the target Page rows for every source page not already imported.
 *
 * `content_path` is copied VERBATIM: the git push already put the files at
 * exactly those paths in the fresh target repo. Only the header image URL is
 * rewritten, with the same pure helper that rewrote the pushed files, so a
 * deleted source repo cannot 404 the imported page's banner.
 *
 * Exported only so the warn-vs-throw split below can be tested directly. Every
 * dependency it needs is already a parameter, so a unit test costs two stubs;
 * reaching it through `importContentTask.run` would mean standing up loadJob, a
 * ProgressWriter and a whole clone. Not part of the module's API — nothing else
 * calls it.
 */
export async function importPageRows({
  prisma,
  job,
  writer,
  source,
  target,
  copied,
  media,
  plan,
}: {
  prisma: PrismaClient;
  job: LoadedImportJob;
  writer: ProgressWriter;
  source: { orgLogin: string; repo: string };
  target: { orgLogin: string; repo: string };
  /**
   * The content phase's media copy, shared with the clone. A cover that is a
   * `media://` reference (or a signed media URL) is copied into the target's
   * media before its row is written, and repointed at the copy — or left as it
   * was, with a named warning, when it cannot be. Absent: covers verbatim.
   */
  media?: RolloverMediaCopy;
  /**
   * Every repo path the clone pushed — what `header_image_url` is checked
   * against for the chained-import rewrite. The tree and the rows have to
   * answer "did that file come along?" the same way, so this is the SAME set
   * the clone gated its own file rewrites on. Absent simply means no chained
   * rewriting on this column.
   */
  copied?: ReadonlySet<string>;
  /**
   * The plan the clone's link rewrite used (`planPageRows`): which pages get a
   * row, with which id. Absent: planned here, by the same function.
   */
  plan?: ContentRowPlan<SourcePageRow>;
}): Promise<number> {
  const { rewriteContentUrls } = ClassmojiService.contentImport;
  const { createWithUniquePageSlug, isPageSlugConflict } = ClassmojiService.page;
  const {
    sourceRows: sourcePages,
    already,
    recovered,
    planned,
  } = plan ?? (await planPageRows(prisma, job, writer.progress));
  const total = sourcePages.length;
  writer.patch({ phase: 'pages', status: 'running', done: already.size, total });
  // The slugs the source pages keep: a page that falls back to its title's
  // slugs takes none of these while it has another (`pageSlugCandidates`).
  const keptSlugs = new Set(sourcePages.flatMap(page => (page.slug ? [page.slug] : [])));

  let done = already.size;
  let created = 0;
  const warnings: string[] = [];
  // Chained header-image references left alone because the file is not in the
  // copy. Reported once for the whole pass, never once per page.
  let uncopiedRefs = 0;
  const onUncopiedRef = (): void => {
    uncopiedRefs++;
  };
  // Every cover this attempt is about to write, copied first — in one call, so
  // the source rows are proven in one query. Pages an earlier attempt already
  // imported are left out: their rows exist, and copying their covers again
  // would only make copies nothing names.
  await media?.prepare(
    sourcePages
      .filter(page => !already.has(page.id) && !recovered.has(page.id))
      .map(page => page.header_image_url)
  );
  for (const page of sourcePages) {
    // Resume: this page's row already exists from an earlier attempt. It still
    // counts as done — it IS imported — and it is not warned about.
    if (already.has(page.id)) continue;
    // An earlier attempt's row that never reached `id_maps`: record it.
    const found = recovered.get(page.id);
    if (found) {
      writer.mergeIdMaps({ pages: { [page.id]: found } });
      created++;
      done++;
      writer.patch({ phase: 'pages', status: 'running', done, total });
      continue;
    }
    // Every row not already imported is planned (`planPageRows` sets no
    // limit); a source row without an id is one the plan did not see.
    const id = planned.get(page.id);
    if (!id) {
      done++;
      writer.patch({ phase: 'pages', status: 'running', done, total });
      continue;
    }
    try {
      // `slug` is unique per classroom, and two source pages can normalize to
      // the same one ("Lab 1" and "Lab-1"). Writing the derived value straight
      // in would make the second page 23505 and be swallowed by the catch below
      // as a warning — an import that silently drops a page. The shared walker
      // also yields NULL (never '') for a title with no usable characters.
      // It tries the source page's slug first (`keep`): the copy keeps the
      // page's site address, which a page renamed since it was made no longer
      // derives from its title. Taken, the title's candidates follow, the
      // slugs other source pages keep last (`avoid`).
      const row = await createWithUniquePageSlug(
        page.title,
        slug =>
          prisma.page.create({
            data: {
              // The planned id: the pushed content already links to it.
              id,
              classroom_id: job.classroom_id,
              title: page.title,
              slug,
              content_path: page.content_path,
              created_by: job.requested_by,
              is_draft: true,
              is_public: false,
              width: page.width,
              show_in_student_menu: page.show_in_student_menu,
              menu_order: page.menu_order,
              header_image_url: page.header_image_url
                ? rewriteContentUrls(page.header_image_url, {
                    sourceLogin: source.orgLogin,
                    sourceRepo: source.repo,
                    sourcePath: '',
                    targetLogin: target.orgLogin,
                    targetRepo: target.repo,
                    targetPath: '',
                    // A header image is a reference like any other, and a page
                    // whose classroom arrived by import can hold one naming the
                    // repo two hops back. Without these it is the one reference
                    // the copy leaves behind — the tree got rewritten, the row
                    // did not.
                    ...(copied ? { targetHasPath: (p: string) => copied.has(p) } : {}),
                    onUncopiedRef,
                    ...(media ? { rewriteMedia: (text: string) => media.rewrite(text) } : {}),
                  })
                : page.header_image_url,
              header_image_position: page.header_image_position,
            },
          }),
        { keep: page.slug, avoid: keptSlugs }
      );
      writer.mergeIdMaps({ pages: { [page.id]: row.id } });
      created++;
    } catch (error: unknown) {
      // A slug collision is NOT a warning. The walker above absorbs every 23505
      // it can act on and exhausts into PAGE_SLUG_UNAVAILABLE, so a raw P2002 on
      // [classroom_id, slug] reaching here means its premise is broken — most
      // plausibly this code running against a database whose unique index
      // predates it, where `slug` went straight in. Warning would drop a page
      // per collision and still finish the job COMPLETED, which the retry
      // endpoint refuses to replay; the instructor would be left with a
      // silently incomplete classroom. Throwing fails the phase and keeps the
      // job retryable, the same trade the 'missing' clone branch makes above.
      if (isPageSlugConflict(error)) throw error;
      if (
        await adoptsEarlierRow(
          error,
          () =>
            prisma.page.findUnique({
              where: { id },
              select: { classroom_id: true, content_path: true },
            }),
          { classroom_id: job.classroom_id, content_path: page.content_path }
        )
      ) {
        writer.mergeIdMaps({ pages: { [page.id]: id } });
        created++;
        continue;
      }
      warnings.push(`pages: DB row failed for "${page.title}": ${errText(error)}`);
    } finally {
      done++;
      writer.patch({ phase: 'pages', status: 'running', done, total });
    }
  }

  if (uncopiedRefs > 0) {
    logger.warn('content import: uncopied header image references', {
      refs: uncopiedRefs,
      org: source.orgLogin,
    });
    warnings.push(
      `pages: left ${uncopiedRefs} header image reference(s) into another ${source.orgLogin} ` +
        `repository untouched — those files are not in this copy`
    );
  }

  writer.addWarnings(warnings);
  return created;
}

/** The warning when the copied pages' term uses could not be recorded. */
export const TERM_USES_WARNING = 'lexicon: the pages each copied term appears on were not recorded';

/** The warning when the copied terms' modules could not be filled in. */
export const TERM_MODULES_WARNING = 'lexicon: the modules of some copied terms were not filled in';

/**
 * The copied pages' term uses ("Appears on"), from the term ids each pushed
 * page marks (`clone.termUses`, by `content_path`): every source page with a
 * row in the new class, those an earlier attempt made included, since that
 * attempt may have stopped before it recorded them. Each page's uses are
 * replaced (`ClassmojiService.lexiconImport.recordImportedTermUses`). A
 * failure is one warning, in fixed text: the pages are copied, and a page's
 * uses are written again at its next save.
 */
export async function recordCopiedPageTermUses({
  classroomId,
  sourcePages,
  pages,
  termUses,
  warn,
}: {
  classroomId: string;
  sourcePages: readonly { id: string; content_path: string }[];
  pages: Readonly<Record<string, string>>;
  termUses: ReadonlyMap<string, string[]>;
  warn: (detail: string) => void;
}): Promise<void> {
  const uses = sourcePages.flatMap(page => {
    const pageId = pages[page.id];
    return pageId ? [{ pageId, termIds: termUses.get(page.content_path) ?? [] }] : [];
  });
  try {
    await ClassmojiService.lexiconImport.recordImportedTermUses({ classroomId, uses });
  } catch (error: unknown) {
    logger.error('import: term uses not recorded', { classroomId, error: errText(error) });
    warn(TERM_USES_WARNING);
  }
}

/**
 * Slide equivalent of importPageRows. Takes no repo coordinates: a slide
 * carries no URL-bearing column of its own (a deck's asset URLs live inside
 * deck.json, which the push already rewrote), and `slug` is copied verbatim
 * because it IS the content path segment.
 *
 * ## Why `kind` and the source columns have to come along
 *
 * Because the whole of a non-deck slide is in them. A FILE slide is a row
 * naming an uploaded document and a LINK slide is a row naming a URL — neither
 * has an `index.html` behind it — so a copy that wrote only the columns a deck
 * uses would land every one of them as an empty DECK: a slide that opens to a
 * blank reveal.js frame, with the document orphaned in the repo and the link
 * simply gone. The columns are copied VERBATIM, `source_path` included, because
 * unlike the per-file importer this path pushes the source tree unchanged and
 * never dedupes a slug: the document is at the same path in the target repo
 * that it was at in the source one.
 *
 * ## And why a FILE slide can still be skipped
 *
 * The clone is pruned (a slides-only import drops `pages/`) and a source repo
 * can be missing the document its row names. `copied` is what the push actually
 * put in the target, so a FILE row whose document is not in it would point at a
 * path that does not exist — a download that 404s, which is worse than a slide
 * that was never copied and said so. Same rule as `collectSlideFile` on the
 * per-file path: warn, create no row.
 */
export async function importSlideRows({
  prisma,
  job,
  writer,
  copied,
  media,
  plan,
}: {
  prisma: PrismaClient;
  job: LoadedImportJob;
  writer: ProgressWriter;
  /**
   * Every repo path the clone pushed. A FILE slide's document must be in it.
   * Absent means the caller cannot say, and a FILE row is created on trust —
   * the push either carried the whole tree or the caller returned before here.
   */
  copied?: ReadonlySet<string>;
  /**
   * The content phase's media copy. A FILE slide whose document is in MEDIA
   * (`media_id`) has nothing in the tree; its object is copied into the
   * target's media and the new row names the copy — or the slide is skipped,
   * warned, when it cannot be (a row naming the source's object downloads
   * nothing here). Absent: such a slide is skipped.
   */
  media?: RolloverMediaCopy & { copyObject(sourceMediaId: string): Promise<string | null> };
  /** The plan the clone's link rewrite used (`planSlideRows`). Absent: planned here. */
  plan?: ContentRowPlan<SourceSlideRow>;
}): Promise<number> {
  const {
    sourceRows: sourceSlides,
    already,
    recovered,
    planned,
  } = plan ?? (await planSlideRows(prisma, job, writer.progress));
  const total = sourceSlides.length;
  writer.patch({ phase: 'slides', status: 'running', done: already.size, total });

  let done = already.size;
  let created = 0;
  const warnings: string[] = [];
  // Every media document this attempt will need, copied in one pass (one
  // query) — the per-slide `copyObject` below then only looks the copy up.
  await media?.prepare(
    sourceSlides
      .filter(
        slide =>
          !already.has(slide.id) &&
          !recovered.has(slide.id) &&
          slide.kind === 'FILE' &&
          slide.media_id
      )
      .map(slide => `media://${slide.media_id}`)
  );
  for (const slide of sourceSlides) {
    if (already.has(slide.id)) continue;
    // An earlier attempt's row that never reached `id_maps`: record it.
    const found = recovered.get(slide.id);
    if (found) {
      writer.mergeIdMaps({ slides: { [slide.id]: found } });
      created++;
      done++;
      writer.patch({ phase: 'slides', status: 'running', done, total });
      continue;
    }
    // Every row not already imported is planned (`planSlideRows` sets no
    // limit); a source row without an id is one the plan did not see.
    const id = planned.get(slide.id);
    if (!id) {
      done++;
      writer.patch({ phase: 'slides', status: 'running', done, total });
      continue;
    }
    try {
      // A FILE row is only worth creating if its document came across. The
      // path is not remapped on this route — the tree was pushed as it stood —
      // so the row's own `source_path` is what the target holds it under.
      // A document in media: copy the object, and the row names the copy.
      let mediaId: string | null = null;
      if (slide.kind === 'FILE' && slide.media_id) {
        mediaId = media ? await media.copyObject(slide.media_id) : null;
        if (!mediaId) {
          warnings.push(
            `slides: skipped "${slide.title}" — its file is in media storage and could not be ` +
              'copied into this class'
          );
          continue;
        }
      } else if (slide.kind === 'FILE') {
        const missing = !slide.source_path || (copied ? !copied.has(slide.source_path) : false);
        if (missing) {
          warnings.push(
            `slides: skipped "${slide.title}" — its file (${slide.source_path ?? 'no path'}) ` +
              'is not in the copied content repository'
          );
          continue;
        }
      }

      const row = await prisma.slide.create({
        data: {
          // The planned id: the pushed content already links to it.
          id,
          classroom_id: job.classroom_id,
          title: slide.title,
          slug: slide.slug,
          content_path: slide.content_path,
          created_by: job.requested_by,
          is_draft: true,
          is_public: false,
          allow_team_edit: slide.allow_team_edit,
          show_speaker_notes: slide.show_speaker_notes,
          // The kind, and with it whatever that kind is made of. Verbatim: this
          // route pushes the source tree unchanged and never dedupes a slug, so
          // the document is at the path the row already names.
          kind: slide.kind,
          source_path: slide.source_path,
          source_filename: slide.source_filename,
          source_mime: slide.source_mime,
          source_size: slide.source_size,
          source_url: slide.source_url,
          ...(mediaId ? { media_id: mediaId } : {}),
        },
      });
      writer.mergeIdMaps({ slides: { [slide.id]: row.id } });
      created++;
    } catch (error: unknown) {
      if (
        await adoptsEarlierRow(
          error,
          () =>
            prisma.slide.findUnique({
              where: { id },
              select: { classroom_id: true, content_path: true },
            }),
          { classroom_id: job.classroom_id, content_path: slide.content_path }
        )
      ) {
        writer.mergeIdMaps({ slides: { [slide.id]: id } });
        created++;
        continue;
      }
      warnings.push(`slides: DB row failed for "${slide.title}": ${errText(error)}`);
    } finally {
      done++;
      writer.patch({ phase: 'slides', status: 'running', done, total });
    }
  }

  writer.addWarnings(warnings);
  return created;
}

/**
 * Copy the module containers LAST: their items reference repositories, quizzes,
 * pages, slides and forms by id, and every one of those maps was minted by an
 * earlier phase and carried here on the job row — including the modules the
 * repository and form copies already made, which are reused rather than
 * created twice.
 *
 * Quizzes come along with the modules where the create action decided they are
 * copied (`selections.quizzes`, `classroomImport.quizzesCopyable`: on any plan;
 * a class on the Free plan keeps them hidden until it is on Pro): every quiz placed in a
 * source module, with or without a repository, except the quizzes of a
 * repository the user chose to bring without them. A quiz the repository copy
 * already brought (with its assignment) is not copied twice. The ids this
 * phase resolves are saved as it finishes, and the service is idempotent, so a
 * retry after a partial run reuses what is already there.
 */
export const importModulesTask = task({
  id: 'import-modules',
  // Database only and idempotent (see above), so a connection blip retries.
  ...retryOnDatabaseBlip,
  maxDuration: 900,
  run: async ({ importJobId }: { importJobId: string }) => {
    const prisma = getPrisma();
    const job = await loadJob(prisma, importJobId);
    const writer = new ProgressWriter(prisma, job);

    writer.patch({ phase: 'modules', status: 'running' });
    await writer.flush();

    const idMaps = job.progress.id_maps ?? {};
    const repositories = job.selections.repositories ?? [];
    // A job saved before the action decided this for the whole classroom
    // copies quizzes when any picked repository asked for its quizzes (then
    // every placed quiz but those of a repository picked without them), and
    // none otherwise.
    const quizzesImported =
      job.selections.quizzes ?? repositories.some(r => r.includeQuizzes === true);
    const summary = await ClassmojiService.classroomConfigImport.importModules(
      job.source_classroom_id,
      job.classroom_id,
      {
        repositories: idMaps.repositories ?? {},
        quizzes: idMaps.quizzes ?? {},
        pages: idMaps.pages ?? {},
        slides: idMaps.slides ?? {},
        forms: idMaps.forms ?? {},
        modules: idMaps.modules ?? {},
      },
      {
        quizzesImported,
        declinedQuizRepositoryIds: repositories
          .filter(r => r.includeQuizzes !== true)
          .map(r => r.id),
      }
    );

    writer.mergeIdMaps(summary.id_maps);
    // The copied terms whose module had no copy when the lexicon phase ran:
    // now every copied module does. Only the import's own terms, and only
    // those still without one (idempotent). A failure is one warning, in
    // fixed text, and the modules phase still finishes.
    const lexiconTerms = job.progress.id_maps?.lexicon_terms ?? {};
    if (Object.keys(lexiconTerms).length > 0) {
      try {
        await ClassmojiService.lexiconImport.placeImportedTermModules({
          sourceClassroomId: job.source_classroom_id,
          targetClassroomId: job.classroom_id,
          terms: lexiconTerms,
          modules: writer.progress.id_maps?.modules ?? {},
          deriveId: sourceId => importedContentId(job.id, 'term', sourceId),
        });
      } catch (error: unknown) {
        logger.error('import: copied terms’ modules not filled in', {
          classroomId: job.classroom_id,
          error: errText(error),
        });
        writer.addWarnings([TERM_MODULES_WARNING]);
      }
    }
    if (summary.quizzes > 0) {
      writer.mergeCounts({ quizzes: (writer.progress.counts?.quizzes ?? 0) + summary.quizzes });
    }
    writer.mergeCounts({ modules: summary.modules });
    if (summary.skipped_items > 0) {
      writer.addWarnings([
        `modules: ${summary.skipped_items} item${summary.skipped_items === 1 ? '' : 's'} could not be remapped and were skipped`,
      ]);
    }
    writer.patch({
      phase: 'modules',
      status: 'done',
      summary: `${summary.modules} module${summary.modules === 1 ? '' : 's'}, ${summary.items} item${summary.items === 1 ? '' : 's'}`,
    });
    await writer.flush();

    return summary;
  },
});

/**
 * Copy the links LAST: a link is written only once both of its ends exist in
 * the target, and its ends come from every earlier phase — pages and decks
 * from content, quizzes and their assignments from the create request and
 * from modules, repositories, forms and calendar events from the create
 * request. All of those reach this run as the job's id maps.
 *
 * What it copies: each page's and deck's links to a repository, an
 * assignment or a quiz (a quiz's source material, in its order), and each
 * calendar event's links to pages, decks and assignments (with the month
 * view's star), whenever both ends were copied (`importLinks.copyImportLinks`).
 * A link with an end that was not copied is left out and logged, never warned:
 * the importer did not choose that end. Database only and idempotent (each
 * copy's id is derived from its source row), so a retry adds what a failed
 * run missed and nothing twice; the counts are the links in place. The link
 * copy, the ordering and the start page each run whatever became of the
 * others; a failed link copy then fails the phase (retried as above, and a
 * failed job can be retried), a failed ordering or start page warns. When it
 * placed a page or deck on a repository or assignment, the content manifest
 * is rebuilt (best effort), since the content phase wrote it without them.
 *
 * It also puts each copied module's assignments back in the source's order
 * (`importLinks.orderImportedModuleAssignments`): the request placed its REPO
 * and FORM copies before the modules phase added the QUIZ ones. Once per
 * import (`modules_ordered`): a retry leaves the modules as they are. And it
 * points the student start page at the copy of the source page it named
 * (`importLinks.placeStartPage`), when the settings copy brought one.
 *
 * Runs only for a job that carries the phase: a job made before links were
 * copied has none, and the orchestrator never plans it.
 */
export const importLinksTask = task({
  id: 'import-links',
  // Database only and idempotent (see above), so a connection blip retries.
  ...retryOnDatabaseBlip,
  maxDuration: 900,
  run: async ({ importJobId }: { importJobId: string }) => {
    const prisma = getPrisma();
    const job = await loadJob(prisma, importJobId);
    const writer = new ProgressWriter(prisma, job);

    writer.patch({ phase: 'links', status: 'running' });
    await writer.flush();

    const idMaps = job.progress.id_maps ?? {};
    // Three steps, each on its own: a failure of one never skips another
    // (the start page does not wait on the links, nor they on it). A failed
    // link copy then fails the phase, once every step has run, so a database
    // blip retries it and a failed job can be retried (a COMPLETED one
    // cannot); each step is idempotent. A failed ordering or start page is a
    // warning and the phase goes on: everything was copied. Neither warns when
    // the phase fails anyway, since its retry runs them again.
    let summary: Awaited<ReturnType<typeof ClassmojiService.importLinks.copyImportLinks>> | null =
      null;
    let linkFailure: unknown = null;
    try {
      summary = await ClassmojiService.importLinks.copyImportLinks({
        sourceClassroomId: job.source_classroom_id,
        targetClassroomId: job.classroom_id,
        idMaps: {
          repositories: idMaps.repositories ?? {},
          quizzes: idMaps.quizzes ?? {},
          pages: idMaps.pages ?? {},
          slides: idMaps.slides ?? {},
          forms: idMaps.forms ?? {},
          calendar_events: idMaps.calendar_events ?? {},
        },
      });
    } catch (error: unknown) {
      logger.error('import: link copy failed', { importJobId, error: errText(error) });
      linkFailure = error;
    }
    // Each copied module's assignments in the source's order, now that the
    // modules phase has added the quiz assignments after the request's. Once
    // per import: when an earlier run of this phase ordered them (a retry),
    // they are left as they are, so an order someone made since is kept.
    if (!job.progress.modules_ordered) {
      try {
        await ClassmojiService.importLinks.orderImportedModuleAssignments({
          sourceClassroomId: job.source_classroom_id,
          targetClassroomId: job.classroom_id,
          idMaps: {
            modules: idMaps.modules ?? {},
            repositories: idMaps.repositories ?? {},
            quizzes: idMaps.quizzes ?? {},
            forms: idMaps.forms ?? {},
          },
        });
        writer.markModulesOrdered();
        // Saved now, not at the next scheduled write: a process that dies
        // before then would lose it, and a Retry would order them again.
        // flush() never throws (a failed write is logged and stays dirty for
        // the phase's last flush), so it cannot become the warning below.
        await writer.flush();
      } catch (error: unknown) {
        logger.error('import: ordering module assignments failed', {
          importJobId,
          error: errText(error),
        });
        if (!linkFailure) writer.addWarnings([MODULE_ORDER_WARNING]);
      }
    }
    // The student start page: the create request wrote the dashboard in
    // place of a source page; now that pages exist, point it at that page's
    // copy (unless the owner has picked another since).
    if (job.progress.start_page_source_id) {
      try {
        await ClassmojiService.importLinks.placeStartPage({
          targetClassroomId: job.classroom_id,
          sourcePageId: job.progress.start_page_source_id,
          pages: idMaps.pages,
        });
      } catch (error: unknown) {
        logger.error('import: start page failed', { importJobId, error: errText(error) });
        if (!linkFailure) {
          writer.addWarnings([`start page: failed to set the start page: ${errText(error)}`]);
        }
      }
    }
    if (!summary) {
      await writer.flush();
      throw linkFailure;
    }
    if (summary.left_out > 0) {
      logger.info('import: links left out (an end was not copied)', {
        importJobId,
        leftOut: summary.left_out,
      });
    }
    // The content manifest lists what sits on each repository and assignment,
    // and the content phase saved it before any link existed. Rebuilt from
    // the target's rows, best effort, as the content phase does. A push that
    // failed answers false rather than throwing, and warns the same.
    if (summary.placed_links > 0) {
      try {
        const saved = await ClassmojiService.contentManifest.saveManifest(job.classroom_id);
        if (!saved) writer.addWarnings(['manifest: failed to refresh target manifest']);
      } catch (error: unknown) {
        writer.addWarnings([`manifest: failed to refresh target manifest: ${errText(error)}`]);
      }
    }

    writer.mergeCounts({
      content_links: summary.content_links,
      calendar_links: summary.calendar_links,
    });
    writer.patch({
      phase: 'links',
      status: 'done',
      summary: `${summary.content_links} content link${summary.content_links === 1 ? '' : 's'}, ${summary.calendar_links} calendar link${summary.calendar_links === 1 ? '' : 's'}`,
    });
    await writer.flush();

    return summary;
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Orchestrator
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Every child takes the same bare payload and the orchestrator only reads
 * `.ok`/`.error` off the result, so the plan is typed on that shape alone —
 * the children's differing outputs would otherwise have no common type.
 */
type ImportChildTask = {
  triggerAndWait: (payload: {
    importJobId: string;
  }) => Promise<{ ok: true } | { ok: false; error: unknown }>;
};

/** One phase of the run: which child performs it, and which chips it owns. */
interface PhasePlan {
  /** Value written to the coarse `ImportJob.phase` column. */
  name: string;
  child: ImportChildTask;
  /** Progress phase keys marked failed if the child fails. */
  keys: ImportPhaseUpdate['phase'][];
}

/**
 * The one row of a finished attempt, in the classroom imported INTO (the
 * job's own `classroom_id`; never the source, where the person may hold
 * another role or none): IMPORT_JOB / UPDATE on the job with
 * `importFinishedAuditData`, for the person who started the attempt, or a
 * system row when the payload names no one. Nothing when the job is gone or
 * did not reach a final state (the status write itself failed). Never throws.
 */
async function recordImportFinished(
  prisma: PrismaClient,
  importJobId: string,
  actor: AuditActor | null
) {
  try {
    const job = await prisma.importJob.findUnique({
      where: { id: importJobId },
      select: {
        id: true,
        classroom_id: true,
        source_classroom_id: true,
        requested_by: true,
        status: true,
        phase: true,
        progress: true,
        warnings: true,
      },
    });
    const data = job ? importFinishedAuditData(job) : null;
    if (!job || !data) return;
    const row = {
      classroomId: job.classroom_id,
      resourceType: 'IMPORT_JOB' as const,
      resourceId: job.id,
      action: 'UPDATE' as const,
    };
    if (actor) {
      await ClassmojiService.audit.recordForActor(actor, { ...row, data });
    } else {
      await ClassmojiService.audit.recordSystem({
        ...row,
        // The orchestrator's id is the source of its system rows.
        source: CLASSROOM_IMPORT_TASK_ID,
        data: { ...data, requested_by: job.requested_by },
      });
    }
  } catch (error: unknown) {
    logger.error('import: finished row not written', { importJobId, error: errText(error) });
  }
}

export const classroomImportTask = task({
  // Shared with the service that starts it by id (`classroomImport.service.ts`).
  id: CLASSROOM_IMPORT_TASK_ID,
  // A partial import must never be replayed from the top: the per-item creates
  // are not idempotent. Recovery is the user-driven retry, which resumes.
  retry: { maxAttempts: 1 },
  maxDuration: 3600,
  run: async (payload: ClassroomImportPayload) => {
    const { importJobId } = payload;
    const prisma = getPrisma();
    const actor = parseAuditActor(payload.auditActor);
    let result: Awaited<ReturnType<typeof runImport>>;
    try {
      result = await runImport(prisma, importJobId);
    } catch (error: unknown) {
      // A throw ANYWHERE in the orchestrator itself — the ownership re-check, a
      // row re-read, a status write, the finalize — would otherwise leave the
      // job stuck RUNNING (or PENDING). The banner would poll that forever and
      // the retry endpoint refuses anything that is not FAILED, so the user
      // would have no way out at all. Record the failure, then rethrow so the
      // Trigger run is still marked failed.
      await prisma.importJob
        .update({
          where: { id: importJobId },
          data: { status: 'FAILED', error: errText(error) },
        })
        .catch(() => {});
      await recordImportFinished(prisma, importJobId, actor);
      throw error;
    }
    // Written once the job's final state is saved, outside the try, so a
    // failed write can never turn a finished import into a failed one.
    await recordImportFinished(prisma, importJobId, actor);
    return result;
  },
});

/** The orchestrator's body, extracted so one catch can cover all of it. */
async function runImport(prisma: PrismaClient, importJobId: string) {
  {
    let job = await loadJob(prisma, importJobId);

    await assertSourceAccess(prisma, job);

    await prisma.importJob.update({
      where: { id: job.id },
      data: { status: 'RUNNING', error: null },
    });

    const selections = job.selections.content ?? {};
    const wantsContent =
      job.progress.phases.pages?.status !== 'skipped' ||
      job.progress.phases.slides?.status !== 'skipped';

    const plan: PhasePlan[] = [];
    // Content repo first: it is what the content push needs, and doing its repo
    // creation before the paced template creates keeps it out of their backoff.
    if (wantsContent) {
      plan.push({ name: 'content', child: importContentRepoTask, keys: [...CONTENT_PHASE_KEYS] });
    }
    if (selections.duplicateTemplates) {
      plan.push({ name: 'templates', child: importTemplatesTask, keys: ['templates'] });
    }
    // Before the content, whose pushed pages name the copied terms. Only for
    // a job that carries the phase: one made before the lexicon was copied
    // has none (absent = skipped).
    const lexiconPhase = job.progress.phases.lexicon;
    if (lexiconPhase && lexiconPhase.status !== 'skipped') {
      plan.push({ name: 'lexicon', child: importLexiconTask, keys: ['lexicon'] });
    }
    if (wantsContent) {
      plan.push({ name: 'content', child: importContentTask, keys: [...CONTENT_PHASE_KEYS] });
    }
    // The rest of the media library, once the content has copied what it
    // references. Only for a job that carries the phase: one made before the
    // library was copied, or from a source with none, has none (absent or
    // skipped).
    const mediaPhase = job.progress.phases.media;
    if (mediaPhase && mediaPhase.status !== 'skipped') {
      plan.push({ name: 'media', child: importMediaTask, keys: ['media'] });
    }
    if (selections.modules) {
      plan.push({ name: 'modules', child: importModulesTask, keys: ['modules'] });
    }
    // Last, and only for a job that carries the phase: one made before links
    // were copied has none (absent = skipped), and is finished without it.
    const links = job.progress.phases.links;
    if (links && links.status !== 'skipped') {
      plan.push({ name: 'links', child: importLinksTask, keys: ['links'] });
    }

    for (const step of plan) {
      // Re-read every time: the previous child wrote id maps and counts this
      // one needs, and an in-memory copy from before it ran would clobber them.
      job = await loadJob(prisma, importJobId);

      // Resume: a phase already finished stays finished. The content-repo step
      // has no chip of its own, so it re-runs (idempotent) whenever the content
      // phases have not both completed.
      const allDone = step.keys.every(key => job.progress.phases[key]?.status === 'done');
      if (allDone) {
        logger.info('import: phase already complete, skipping', { phase: step.name });
        continue;
      }

      await prisma.importJob.update({ where: { id: job.id }, data: { phase: step.name } });

      const result = await step.child.triggerAndWait({ importJobId });
      if (!result.ok) {
        return failJob(prisma, importJobId, step, result.error);
      }
    }

    // ── Finalize ──────────────────────────────────────────────────────────
    job = await loadJob(prisma, importJobId);
    const finished = withSummaryParts(job.progress, buildSummaryParts(job.progress.counts ?? {}));
    // The Free-plan note, once, when this class got something that needs Pro
    // (the create request may already have added it for what it copied).
    const warnings = (await freePlanNoteDue(job))
      ? withImportNote(job.warnings, FREE_PLAN_COPY_NOTE, MAX_WARNINGS)
      : job.warnings;
    await prisma.importJob.update({
      where: { id: job.id },
      data: {
        status: 'COMPLETED',
        phase: null,
        error: null,
        progress: finished as unknown as object,
        ...(warnings === job.warnings ? {} : { warnings: warnings as unknown as object }),
      },
    });

    logger.info('import: completed', {
      importJobId,
      percent: overallPercent(finished),
      parts: finished.parts,
    });
    return { status: 'COMPLETED', parts: finished.parts };
  }
}

/**
 * Whether a finished import into a class on the Free plan copied something
 * that needs Pro to work, so the job carries `FREE_PLAN_COPY_NOTE`: quizzes,
 * forms, media files, or more pages or slide decks than the Free plan's
 * limits. The Ask Moji switch copied on is the create request's to note: it
 * copied it.
 *
 * The job's own records answer first (`counts.quizzes`, `counts.forms`,
 * `id_maps.media`), then the class itself: a retry adopts the quizzes and media
 * copies an earlier attempt made without counting or recording them again, and
 * a class on the Free plan holds a quiz, a form or a ready media file only
 * through an import (making a form needs Pro). Pages and decks are counted in
 * the class, as the limit counts them.
 *
 * A failed lookup answers false: the note only explains, and must never fail
 * an import that copied everything.
 */
export async function freePlanNoteDue(
  job: Pick<LoadedImportJob, 'classroom_id' | 'progress'>
): Promise<boolean> {
  try {
    const { isPro } = await ClassmojiService.subscription.getProStateForClassroomId(
      job.classroom_id
    );
    if (isPro) return false;
    if ((job.progress.counts?.quizzes ?? 0) > 0) return true;
    if ((job.progress.counts?.forms ?? 0) > 0) return true;
    if (Object.keys(job.progress.id_maps?.media ?? {}).length > 0) return true;
    const prisma = getPrisma();
    const inClass = { classroom_id: job.classroom_id };
    if ((await prisma.quiz.count({ where: inClass })) > 0) return true;
    if ((await prisma.form.count({ where: inClass })) > 0) return true;
    if ((await prisma.mediaObject.count({ where: { ...inClass, status: 'READY' } })) > 0) {
      return true;
    }
    for (const kind of ['pages', 'slides'] as const) {
      const { limit, used } = await ClassmojiService.planLimits.contentAllowance(
        job.classroom_id,
        kind
      );
      if (limit !== null && used > limit) return true;
    }
    return false;
  } catch (error: unknown) {
    logger.warn('import: plan lookup for the Free-plan note failed', { error: errText(error) });
    return false;
  }
}

/**
 * Record a failed phase and stop: the chips it owns go `failed`, the job goes
 * FAILED with the error, and every LATER phase is left `pending` — untouched,
 * so a retry resumes there rather than starting over. Everything already
 * imported stays imported; nothing is rolled back.
 */
async function failJob(
  prisma: PrismaClient,
  importJobId: string,
  step: PhasePlan,
  error: unknown
): Promise<{ status: string; phase: string; error: string }> {
  const message = errText(error);
  logger.error('import: phase failed', { phase: step.name, error: message });

  const job = await loadJob(prisma, importJobId);
  const progress = applyPhaseUpdates(
    job.progress,
    step.keys
      .filter(key => job.progress.phases[key]?.status !== 'skipped')
      .map(key => ({ phase: key, status: 'failed' as const, note: null }))
  );

  await prisma.importJob.update({
    where: { id: importJobId },
    data: {
      status: 'FAILED',
      phase: step.name,
      error: message,
      progress: progress as unknown as object,
    },
  });

  return { status: 'FAILED', phase: step.name, error: message };
}

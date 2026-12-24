/**
 * Class-to-class import into a new classroom, shared by both create paths
 * (Github and GitLab): copy settings, repositories (+ assignments, quizzes),
 * the quizzes in no module and forms (their definitions and assignments, never
 * their responses), and hand the lexicon, content, template copies, modules
 * and the links between coursework and content to the `classroom-import`
 * background task
 * (the links both of whose ends this request copied are copied here too, so
 * they arrive even when no background run copies links).
 *
 * Two halves around the classroom's creation: `prepare` runs every check that
 * can refuse the create BEFORE the classroom exists, and `run` does the work
 * once it does.
 */
import { tasks } from '@trigger.dev/sdk';
import getPrisma from '@classmoji/database';
import {
  importCopiesQuizzes,
  projectTemplateNotes,
  quizzesLeftBehind,
  quizzesToImport,
  titleToIdentifier,
  type ImportTargetOrganization,
} from '@classmoji/utils';
import { describeTokenMintError, getGitProvider } from '../git/index.ts';
// Background work needs Trigger.dev; without it the async phases can't run.
import { isTriggerConfigured } from '../helper/triggerConfig.ts';
import {
  applyPhaseUpdates,
  COUNTED_PHASE_KEYS,
  IMPORT_PHASE_LABELS,
  IMPORT_PHASE_ORDER,
  overallPercent,
  buildInitialProgress,
  buildSummaryParts,
  FORM_SCOPE_WIDENED_NOTE,
  FREE_PLAN_COPY_NOTE,
  LEXICON_LEFT_NOTE,
  FILE_UPLOADS_LEFT_NOTE,
  SOURCE_SETTINGS_MISSING_NOTE,
  importFinishedAuditData,
  isImportNote,
  MODULE_ORDER_WARNING,
  quizzesLeftBehindNote,
  withCounts,
  withIdMaps,
  type ImportPhaseCounts,
  type ImportPhaseKey,
  type ImportPhaseSelections,
  type ImportPhaseStatus,
  type ImportProgress,
  type ImportSummaryCounts,
} from './importProgress.ts';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
// The read half of the media store only: no AWS SDK in this module.
import { libraryRowsWhere } from '../media/mediaLookup.ts';
import {
  CLASSROOM_IMPORT_TASK_ID,
  type ClassroomImportPayload,
} from './classroomImport.contract.ts';
import { resolveSourceAccess, sourceMembershipWhere } from './classroomImportSource.ts';
import {
  CONFIG_SWITCHES,
  CONTENT_SWITCHES,
  parseImportRequest,
  type ImportRepositoryRequest,
} from './classroomImportRequest.ts';
import * as classroomConfigImportService from './classroomConfigImport.service.ts';
import { loadImportSource } from './classroomCreateOptions.service.ts';
import { importPlanLines, lexiconLeftNoteDue } from './importPlanLines.ts';
import { groupTemplateRefs } from '@classmoji/utils/import-templates';
import * as emojiMappingService from './emojiMapping.service.ts';
import * as entitlementService from './entitlement.service.ts';
import * as formImportService from './formImport.service.ts';
import * as importLinksService from './importLinks.service.ts';
import * as repositoryImportService from './repositoryImport.service.ts';
import { PLAN_CONTENT_LIMITS } from './planLimits.ts';
import { userIsPro } from './planOwner.service.ts';
import { getProStateForClassroomId } from './subscription.service.ts';

/** The refusal for a source the creator may not use, or a request of the wrong shape. */
const SOURCE_REFUSAL = 'You must own or teach the source classroom to import from it';

/** The warning when part of an import needs the background service and it is not configured. */
export const BACKGROUND_UNAVAILABLE_WARNING =
  'background import service unavailable — import not started';

/**
 * The new classroom as the plan reads it: its provider and organization row
 * (`ImportTargetOrganization`, null when not recorded yet), and the login the
 * template copies go to (the Github organization, or the Gitlab group's path).
 */
export type ImportPlanTarget = ImportTargetOrganization & { login: string };

/** The warning for requested repositories that are not the source's (the plan says it too). */
export const REPOSITORIES_OUTSIDE_SOURCE_WARNING =
  'repositories outside the source classroom were skipped';

/** The warning for links this request could not copy and no run will. */
const LINK_COPY_FAILED = 'link copy failed';

/**
 * Whether an import copies quizzes into `classroomId`: the quiz runtime is
 * configured here and the classroom does not switch quizzes off. Its plan is
 * NOT part of it (decided for #1127): a class on the Free plan gets its quizzes
 * copied, and every surface still shows them only where
 * `entitlement.quizzesVisible` says so, which this never changes. Not a gate:
 * nothing but the import reads it.
 *
 * A failed lookup throws; the caller copies no quizzes then.
 */
export async function quizzesCopyable(classroomId: string): Promise<boolean> {
  if (!entitlementService.isQuizRuntimeConfigured()) return false;
  const settings = await getPrisma().classroomSettings.findUnique({
    where: { classroom_id: classroomId },
    select: { quizzes_enabled: true },
  });
  return settings?.quizzes_enabled !== false;
}

/**
 * Cap on the import pre-flight's token mint.
 *
 * The check runs inside the create request, so it must never be the thing that
 * makes "create classroom" hang. `GitHubProvider.getAccessToken` accepts no
 * AbortSignal, so a race is the only timeout available — and a mint that has
 * not answered in this long is treated as a refusal, because an import that
 * cannot get a source token now will not finish the copy either.
 */
const PREFLIGHT_TOKEN_TIMEOUT_MS = 5000;

/**
 * Can this environment mint an installation token for `org`?
 *
 * Staging runs against production-cloned GitOrganization rows whose
 * installation ids belong to the PRODUCTION GitHub App, so the mint 404s there
 * for orgs that look perfectly valid in the database. Answering this before the
 * import starts is what turns a mid-run failure into a skipped-content warning.
 */
async function canMintOrgToken(org: Parameters<typeof getGitProvider>[0]): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Inside the try: getGitProvider throws SYNCHRONOUSLY when the row carries
    // no installation id (or names a provider with no token support at all).
    const mint = getGitProvider(org).getAccessToken();
    // If the timeout wins the race, this rejection still arrives later — with
    // no handler it would surface as an unhandled rejection.
    mint.catch(() => {});
    await Promise.race([
      mint,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${PREFLIGHT_TOKEN_TIMEOUT_MS}ms`)),
          PREFLIGHT_TOKEN_TIMEOUT_MS
        );
      }),
    ]);
    return true;
  } catch (error: unknown) {
    console.warn(`Import pre-flight: ${describeTokenMintError(org.login, error)}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** What the request asked to import, after the checks. */
export interface ImportRequestState {
  /**
   * The user `prepare` checked the import for. `run` refuses a state handed to
   * it for anyone else: the source-access check above was this user's.
   */
  preparedFor: string;
  sourceClassroomId: string | undefined;
  configSelections: Record<string, boolean>;
  contentSelections: Record<string, boolean>;
  anyConfigSelected: boolean;
  requestedRepos: ImportRepositoryRequest[];
  importRequested: boolean;
  importWarnings: string[];
  unreachableSourceOrg: string | null;
  githubUnavailableNote: string | null;
}

/**
 * Every import check that can refuse the create; runs BEFORE the classroom is
 * created. `importConfig` is the request's, read by its types first
 * (`parseImportRequest`): nothing below sees the request itself.
 */
export async function prepare(
  userId: string,
  importConfig: unknown
): Promise<{ error: string } | { state: ImportRequestState }> {
  const user = { id: userId };
  // ALL validation that can refuse creation must run BEFORE the transaction —
  // returning an error after it leaves an orphaned classroom that also blocks
  // a same-slug retry. Source-ownership for imports is part of that gate.
  const parsed = parseImportRequest(importConfig);
  if (!parsed.ok) return { error: SOURCE_REFUSAL };
  const request = parsed.request;
  const sourceClassroomId: string | undefined = request.sourceClassroomId ?? undefined;
  // Reassigned below when a non-owner requests the source's API keys — the
  // sanitized object is what reaches both the inline apply and the job row.
  let configSelections: Record<string, boolean> = request.config;
  // A COPY of the request's content toggles: the GitHub pre-flight below drops
  // the ones this environment cannot honor, and everything downstream (the
  // `wants*` flags, the phase totals, whether a job is created at all, and the
  // selections persisted on the job for a later retry) reads them from here.
  const contentSelections: Record<string, boolean> = { ...request.content };
  // Two DIFFERENT questions, deliberately not one variable:
  //   `anyConfigRequested` — what the request asked for, used only to decide
  //     whether an import was attempted at all. Must stay pre-strip, so that a
  //     request asking ONLY for API keys still runs the membership gate below
  //     instead of quietly becoming a no-op that skips it.
  //   `anyConfigSelected` — what will actually be applied, recomputed after the
  //     strip and read by every downstream branch.
  const anyConfigRequested = Object.values(configSelections).some(Boolean);
  let anyConfigSelected = anyConfigRequested;
  const anyContentSelected = Object.values(contentSelections).some(Boolean);
  const requestedRepos = request.repositories;
  const importRequested =
    !!sourceClassroomId && (requestedRepos.length > 0 || anyConfigRequested || anyContentSelected);

  /** Per-item notes; surfaced on the response and seeded onto the job row. */
  const importWarnings: string[] = [];
  /** Source org this environment can't read, when the pre-flight below says so. */
  let unreachableSourceOrg: string | null = null;
  /** The one sentence that explains the skipped content to the user. */
  let githubUnavailableNote: string | null = null;

  if (importRequested && sourceClassroomId) {
    // The picker only OFFERS classrooms the user owns or teaches, but every id
    // here arrives from the request body — re-verify server-side before copying
    // anything, so content cannot be lifted out of a classroom the requester has
    // no standing in.
    //
    // findMany, not findFirst: roles are additive (unique per classroom+user+role)
    // and someone may hold OWNER *and* TEACHER here. An unordered findFirst could
    // hand back the TEACHER row and strip API keys from a genuine owner.
    //
    // `sourceMembershipWhere`: the rule the picker and the background run
    // read too (accepted OWNER or TEACHER).
    const sourceMemberships = await getPrisma().classroomMembership.findMany({
      where: { classroom_id: sourceClassroomId, ...sourceMembershipWhere(user.id) },
      select: { role: true, classroom_id: true },
    });
    // The source is one classroom.
    if (sourceMemberships.some(m => m.classroom_id !== sourceClassroomId)) {
      return { error: SOURCE_REFUSAL };
    }

    const access = resolveSourceAccess(
      sourceMemberships.map(m => m.role),
      configSelections
    );
    if (!access.allowed) {
      return { error: SOURCE_REFUSAL };
    }

    // The sanitized selections replace the request's: this is what reaches both
    // the inline config apply AND the job row, so a future retry path cannot
    // resurrect a stripped key.
    configSelections = access.configSelections;
    importWarnings.push(...access.warnings);
    // Recomputed: a teacher who selected ONLY apiKeys has an empty config now,
    // and `importRequested` was decided before the strip.
    anyConfigSelected = Object.values(configSelections).some(Boolean);

    // ── GitHub pre-flight ────────────────────────────────────────────────────
    // Template duplication and the page/deck copy all READ the source org, so
    // each needs an installation token for it. When that token cannot be minted
    // the import used to die mid-run with a bare "Failed to retrieve GitHub
    // installation token (404)" in the banner — a half-built classroom and an
    // error naming neither the org nor the cause. Finding out here turns it into
    // a warning on an otherwise successful create.
    //
    // Deliberately NOT run for creates without an import, or for imports whose
    // selections are all pure DB (settings, repos, quizzes, modules): those
    // never touch the source org, and this would be a GitHub round-trip charged
    // to every one of them.
    const githubBoundSelected = !!(
      contentSelections.duplicateTemplates ||
      contentSelections.pages ||
      contentSelections.slides
    );
    if (githubBoundSelected) {
      const sourceClassroom = await getPrisma().classroom.findUnique({
        where: { id: sourceClassroomId },
        include: { git_organization: true },
      });
      const sourceOrg = sourceClassroom?.git_organization;
      // A source with no org configured needs no pre-flight: the content phase
      // already handles that case gracefully (zeros plus a warning).
      if (sourceOrg?.login && !(await canMintOrgToken(sourceOrg))) {
        unreachableSourceOrg = sourceOrg.login;
        // Named while the flags are still set — the message lists only what the
        // user actually asked for.
        const dropped = [
          contentSelections.pages ? 'pages' : null,
          contentSelections.slides ? 'slide decks' : null,
          contentSelections.duplicateTemplates ? 'template copies' : null,
        ].filter(Boolean);

        // Drop ONLY the source-org-bound selections. The classroom is still
        // created and the pure-DB phases (settings, scales, calendar,
        // repositories, quizzes, and the modules that reference them) still run.
        contentSelections.pages = false;
        contentSelections.slides = false;
        contentSelections.duplicateTemplates = false;

        const orgWord = sourceOrg.provider === 'GITLAB' ? 'Gitlab group' : 'Github org';
        githubUnavailableNote =
          `${orgWord} '${sourceOrg.login}' isn't accessible from this environment — ` +
          `${dropped.join(', ')} ${dropped.length === 1 ? 'was' : 'were'} skipped.`;
        importWarnings.push(githubUnavailableNote);
      }
    }
  }

  return {
    state: {
      preparedFor: user.id,
      sourceClassroomId,
      configSelections,
      contentSelections,
      anyConfigSelected,
      requestedRepos,
      importRequested,
      importWarnings,
      unreachableSourceOrg,
      githubUnavailableNote,
    },
  };
}

/**
 * The phases an import hands to the background task, from what it copies:
 * template copies only when repositories were actually cloned (there is
 * nothing to duplicate or relink otherwise), the lexicon only from a source
 * with terms (`sourceHasTerms`), pages, decks and modules whenever they were
 * asked for. The media library's phase has no switch of its own: it comes
 * with the pages or decks (`run` sizes it from the source's library), so it
 * never starts a run alone. The plan and the commit both read it, so the dry
 * run predicts the job.
 */
export const backgroundPhases = (
  contentSelections: Record<string, boolean>,
  repositoriesCopied: number,
  sourceHasTerms: boolean
) => ({
  templates: !!contentSelections.duplicateTemplates && repositoriesCopied > 0,
  lexicon: !!contentSelections.lexicon && sourceHasTerms,
  pages: !!contentSelections.pages,
  slides: !!contentSelections.slides,
  modules: !!contentSelections.modules,
});

/**
 * How many target modules the request's own copies make: the distinct source
 * modules holding an assignment they copy (the repository copy places a
 * picked repository's assignments, and with its quizzes their placed ones;
 * the form copy places each form's assignment; each in the target module of
 * that title, `ensureTargetModule`). One read, in the source only.
 */
async function modulesMadeInRequest(
  sourceClassroomId: string,
  {
    repositoryIds,
    quizRepositoryIds,
    forms,
  }: { repositoryIds: string[]; quizRepositoryIds: string[]; forms: boolean }
): Promise<number> {
  const placed = [
    ...(repositoryIds.length > 0 ? [{ repository_id: { in: repositoryIds } }] : []),
    ...(quizRepositoryIds.length > 0
      ? [{ quiz: { repository_id: { in: quizRepositoryIds } } }]
      : []),
    ...(forms ? [{ form: { classroom_id: sourceClassroomId } }] : []),
  ];
  if (placed.length === 0) return 0;
  const rows = await getPrisma().assignment.findMany({
    where: { module: { classroom_id: sourceClassroomId }, OR: placed },
    distinct: ['module_id'],
    select: { module_id: true },
  });
  return rows.length;
}

/** The switches of `names` that `switches` holds, each as a boolean (`=== true`). */
const knownSwitches = (switches: Record<string, boolean>, names: readonly string[]) =>
  Object.fromEntries(
    names.filter(name => Object.hasOwn(switches, name)).map(name => [name, switches[name] === true])
  );

/** What an import would copy, as a dry run of the create reports it. */
export interface ImportPlan {
  source: { id: string; slug: string; name: string; organization: string | null };
  /** The picked repositories in the source, and whether each one's quizzes come. */
  repositories: Array<{ id: string; title: string; quizzes: boolean }>;
  /** Repositories asked for that are not in the source: the import skips them. */
  repositoriesOutsideSource: number;
  /**
   * The settings switches (`CONFIG_SWITCHES` names only, as booleans) that
   * would be applied: the API keys only for an owner.
   */
  settings: Record<string, boolean>;
  /**
   * The content switches (`CONTENT_SWITCHES` names only, as booleans), after
   * the check that the source can be read.
   */
  content: Record<string, boolean>;
  /**
   * How many of each the import would copy, read from the source now. A kind
   * the background copies counts none where the background cannot run here
   * (`backgroundAvailable: false`, said in `warnings`).
   */
  counts: {
    /** The picked repositories of the source, each copied with its assignments. */
    repositories: number;
    /**
     * Those repositories' assignments (each submits through one of them).
     * Quiz and form assignments come with their quizzes and forms and are
     * not counted here.
     */
    repositoryAssignments: number;
    /**
     * The quizzes copied (`quizzesToImport`): in the request, and with the
     * modules the ones placed in them, in the background.
     */
    quizzes: number;
    /** Every form of the source, its definition and assignment (never responses). */
    forms: number;
    /** The source's pages, copied in the background. */
    pages: number;
    /** The source's slide decks, copied in the background. */
    slides: number;
    /**
     * The source's lexicon terms, copied in the background (a term of the
     * same name the new class holds by then is used instead of a copy).
     */
    lexiconTerms: number;
    /**
     * The files of the source's media library (`libraryRowsWhere`: READY, not
     * deleted), which the background's media phase copies after the pages or
     * decks: none when neither is copied.
     */
    mediaFiles: number;
    /**
     * The modules the import makes. With the Modules switch on (and the
     * background available) the source's modules, all copied in the
     * background. Otherwise the request still makes one for each distinct
     * source module that holds an assignment it copies (a picked
     * repository's assignments, the placed quizzes of a repository picked
     * with its quizzes, the copied forms' assignments): `ensureTargetModule`.
     */
    modules: number;
    /** The source's calendar events (the calendar settings group). */
    calendarEvents: number;
    /** The source's emoji and letter grade mappings (the grade scales group). */
    gradeMappings: number;
  };
  /**
   * The notes `prepare` made (the API keys left out, a source it cannot
   * read), those the commit adds that can be known now (the Free plan, a
   * source without settings, `REPOSITORIES_OUTSIDE_SOURCE_WARNING`, a project
   * template that may not work in the new classroom's organization:
   * `projectTemplateNotes`; the quizzes the selection leaves behind:
   * `quizzesLeftBehindNote`; the term marks of pages copied without the
   * lexicon: `LEXICON_LEFT_NOTE`), then, when the template copies read templates
   * through an installation, `TEMPLATE_COPY_PLAN_NOTE` (the plan's only line
   * the commit never carries, first so a cut to the first 50 keeps it), the
   * template copies' warnings the database can tell (`templateCopyForecast`),
   * and the background's unavailability when part of it needs it. In the
   * order the commit's warnings take. Not known here: the note on forms whose
   * peer review scope is widened (`FORM_SCOPE_WIDENED_NOTE`), which needs the
   * forms' scopes read.
   */
  warnings: string[];
  /** Whether part of the import would run in the background after the create. */
  runsInBackground: boolean;
  /** Whether the background service is configured here: without it that part never starts. */
  backgroundAvailable: boolean;
}

/**
 * What the import `prepare` checked would copy, without copying anything:
 * the source read for the user `prepare` checked (`loadImportSource`, by
 * their accepted OWNER or TEACHER membership), the repositories `run` would
 * keep, and the counts by the rules the copiers and the wizard share
 * (`importCopiesQuizzes`, `quizzesToImport`, `backgroundPhases`, and the
 * media library's `libraryRowsWhere`, read for every background phase
 * including Media files). Null when
 * nothing is imported; the refusal `prepare` gives when the source can no
 * longer be read.
 *
 * `target` is the new classroom's provider and organization row (null when
 * the organization is not recorded yet), for the project template notes, and
 * its login, for the template copies' warnings.
 */
/**
 * Whether the source has file upload assignments, which no import copies
 * (`FILE_UPLOADS_LEFT_NOTE`). A failed read says nothing.
 */
const sourceHasFileUploads = async (sourceClassroomId: string): Promise<boolean> => {
  try {
    const count = await getPrisma().assignment.count({
      where: { type: 'SUBMISSION', module: { classroom_id: sourceClassroomId } },
    });
    return count > 0;
  } catch (error: unknown) {
    console.error('File upload count for the import note failed:', error);
    return false;
  }
};

export async function planImport(
  state: ImportRequestState,
  userId: string,
  target: ImportPlanTarget
): Promise<{ error: string } | { plan: ImportPlan | null }> {
  // A programmer error, as in `run`: the state's checks were another user's.
  // The source is read for this user below, so a state naming a classroom
  // they may not import from is refused, never planned.
  if (state.preparedFor !== userId) {
    throw new Error('classroomImport.planImport: the state was prepared for another user');
  }
  if (!state.importRequested || !state.sourceClassroomId) return { plan: null };
  const source = await loadImportSource(userId, state.sourceClassroomId);
  if (!source) return { error: SOURCE_REFUSAL };

  const { configSelections: settings, contentSelections: content } = state;
  const sourceRepositories = new Map(source.repositories.map(r => [r.id, r]));
  // The repositories `run` keeps: those of the source, in the order asked.
  const picked = state.requestedRepos.flatMap(requested => {
    const repository = sourceRepositories.get(requested.id);
    return repository ? [{ repository, includeQuizzes: requested.includeQuizzes === true }] : [];
  });
  const quizzesOffered = entitlementService.isQuizRuntimeConfigured();
  const copiesQuizzes = importCopiesQuizzes({
    quizzesOffered,
    featuresSelected: !!settings.features,
    sourceQuizzesEnabled: source.quizzes_enabled,
  });
  const counted = (selected: boolean | undefined, n: number) => (selected ? n : 0);
  // Pages, decks and modules (and the quizzes placed in modules) are copied
  // only by the background run: none where it cannot run.
  const backgroundAvailable = isTriggerConfigured();
  const inBackground = (selected: boolean | undefined) => backgroundAvailable && !!selected;
  const runsInBackground = Object.values(
    backgroundPhases(content, picked.length, source._count.lexicon_terms > 0)
  ).some(Boolean);
  // The media phase comes with the pages or decks (`run` sizes it so).
  const mediaFiles =
    inBackground(content.pages) || inBackground(content.slides)
      ? await getPrisma().mediaObject.count({ where: libraryRowsWhere(source.id) })
      : 0;
  const modules = inBackground(content.modules)
    ? source._count.modules
    : await modulesMadeInRequest(source.id, {
        repositoryIds: picked.map(p => p.repository.id),
        quizRepositoryIds: picked
          .filter(p => p.includeQuizzes && copiesQuizzes)
          .map(p => p.repository.id),
        forms: !!content.forms,
      });

  // What the quiz count reads; the quizzes it leaves behind are read from the same.
  const quizSelection = {
    source,
    selectedModules: new Map(
      picked.map(p => [p.repository.id, { includeQuizzes: p.includeQuizzes }])
    ),
    quizzesOffered,
    modulesSelected: inBackground(content.modules),
    featuresSelected: !!settings.features,
  };
  const counts: ImportPlan['counts'] = {
    repositories: picked.length,
    repositoryAssignments: picked.reduce((sum, p) => sum + p.repository._count.assignments, 0),
    quizzes: quizzesToImport(quizSelection),
    forms: counted(content.forms, source._count.forms),
    pages: counted(inBackground(content.pages), source._count.pages),
    slides: counted(inBackground(content.slides), source._count.slides),
    lexiconTerms: counted(inBackground(content.lexicon), source._count.lexicon_terms),
    mediaFiles,
    modules,
    calendarEvents: counted(settings.calendar, source._count.calendar_events),
    gradeMappings: counted(
      settings.gradeScales,
      source._count.emoji_mappings + source._count.letter_grade_mappings
    ),
  };

  // The Free-plan note the commit's warnings carry, in the cases it adds it:
  // the request (`run`) for the quizzes and forms it copies and the Ask Moji
  // switch copied on, the background run (`freePlanNoteDue` in the import
  // task) for quizzes, forms, media files, and more pages or slide decks than
  // the Free plan's limits. The new class is Pro exactly when its creator is
  // (its only owner).
  // The source's settings row, read when a settings group is asked for: a
  // source without one has no settings to copy (`importClassroomConfig`).
  const settingsAsked = classroomConfigImportService.selectedSettingsFields(settings).length > 0;
  const sourceSettings = settingsAsked
    ? await getPrisma().classroomSettings.findUnique({
        where: { classroom_id: source.id },
        select: { syllabus_bot_enabled: true },
      })
    : null;
  const sourceSettingsMissing = settingsAsked && !sourceSettings;
  // The picked team repositories with a project template, under the titles
  // their copies take (`cloneRepository`), as `run` names them.
  const templateNotes = projectTemplateNotes({
    sourceOrganizationId: source.git_organization?.id ?? null,
    target,
    repositories: picked.map(({ repository }) => ({
      title: titleToIdentifier(repository.title),
      type: repository.type,
      hasProjectTemplate: repository.has_project_template,
    })),
  });
  // The lines the create wizard's Review step shows too (`importPlanLines`):
  // the quizzes this selection leaves behind and what would bring them, by
  // the Modules switch as chosen (where the background cannot run, its own
  // warning says so), as `run` says it; and where the template copies run,
  // their lines (the plan's own one first, then the templates no
  // installation reads, by the phase's own rule).
  const planLines = importPlanLines({
    source,
    selectedModules: quizSelection.selectedModules,
    quizzesOffered,
    backgroundAvailable,
    featuresSelected: !!settings.features,
    modulesSelected: !!content.modules,
    duplicateTemplates: !!content.duplicateTemplates,
    pagesSelected: !!content.pages,
    lexiconSelected: !!content.lexicon,
    sourceOrg: source.git_organization ?? null,
    targetOrg: { provider: target.provider, login: target.login },
  });
  const askMojiCopiedOn = !!settings.features && sourceSettings?.syllabus_bot_enabled === true;
  const freeLimits = PLAN_CONTENT_LIMITS.FREE;
  const needsPro =
    counts.quizzes > 0 ||
    counts.forms > 0 ||
    counts.mediaFiles > 0 ||
    askMojiCopiedOn ||
    (freeLimits.pages !== null && counts.pages > freeLimits.pages) ||
    (freeLimits.slides !== null && counts.slides > freeLimits.slides);
  // A failed plan lookup adds no note, as in `run`.
  const freePlanNote =
    needsPro &&
    !(await userIsPro(getPrisma(), userId).catch((error: unknown) => {
      console.error('Plan lookup for the import note failed:', error);
      return true;
    }));

  return {
    plan: {
      source: {
        id: source.id,
        slug: source.slug,
        name: source.name,
        organization: source.git_organization?.login ?? null,
      },
      repositories: picked.map(({ repository, includeQuizzes }) => ({
        id: repository.id,
        title: repository.title,
        quizzes: includeQuizzes && copiesQuizzes,
      })),
      repositoriesOutsideSource: state.requestedRepos.length - picked.length,
      settings: knownSwitches(settings, CONFIG_SWITCHES),
      content: knownSwitches(content, CONTENT_SWITCHES),
      counts,
      warnings: [
        ...(freePlanNote ? [FREE_PLAN_COPY_NOTE] : []),
        ...state.importWarnings,
        ...(sourceSettingsMissing ? [SOURCE_SETTINGS_MISSING_NOTE] : []),
        ...(state.requestedRepos.length > picked.length
          ? [REPOSITORIES_OUTSIDE_SOURCE_WARNING]
          : []),
        ...templateNotes,
        ...(planLines.quizzesLeft ? [planLines.quizzesLeft] : []),
        ...(planLines.lexiconLeft ? [planLines.lexiconLeft] : []),
        ...((await sourceHasFileUploads(state.sourceClassroomId)) ? [FILE_UPLOADS_LEFT_NOTE] : []),
        // The general line first, so a cut to the first 50 keeps it.
        ...(planLines.templateNote ? [planLines.templateNote] : []),
        ...planLines.templateLines,
        ...(runsInBackground && !backgroundAvailable ? [BACKGROUND_UNAVAILABLE_WARNING] : []),
      ],
      runsInBackground,
      backgroundAvailable,
    },
  };
}

/**
 * The quizzes-left note of a committed import, from what the person asked for
 * (`repositories` before a refused quiz copy cleared their quiz flags, and the
 * Modules switch) and what was copied. Its causes are `quizzesLeftBehind`'s,
 * counted as if quizzes were on; when quizzes were asked for and none were
 * copied, those the selection would have copied get the real reason:
 *   - `lookupFailed`: the copy could not tell whether the new class takes
 *     quizzes, so it copied none ("could not be copied");
 *   - `switchCopiedOff`: the features settings copied the source's switch,
 *     which is off (the plan's own clause, so plan and commit agree);
 *   - otherwise the new class has quizzes switched off.
 * Where nothing failed this is the plan's note. Pure: the commit passes what
 * it read.
 */
export function quizzesLeftForCommit({
  source,
  repositories,
  modulesSelected,
  quizzesCopied,
  lookupFailed,
  switchCopiedOff,
}: {
  source: Parameters<typeof quizzesLeftBehind>[0]['source'];
  repositories: ReadonlyArray<{ id: string; includeQuizzes?: unknown }>;
  modulesSelected: boolean;
  quizzesCopied: boolean;
  lookupFailed: boolean;
  switchCopiedOff: boolean;
}): string | null {
  const selection = {
    source,
    selectedModules: new Map(
      repositories.map(r => [r.id, { includeQuizzes: r.includeQuizzes === true }])
    ),
    quizzesOffered: true,
    modulesSelected,
    // As if quizzes were on: the reason they were not is named below.
    featuresSelected: false,
  };
  const left = quizzesLeftBehind(selection);
  if (!left) return null;
  const askedFor = modulesSelected || repositories.some(r => r.includeQuizzes === true);
  // Nothing asked for quizzes: none were to be copied, yet the copied switch
  // still keeps off what the other causes' advice would bring, as the plan
  // says (`quizzesLeftBehind`'s `sourceSwitchOff`).
  if (!askedFor) return quizzesLeftBehindNote({ ...left, sourceSwitchOff: switchCopiedOff });
  if (quizzesCopied) return quizzesLeftBehindNote(left);
  const kept = quizzesToImport(selection);
  if (lookupFailed) return quizzesLeftBehindNote({ ...left, notCopied: kept });
  if (switchCopiedOff) {
    return quizzesLeftBehindNote({ ...left, switchedOff: kept, sourceSwitchOff: true });
  }
  return quizzesLeftBehindNote({ ...left, classSwitchedOff: kept });
}

export interface ImportRunResult {
  successMessage: string;
  importJobId: string | null;
  importWarnings: string[];
  unreachableSourceOrg: string | null;
  /**
   * The rows this call wrote: the job's finished row when it ended the job
   * FAILED itself, else none (the background run writes its own).
   */
  audit: ServiceAudit;
}

/**
 * The import itself, once the classroom exists. `beforeBackground` runs after
 * the synchronous copy and the default grading scale, before the background
 * job is handed off (the Github path makes its classroom teams there).
 *
 * `actor` is the creator, OWNER of the new classroom, with the tool that
 * names the surface (`web:classroom.import` on the web). The background run
 * records how the job ended (IMPORT_JOB / UPDATE, `event: 'import_finished'`)
 * for that actor, which its payload carries; a job this call itself ends
 * FAILED (no worker, or the hand-off failed) gets the same row here, since no
 * run will.
 *
 * `target` is the new classroom's provider and organization row, for the
 * project template notes (`projectTemplateNotes`), as the plan reads them.
 */
export async function run({
  state,
  classroom,
  gitOrgLogin,
  target,
  actor,
  beforeBackground,
}: {
  state: ImportRequestState;
  classroom: { id: string; slug: string };
  gitOrgLogin: string;
  target: ImportTargetOrganization;
  actor: AuditActor;
  beforeBackground?: () => Promise<void>;
}): Promise<ImportRunResult> {
  // A programmer error, never a user's: the state's checks were run for
  // another user than the one this import records and copies for.
  if (state.preparedFor !== actor.userId) {
    throw new Error('classroomImport.run: the state was prepared for another user');
  }
  const user = { id: actor.userId };
  const gitOrg = { login: gitOrgLogin };
  const {
    sourceClassroomId,
    configSelections,
    contentSelections,
    anyConfigSelected,
    importRequested,
    requestedRepos,
    importWarnings,
    unreachableSourceOrg,
    githubUnavailableNote,
  } = state;

  // Import from a source classroom if configured.
  //
  // SPLIT BY COST, not by phase order. Everything that is pure DB and finishes
  // in seconds runs here, inside the request: the settings/scales/calendar copy
  // the repository(+assignment/quiz) clone and the form copy. Everything that
  // talks to GitHub
  // — template duplication, the content-repo copy, and the modules phase that
  // depends on the ids those mint — is handed to the `classroom-import`
  // Trigger.dev task, and this action returns as soon as the job row exists.
  // Before that split a real course pinned this request for 40+ minutes.
  let importResult = null;
  let configSummary: classroomConfigImportService.ConfigImportSummary | null = null;
  /** Source repositories that survived the ownership filter (drives templates). */
  let repoConfigs: ImportRepositoryRequest[] = [];
  /** Whether quizzes may be copied into the new classroom at all (see below). */
  let copyQuizzes = false;
  /** Whether the forms were asked for, and what their copy made. */
  const formsSelected = !!contentSelections.forms;
  let formResult: formImportService.FormImportResult | null = null;
  /** The quizzes in no module this request copied, beside the repositories' quizzes. */
  let noModuleQuizzes: { quizzes: number; idMap: Record<string, string> } = {
    quizzes: 0,
    idMap: {},
  };
  /** The quizzes the modules phase brings beyond those this request copies. */
  let quizzesWithModules = 0;
  /** Whether the background run was handed the job (so its modules phase runs). */
  let handedOff = false;
  /**
   * The background run copies pages, decks or modules: its last phase copies
   * every link between coursework and content, and every calendar link, once
   * those exist. This request copies the links whose ends it made either way.
   */
  const linksInBackground = !!(
    contentSelections.pages ||
    contentSelections.slides ||
    contentSelections.modules
  );
  let linkSummary: importLinksService.ImportLinksSummary | null = null;
  /** Whether this request's own link copy failed (the links phase may redo it). */
  let linkCopyFailed = false;
  /** Whether this request's own ordering failed (the links phase may redo it). */
  let moduleOrderFailed = false;
  /**
   * The source's lexicon terms, read when the Lexicon switch is on: the
   * lexicon phase runs only for a source with some (`backgroundPhases`).
   * Null when the read failed: the phase runs then, and copies what there is.
   */
  let sourceTerms: number | null = 0;
  /** The source's pages, when the lexicon note read them (reused to size the bar). */
  let sourcePageCount: number | null = null;

  if (importRequested && sourceClassroomId) {
    if (await sourceHasFileUploads(sourceClassroomId)) importWarnings.push(FILE_UPLOADS_LEFT_NOTE);
    if (anyConfigSelected) {
      try {
        configSummary = await classroomConfigImportService.importClassroomConfig(
          sourceClassroomId,
          classroom.id,
          user.id,
          configSelections
        );
        if (configSummary.source_settings_missing) {
          importWarnings.push(SOURCE_SETTINGS_MISSING_NOTE);
        }
      } catch (error: unknown) {
        console.error('Error importing classroom settings:', error);
        importWarnings.push('settings copy failed');
      }
    }

    if (requestedRepos.length > 0) {
      // Repositories must belong to the (ownership-verified) source classroom.
      const sourceRepoIds = new Set(
        (
          await getPrisma().repository.findMany({
            where: { classroom_id: sourceClassroomId },
            select: { id: true },
          })
        ).map(r => r.id)
      );
      repoConfigs = requestedRepos.filter(r => sourceRepoIds.has(r.id));
      if (repoConfigs.length !== requestedRepos.length) {
        importWarnings.push(REPOSITORIES_OUTSIDE_SOURCE_WARNING);
      }
    }

    // What the person asked for, before a refused quiz copy clears the flags
    // below: the quizzes-left note is built from it.
    const askedRepos = repoConfigs;
    let quizLookupFailed = false;

    // Quizzes are copied where the quiz runtime is configured and the new
    // classroom does not switch them off (`quizzesCopyable`), on any plan: a
    // class on the Free plan gets them too, hidden by the usual gates until it
    // is on Pro (the Free-plan note below says so). Decided on the classroom
    // just created, after the settings copy above, so a copied
    // `quizzes_enabled: false` counts. A failed lookup copies none and the
    // classroom is still created. Asked only when something would copy a quiz:
    // a repository OF THE SOURCE picked with its quizzes (one outside it is
    // skipped above and asks for nothing), or the modules, which bring the
    // quizzes placed in them along (with or without a repository). The same
    // rule the create's dry run counts by (`planImport`).
    if (repoConfigs.some(r => r.includeQuizzes === true) || contentSelections.modules) {
      copyQuizzes = await quizzesCopyable(classroom.id).catch((error: unknown) => {
        console.error('Quiz copy lookup failed; copying no quizzes:', error);
        quizLookupFailed = true;
        return false;
      });
    }

    if (repoConfigs.length > 0) {
      // No quizzes where none are copied (decided above). Cleared
      // on `repoConfigs` itself, which the job row also keeps, so nothing later
      // can bring the flag back.
      if (!copyQuizzes && repoConfigs.some(r => r.includeQuizzes === true)) {
        repoConfigs = repoConfigs.map(r => ({ ...r, includeQuizzes: false }));
      }
      try {
        importResult = await repositoryImportService.cloneModulesWithRelations(
          classroom.id,
          repoConfigs,
          { stripDeadlines: true }
        );
      } catch (error: unknown) {
        console.error('Error importing repositories:', error);
        importWarnings.push('repository copy failed');
      }
    }

    // A copied team repository keeps its Github Project template: said once
    // when the new classroom is in another organization (`projectTemplateNotes`,
    // the rule the plan reads). Before the job row is written below, so the
    // banner and the job tools show it. The source's organization is read only
    // when a copied team repository has a template.
    const copiedWithTemplate = (importResult?.repositories ?? []).filter(
      r => r.type === 'GROUP' && !!r.project_template_id
    );
    if (copiedWithTemplate.length > 0) {
      // A failed read counts as another organization: a note too many rather
      // than a board missing with no word.
      const source = await getPrisma()
        .classroom.findUnique({
          where: { id: sourceClassroomId },
          select: { git_org_id: true },
        })
        .catch((error: unknown) => {
          console.error('Source organization lookup for the project template notes failed:', error);
          return null;
        });
      importWarnings.push(
        ...projectTemplateNotes({
          sourceOrganizationId: source?.git_org_id ?? null,
          target,
          repositories: copiedWithTemplate.map(r => ({
            title: r.title,
            type: r.type,
            hasProjectTemplate: true,
          })),
        })
      );
    }

    // The source's quizzes this import leaves behind, said once with what
    // would bring them: from what the person asked for and what was copied
    // (`quizzesLeftForCommit`; the plan's note where nothing failed). A failed
    // read of the source says nothing: the note only explains.
    if (entitlementService.isQuizRuntimeConfigured()) {
      const source = await loadImportSource(user.id, sourceClassroomId).catch((error: unknown) => {
        console.error('Source read for the quizzes-left note failed:', error);
        return null;
      });
      const note = quizzesLeftForCommit({
        source,
        repositories: askedRepos,
        modulesSelected: !!contentSelections.modules,
        quizzesCopied: copyQuizzes,
        lookupFailed: quizLookupFailed,
        switchCopiedOff:
          !!configSelections.features &&
          source?.quizzes_enabled === false &&
          (configSummary?.settings_fields.includes('quizzes_enabled') ?? false),
      });
      if (note) importWarnings.push(note);
    }

    // The source's lexicon, read once for its two rules. With the switch on,
    // the phase runs only for a source with terms. With it off, pages copied
    // lose their term marks (the content phase drops them), said by the
    // plan's rule (`lexiconLeftNoteDue`); a failed read says nothing there:
    // the note only explains.
    if (contentSelections.lexicon) {
      sourceTerms = await getPrisma()
        .lexiconTerm.count({ where: { classroom_id: sourceClassroomId } })
        .catch((error: unknown) => {
          console.error('Term count for the lexicon phase failed:', error);
          return null;
        });
    } else if (contentSelections.pages && isTriggerConfigured()) {
      const counts = await Promise.all([
        getPrisma().lexiconTerm.count({ where: { classroom_id: sourceClassroomId } }),
        getPrisma().page.count({ where: { classroom_id: sourceClassroomId } }),
      ]).catch((error: unknown) => {
        console.error('Counts for the lexicon note failed:', error);
        return null;
      });
      if (counts) sourcePageCount = counts[1];
      if (
        counts &&
        lexiconLeftNoteDue({
          backgroundAvailable: isTriggerConfigured(),
          pagesSelected: !!contentSelections.pages,
          lexiconSelected: !!contentSelections.lexicon,
          sourceTerms: counts[0],
          sourcePages: counts[1],
        })
      ) {
        importWarnings.push(LEXICON_LEFT_NOTE);
      }
    }

    // The quizzes in no module (no assignment), wherever quizzes are copied,
    // by the modules phase's rule (`importBringsQuiz`): all but those of a
    // repository picked without its quizzes (the same list the modules phase
    // gets, from the job's repositories) and those the repository copy
    // already brought. Each lands in no module, as a draft, on its
    // repository's copy when there is one, else on none.
    if (copyQuizzes) {
      try {
        noModuleQuizzes = await repositoryImportService.copyQuizzesInNoModule({
          sourceClassroomId,
          targetClassroomId: classroom.id,
          declinedRepositoryIds: repoConfigs.filter(r => r.includeQuizzes !== true).map(r => r.id),
          repositoryCopies: importResult?.idMaps.repositories ?? {},
          alreadyCopied: importResult?.idMaps.quizzes ?? {},
          stripDeadlines: true,
        });
      } catch (error: unknown) {
        console.error('Error importing quizzes in no module:', error);
        importWarnings.push('quiz copy failed');
      }
    }

    // The quizzes the modules bring beyond those copied above, by the modules
    // phase's rule, so the answer accounts for every quiz the job ends with.
    // A failed count says nothing of them.
    if (copyQuizzes && contentSelections.modules) {
      quizzesWithModules = await classroomConfigImportService
        .quizzesModulesBring(sourceClassroomId, {
          alreadyCopied: { ...importResult?.idMaps.quizzes, ...noModuleQuizzes.idMap },
          declinedQuizRepositoryIds: repoConfigs
            .filter(r => r.includeQuizzes !== true)
            .map(r => r.id),
        })
        .catch((error: unknown) => {
          console.error('Count of the quizzes the modules bring failed:', error);
          return 0;
        });
    }

    // Forms after the repositories: a peer review scoped to a repository maps
    // onto its copy, and a form assignment lands in the module the repository
    // copy already made for its source module. On any plan, like quizzes: a
    // class on the Free plan keeps them behind the usual gates until it is on
    // Pro (the note below). Definitions only, never responses.
    if (formsSelected) {
      try {
        formResult = await formImportService.copyFormsForImport({
          sourceClassroomId,
          targetClassroomId: classroom.id,
          importedBy: user.id,
          idMaps: {
            repositories: importResult?.idMaps.repositories ?? {},
            modules: importResult?.idMaps.modules ?? {},
          },
        });
        // Said outright as a note (every form was copied), and logged with
        // the forms' ids so the server log says which.
        if (formResult.widenedScopeForms.length > 0) {
          console.warn('Import: peer review scopes widened to the class', {
            classroomId: classroom.id,
            sourceFormIds: formResult.widenedScopeForms,
          });
          importWarnings.push(FORM_SCOPE_WIDENED_NOTE);
        }
      } catch (error: unknown) {
        console.error('Error importing forms:', error);
        importWarnings.push('form copy failed');
      }
    }

    // The links both of whose ends this request copied: calendar events'
    // links to assignments, above all. Always, even when the background run
    // has a links phase (`linksInBackground`): a run stays on the worker
    // version current when it starts, and a worker older than that phase
    // never runs it. The copy is idempotent (each row's id comes from its
    // source row), so that phase adds the links whose page or deck end it
    // made, and its counts, the links in place by then, replace these.
    try {
      linkSummary = await importLinksService.copyImportLinks({
        sourceClassroomId,
        targetClassroomId: classroom.id,
        idMaps: {
          repositories: importResult?.idMaps.repositories ?? {},
          quizzes: { ...importResult?.idMaps.quizzes, ...noModuleQuizzes.idMap },
          forms: formResult?.idMaps.forms ?? {},
          calendar_events: configSummary?.calendar_event_ids ?? {},
        },
      });
    } catch (error: unknown) {
      console.error('Error importing links:', error);
      // Warned only when nothing will copy them again. With a links phase
      // planned the job redoes the copy, from the same maps: as it runs, or
      // on a Retry when this request ends it FAILED; only when no job could
      // be made at all is it warned (after the hand-off, below). Without a
      // links phase nothing redoes it: warned here, before any job is made,
      // so a job (templates only) stores it too.
      linkCopyFailed = true;
      if (!linksInBackground) importWarnings.push(LINK_COPY_FAILED);
    }

    // Each copied module's assignments in the source's order: the repository
    // and form copies placed theirs by kind (a REPO copy at the column's
    // default position, the others after the module's last). Always: this is
    // the order an import with no job keeps, and the backstop for a job whose
    // links phase never runs (no job could be made, a worker older than that
    // phase, a failure before it that is never retried). With a links phase
    // that phase orders the modules again once the quiz assignments exist,
    // and records it; this request records nothing. A failure warns here when
    // no links phase is planned, and after the hand-off when one was planned
    // but no job could be made (below); otherwise that phase orders them.
    try {
      await importLinksService.orderImportedModuleAssignments({
        sourceClassroomId,
        targetClassroomId: classroom.id,
        idMaps: {
          modules: { ...importResult?.idMaps.modules, ...formResult?.idMaps.modules },
          repositories: importResult?.idMaps.repositories ?? {},
          quizzes: { ...importResult?.idMaps.quizzes, ...noModuleQuizzes.idMap },
          forms: formResult?.idMaps.forms ?? {},
        },
      });
    } catch (error: unknown) {
      console.error('Error ordering imported module assignments:', error);
      moduleOrderFailed = true;
      if (!linksInBackground) importWarnings.push(MODULE_ORDER_WARNING);
    }
  }

  // On the Free plan, say once what was copied that needs Pro: here the
  // quizzes the repository copy brought, the forms and the Ask Moji switch
  // copied on. The
  // background run adds the same note for what it copies (`withImportNote`
  // keeps it to one). A failed plan lookup adds nothing: the note only
  // explains, and the classroom is fine either way.
  if (
    (importResult?.quizzes.length ?? 0) > 0 ||
    noModuleQuizzes.quizzes > 0 ||
    (formResult?.forms ?? 0) > 0 ||
    (configSummary?.settings_needing_pro.length ?? 0) > 0
  ) {
    const onPro = await getProStateForClassroomId(classroom.id)
      .then(state => state.isPro)
      .catch((error: unknown) => {
        console.error('Plan lookup for the import note failed:', error);
        return true;
      });
    if (!onPro && !importWarnings.includes(FREE_PLAN_COPY_NOTE)) {
      importWarnings.unshift(FREE_PLAN_COPY_NOTE);
    }
  }

  // A grading scale from day one. Runs after the config import above so a
  // copied scale wins; only a classroom with no mappings gets the default.
  try {
    await emojiMappingService.ensureDefaultScale(classroom.id);
  } catch (error: unknown) {
    console.error('Default grading scale seeding failed:', error);
  }

  await beforeBackground?.();

  // ── Hand the GitHub-bound phases to the background task ────────────────────
  const {
    templates: wantsTemplates,
    lexicon: wantsLexicon,
    pages: wantsPages,
    slides: wantsSlides,
    modules: wantsModules,
  } = backgroundPhases(
    contentSelections,
    importResult?.repositories.length ?? 0,
    sourceTerms !== 0
  );
  const hasBackgroundWork =
    importRequested &&
    !!sourceClassroomId &&
    (wantsTemplates || wantsLexicon || wantsPages || wantsSlides || wantsModules);

  /** What THIS request imported — seeded onto the job so the final line is whole. */
  const syncCounts: ImportSummaryCounts = {
    repositories: importResult?.repositories.length ?? 0,
    assignments: importResult?.assignments.length ?? 0,
    quizzes: (importResult?.quizzes.length ?? 0) + noModuleQuizzes.quizzes,
    forms: formResult?.forms ?? 0,
    settings: (configSummary?.settings_fields.length ?? 0) > 0,
    grade_mappings:
      (configSummary?.emoji_mappings ?? 0) + (configSummary?.letter_grade_mappings ?? 0),
    calendar_events: configSummary?.calendar_events ?? 0,
    ...(linkSummary
      ? {
          content_links: linkSummary.content_links,
          calendar_links: linkSummary.calendar_links,
        }
      : {}),
  };

  let importJobId: string | null = null;
  let audit: ServiceAudit = NO_SERVICE_AUDIT;
  if (hasBackgroundWork) {
    // Cheap totals so the bars are sized before the task even starts — an
    // unsized bar is the thing that makes a slow import look broken. The task
    // re-reports the real total when each phase begins.
    const [sourcePages, sourceSlides, sourceMedia, templateRows] = await Promise.all([
      wantsPages
        ? (sourcePageCount ??
          getPrisma().page.count({ where: { classroom_id: sourceClassroomId } }))
        : Promise.resolve(0),
      wantsSlides
        ? getPrisma().slide.count({ where: { classroom_id: sourceClassroomId } })
        : Promise.resolve(0),
      // The source's media library comes with its pages or decks: every file
      // of it, referenced by them or not, so the new class's library holds
      // what the source's does. No selection of its own.
      wantsPages || wantsSlides
        ? getPrisma().mediaObject.count({ where: libraryRowsWhere(sourceClassroomId) })
        : Promise.resolve(0),
      wantsTemplates
        ? getPrisma().repository.findMany({
            where: { id: { in: repoConfigs.map(r => r.id) } },
            select: { template: true },
          })
        : Promise.resolve([] as Array<{ template: string | null }>),
    ]);

    // The Forms chip shows only for forms that were copied: a source with no
    // forms, or a copy that failed (its warning says so), has nothing done.
    const formsCopied = (formResult?.forms ?? 0) > 0;
    const phaseSelections: ImportPhaseSelections = {
      config: anyConfigSelected,
      repositories: repoConfigs.length > 0,
      forms: formsCopied,
      templates: wantsTemplates,
      // Before the content: the pushed pages name the copied terms.
      lexicon: wantsLexicon,
      pages: wantsPages,
      slides: wantsSlides,
      // After the content, which copies the files it references; a source with
      // no library has no chip.
      media: sourceMedia > 0,
      modules: wantsModules,
      // Last: both ends of a link exist only once pages, decks and modules do.
      links: linksInBackground,
    };
    const phaseCounts: ImportPhaseCounts = {
      repositories: importResult?.repositories.length ?? 0,
      forms: formResult?.forms ?? 0,
      // Distinct templates, not rows: several assignments commonly share one.
      templates: groupTemplateRefs(templateRows, gitOrg.login).length,
      pages: sourcePages,
      slides: sourceSlides,
      media: sourceMedia,
    };

    let progress: ImportProgress = buildInitialProgress(phaseSelections, phaseCounts);
    // The phases this request already finished are recorded as done up
    // front, so the banner opens showing real completed work rather than an
    // empty bar that has to catch up. A copy that failed is done too, with
    // its warning: no run ever redoes these phases.
    progress = applyPhaseUpdates(progress, [
      ...(anyConfigSelected
        ? [
            {
              phase: 'config' as const,
              status: 'done' as const,
              summary:
                buildSummaryParts({
                  settings: syncCounts.settings,
                  grade_mappings: syncCounts.grade_mappings,
                  calendar_events: syncCounts.calendar_events,
                }).join(', ') || 'nothing to copy',
            },
          ]
        : []),
      ...(repoConfigs.length > 0
        ? [
            {
              phase: 'repositories' as const,
              status: 'done' as const,
              done: importResult?.repositories.length ?? 0,
              total: importResult?.repositories.length ?? 0,
            },
          ]
        : []),
      ...(formsCopied
        ? [
            {
              phase: 'forms' as const,
              status: 'done' as const,
              done: formResult?.forms ?? 0,
              total: formResult?.forms ?? 0,
            },
          ]
        : []),
    ]);
    // The ids the modules phase will remap onto. They exist only in this
    // request's memory, so the row is the only way they reach the task.
    progress = withIdMaps(progress, {
      repositories: importResult?.idMaps.repositories ?? {},
      quizzes: { ...importResult?.idMaps.quizzes, ...noModuleQuizzes.idMap },
      // The modules the repository and form copies made for their
      // assignments: the modules phase reuses them rather than creating a
      // second of the same title.
      modules: { ...importResult?.idMaps.modules, ...formResult?.idMaps.modules },
      // The forms copied here, which the modules phase places in their modules.
      forms: formResult?.idMaps.forms ?? {},
      // The calendar events copied here, whose links the links phase copies.
      calendar_events: configSummary?.calendar_event_ids ?? {},
    });
    progress = withCounts(progress, syncCounts);
    // The settings copy wrote the start page as the dashboard in place of a
    // source page; with the pages copied, the links phase points it at that
    // page's copy. Without them it stays the dashboard.
    if (wantsPages && configSummary?.start_page_source_id) {
      progress = { ...progress, start_page_source_id: configSummary.start_page_source_id };
    }

    /** The job, when this request itself ended it FAILED (no run will record it). */
    let endedHere: FinishedJob | null = null;
    try {
      const job = await getPrisma().importJob.create({
        data: {
          classroom_id: classroom.id,
          source_classroom_id: sourceClassroomId,
          requested_by: user.id,
          status: 'PENDING',
          selections: {
            config: configSelections,
            repositories: repoConfigs,
            content: contentSelections,
            // Whether the modules phase may copy the quizzes placed in them.
            quizzes: copyQuizzes,
          },
          progress: progress as unknown as object,
          warnings: importWarnings as unknown as object,
        },
      });
      importJobId = job.id;

      if (!isTriggerConfigured()) {
        // No worker to pick this up. Fail the job immediately rather than leave
        // a PENDING row the banner would poll forever.
        const failed = await getPrisma().importJob.update({
          where: { id: job.id },
          data: {
            status: 'FAILED',
            error: 'The background job service (Trigger.dev) is not configured here.',
          },
        });
        importWarnings.push(BACKGROUND_UNAVAILABLE_WARNING);
        endedHere = failed;
      } else {
        // The creator is OWNER of the classroom just made: the run records
        // how the job ended for them.
        await tasks.trigger(CLASSROOM_IMPORT_TASK_ID, {
          importJobId: job.id,
          auditActor: actor,
        } satisfies ClassroomImportPayload);
        handedOff = true;
      }
    } catch (error: unknown) {
      // The classroom itself is fine and everything synchronous already landed,
      // so this is a warning on a successful create — never an error response.
      console.error('Error starting the background import:', error);
      if (importJobId) {
        endedHere = await getPrisma()
          .importJob.update({
            where: { id: importJobId },
            data: {
              status: 'FAILED',
              error: error instanceof Error ? error.message : String(error),
            },
          })
          .catch(() => null);
      }
      importWarnings.push('could not start the background import');
    }
    // After the hand-off's try, so nothing the row's write does is ever taken
    // for a failed hand-off.
    if (endedHere) audit = await recordImportEndedHere(actor, classroom.id, endedHere);
  }
  // A links phase was planned but no job was made: nothing will copy the
  // links this request could not.
  if (linkCopyFailed && linksInBackground && !importJobId) {
    importWarnings.push(LINK_COPY_FAILED);
  }
  // The same for the ordering: no job, so no links phase will order them.
  if (moduleOrderFailed && linksInBackground && !importJobId) {
    importWarnings.push(MODULE_ORDER_WARNING);
  }

  // Build success message — only what this request actually imported. The
  // background phases report themselves through the progress banner.
  const syncParts = buildSummaryParts(syncCounts);
  let successMessage =
    syncParts.length > 0
      ? `Classroom created with ${syncParts.join(', ')} imported!`
      : 'Classroom created successfully!';
  // The quiz count above is what this request copied; the modules bring the
  // rest, which the finished job counts too. Said only when they will run.
  if (handedOff && wantsModules && quizzesWithModules > 0) {
    successMessage +=
      ` The modules bring ${quizzesWithModules}${syncCounts.quizzes ? ' more' : ''} ` +
      `${quizzesWithModules === 1 ? 'quiz' : 'quizzes'}.`;
  }
  // Stated outright, not folded into the generic "N items skipped" count: the
  // user selected content that will not be there, and has to know why.
  if (githubUnavailableNote) {
    successMessage += ` ${githubUnavailableNote}`;
  }
  // Same treatment, same reason, for every note (`isImportNote`: the API keys
  // not copied, the Free plan). The generic counter below points at server
  // logs and at the job row's warning list, and a config-only import has
  // neither: it writes no ImportJob, and a note is never logged. Said outright
  // or the user is told "1 item skipped" with nowhere to find out which.
  for (const note of importWarnings.filter(isImportNote)) {
    successMessage += ` ${note}`;
  }
  if (importJobId) {
    successMessage += ' Import continuing in the background.';
  }
  const countedWarnings = importWarnings.filter(w => !isImportNote(w));
  if (countedWarnings.length > 0) {
    successMessage += ` (${countedWarnings.length} item${countedWarnings.length === 1 ? '' : 's'} skipped — see server logs)`;
  }

  return { successMessage, importJobId, importWarnings, unreachableSourceOrg, audit };
}

/**
 * The finished row of a job this request ended FAILED before any run started
 * (the row the run writes otherwise), in the new classroom, for its creator.
 */
type FinishedJob = Parameters<typeof importFinishedAuditData>[0] & {
  id: string;
  classroom_id: string;
};

async function recordImportEndedHere(
  actor: AuditActor,
  classroomId: string,
  job: FinishedJob
): Promise<ServiceAudit> {
  const data = importFinishedAuditData(job);
  if (!data || job.classroom_id !== classroomId) return NO_SERVICE_AUDIT;
  return recordForActor(actor, {
    classroomId,
    action: 'UPDATE',
    resourceType: 'IMPORT_JOB',
    resourceId: job.id,
    data,
  });
}

// ─── The job: its view and its retry ─────────────────────────────────────────

/** Lifecycle of an `ImportJob` row (mirrors the `ImportJobStatus` enum). */
export type ImportJobStatusValue = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED';

/**
 * The ONLY fields a job's poll exposes. Deliberately narrower than the row:
 * `selections`, `requested_by` and `source_classroom_id` describe the request
 * and the source classroom, and nothing polling this needs them — so the
 * view is built field by field rather than spread, which is what stops a
 * later column being leaked by accident.
 */
export interface ImportJobView {
  id: string;
  status: ImportJobStatusValue;
  phase: string | null;
  progress: ImportProgress;
  warnings: string[];
  error: string | null;
  /** ISO 8601 — serialized here so the wire type is a string, not a Date. */
  updated_at: string;
}

/** The part of an `ImportJob` row the view and the retry read. */
export interface ImportJobRow {
  id: string;
  classroom_id: string;
  status: string;
  phase: string | null;
  progress: unknown;
  warnings: unknown;
  error: string | null;
  updated_at: Date;
}

/**
 * Row → wire shape. `progress` and `warnings` are Json columns; the writers
 * (`run` above and the import task) are the single source of these shapes.
 */
export const toJobView = (job: Omit<ImportJobRow, 'classroom_id'>): ImportJobView => ({
  id: job.id,
  status: job.status as ImportJobStatusValue,
  phase: job.phase,
  progress: job.progress as ImportProgress,
  warnings: (job.warnings ?? []) as string[],
  error: job.error,
  updated_at: job.updated_at.toISOString(),
});

/**
 * A job still PENDING or RUNNING whose row has not moved for this long is dead.
 * The orchestrator records FAILED when it throws, but a crashed process or a
 * killed run never reaches that catch, and the row stays RUNNING forever. Every
 * phase writes progress as it goes (each item, each rate-limit wait), and no
 * single phase may run past an hour, so two quiet hours means nothing is
 * working on it any more.
 */
export const STALLED_AFTER_MS = 2 * 60 * 60 * 1000;

const STALLED_ERROR = 'The import stopped responding. Retry to resume it from where it stopped.';

export const isStalled = (job: { status: string; updated_at: Date }, now = Date.now()) =>
  (job.status === 'PENDING' || job.status === 'RUNNING') &&
  now - job.updated_at.getTime() > STALLED_AFTER_MS;

/** A stalled job reads as FAILED, so the banner offers Retry instead of polling forever. */
export const viewOfJob = (job: Omit<ImportJobRow, 'classroom_id'>): ImportJobView =>
  isStalled(job) ? { ...toJobView(job), status: 'FAILED', error: STALLED_ERROR } : toJobView(job);

/** One phase of a job as an agent reads it: the web's chip, named. */
export interface AgentJobPhase {
  key: ImportPhaseKey;
  label: string;
  state: ImportPhaseStatus;
  /** Counted phases: items copied so far, and of how many. */
  done?: number;
  total?: number;
  /** Summary phases: what the phase copied. */
  summary?: string;
  /** A passing note (a Github rate-limit wait, repository pacing). */
  note?: string;
}

export const AGENT_JOB_WARNINGS_MAX = 50;
export const AGENT_JOB_WARNING_MAX_CHARS = 300;
/** The error, the job's line and each phase's summary and note. */
export const AGENT_JOB_TEXT_MAX_CHARS = 500;
/** Labels: the phase column, each phase's label and each part of the final line. */
export const AGENT_JOB_LABEL_MAX_CHARS = 200;
/** How many parts of the final line are kept. */
export const AGENT_JOB_PARTS_MAX = 20;

/**
 * Characters that reorder or hide text, removed from what an agent reads: the
 * soft hyphen (U+00AD), the Arabic letter mark (U+061C), the Mongolian vowel
 * separator (U+180E), zero-width characters and the directional marks
 * (U+200B-200F), bidi embeddings and overrides (U+202A-202E), the word joiner
 * and invisible operators (U+2060-2064), bidi isolates (U+2066-2069),
 * variation selectors (U+FE00-FE0F), the byte order mark (U+FEFF) and the tag
 * characters (U+E0000-E007F, astral: the `u` flag matches each whole).
 */
const INVISIBLE =
  // oxlint-disable-next-line no-misleading-character-class -- each is removed alone, on purpose
  /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufe00-\ufe0f\ufeff\u{e0000}-\u{e007f}]/gu;

/** The first `max` code points of `value`: a cut never splits a surrogate pair. */
const cutCodePoints = (value: string, max: number) => Array.from(value).slice(0, max).join('');

/** How many code points `value` has. */
const codePoints = (value: string) => Array.from(value).length;

/**
 * A string from the row (or from a provider) as an agent is handed it:
 * control characters (line breaks included) become a space, the invisible ones
 * that reorder or hide text are removed (`INVISIBLE`), and it is cut to `max`
 * code points.
 */
export const agentText = (value: string, max: number) =>
  cutCodePoints(
    value
      // oxlint-disable-next-line no-control-regex -- matching them is the point
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
      .replace(INVISIBLE, '')
      .trim(),
    max
  );

/**
 * An import's warnings as an agent is handed them outside the job view (the
 * create's dry run and its committed answer): the first
 * `AGENT_JOB_WARNINGS_MAX`, each through `agentText` to
 * `AGENT_JOB_WARNING_MAX_CHARS`.
 */
export const agentWarnings = (warnings: readonly string[]): string[] =>
  warnings
    .slice(0, AGENT_JOB_WARNINGS_MAX)
    .map(warning => agentText(warning, AGENT_JOB_WARNING_MAX_CHARS));

/** The counts an agent is shown (`ImportSummaryCounts`), by name. */
const AGENT_JOB_COUNT_KEYS = [
  'repositories',
  'assignments',
  'quizzes',
  'forms',
  'settings',
  'grade_mappings',
  'calendar_events',
  'pages',
  'slides',
  'lexicon_terms',
  'modules',
  'media_files',
  'duplicated_templates',
  'content_links',
  'calendar_links',
] as const satisfies ReadonlyArray<keyof ImportSummaryCounts>;

/**
 * A job as an agent polling it reads it, built field by field from the row
 * (an allow-list, nested objects included): never `progress.id_maps`,
 * `progress.start_page_source_id`, `progress.modules_ordered`, `selections`,
 * `requested_by` or `source_classroom_id`, nor anything added to `progress`
 * later. Warnings as the web shows them, bounded.
 */
export interface AgentJobView {
  id: string;
  /** A stalled job reads FAILED, as on the web (`viewOfJob`). */
  status: ImportJobStatusValue;
  phase: string | null;
  /** Whether `retry` would take it: a failed (or stalled) job. */
  retryable: boolean;
  /** The banner's line: what was imported, why it stopped, or how far along it is. */
  summary: string;
  /** The phases this import runs, in order (skipped ones left out, as on the web). */
  phases: AgentJobPhase[];
  /** The final line's parts, once COMPLETED. */
  parts: string[];
  /** What each finished phase copied, by kind. */
  counts: Partial<Record<(typeof AGENT_JOB_COUNT_KEYS)[number], number | boolean>>;
  /** At most `AGENT_JOB_WARNINGS_MAX`, each cut to `AGENT_JOB_WARNING_MAX_CHARS`. */
  warnings: string[];
  /** How many warnings the job holds, present only when the list above was cut. */
  warnings_total?: number;
  error: string | null;
  updated_at: string;
}

const PHASE_STATES: ReadonlySet<string> = new Set<ImportPhaseStatus>([
  'pending',
  'running',
  'done',
  'skipped',
  'failed',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const agentPhase = (key: ImportPhaseKey, raw: unknown): AgentJobPhase | null => {
  if (!isRecord(raw) || typeof raw.status !== 'string' || !PHASE_STATES.has(raw.status)) {
    return null;
  }
  const state = raw.status as ImportPhaseStatus;
  if (state === 'skipped') return null;
  const phase: AgentJobPhase = {
    key,
    label: agentText(IMPORT_PHASE_LABELS[key], AGENT_JOB_LABEL_MAX_CHARS),
    state,
  };
  if ((COUNTED_PHASE_KEYS as readonly string[]).includes(key)) {
    if (typeof raw.done === 'number' && Number.isFinite(raw.done)) phase.done = raw.done;
    if (typeof raw.total === 'number' && Number.isFinite(raw.total)) phase.total = raw.total;
  }
  if (typeof raw.summary === 'string') {
    phase.summary = agentText(raw.summary, AGENT_JOB_TEXT_MAX_CHARS);
  }
  if (typeof raw.note === 'string') phase.note = agentText(raw.note, AGENT_JOB_TEXT_MAX_CHARS);
  return phase;
};

/** The job's view for an agent (`AgentJobView`), from the row. */
export function toAgentJobView(job: Omit<ImportJobRow, 'classroom_id'>): AgentJobView {
  const view = viewOfJob(job);
  const progress: Record<string, unknown> = isRecord(view.progress) ? view.progress : {};
  const rawPhases = isRecord(progress.phases) ? progress.phases : {};
  const phases = IMPORT_PHASE_ORDER.flatMap(key => {
    const phase = agentPhase(key, rawPhases[key]);
    return phase ? [phase] : [];
  });
  const parts = Array.isArray(progress.parts)
    ? progress.parts
        .filter((part): part is string => typeof part === 'string')
        .slice(0, AGENT_JOB_PARTS_MAX)
        .map(part => agentText(part, AGENT_JOB_LABEL_MAX_CHARS))
    : [];
  const rawCounts = isRecord(progress.counts) ? progress.counts : {};
  const counts: AgentJobView['counts'] = {};
  for (const key of AGENT_JOB_COUNT_KEYS) {
    const value = rawCounts[key];
    if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') {
      counts[key] = value;
    }
  }
  const allWarnings = (Array.isArray(view.warnings) ? view.warnings : []).filter(
    (warning): warning is string => typeof warning === 'string'
  );
  const cleaned = allWarnings.map(warning => agentText(warning, Infinity));
  const warnings = cleaned
    .slice(0, AGENT_JOB_WARNINGS_MAX)
    .map(warning => cutCodePoints(warning, AGENT_JOB_WARNING_MAX_CHARS));
  const cut =
    cleaned.length > AGENT_JOB_WARNINGS_MAX ||
    cleaned.some(warning => codePoints(warning) > AGENT_JOB_WARNING_MAX_CHARS);
  const error = view.error === null ? null : agentText(view.error, AGENT_JOB_TEXT_MAX_CHARS);

  // The banner's line in each state: what was imported, why it stopped, or
  // how far along it is, from the phases this view kept (a dropped or
  // malformed one counts as skipped, so the percent is always a number).
  // Floored at 0: a negative count stored on a phase never reads below it.
  const percent = Math.max(
    0,
    overallPercent({
      phases: Object.fromEntries(
        phases.map(p => [p.key, { status: p.state, done: p.done ?? 0, total: p.total ?? 0 }])
      ),
    } as unknown as ImportProgress)
  );
  const summary = agentText(
    view.status === 'COMPLETED'
      ? parts.length > 0
        ? `Imported ${parts.join(', ')}.`
        : 'Everything selected has been imported.'
      : view.status === 'FAILED'
        ? error || 'The import could not finish.'
        : `${percent}% done.`,
    AGENT_JOB_TEXT_MAX_CHARS
  );

  return {
    id: view.id,
    status: view.status,
    phase: view.phase === null ? null : agentText(view.phase, AGENT_JOB_LABEL_MAX_CHARS),
    retryable: view.status === 'FAILED',
    summary,
    phases,
    parts,
    counts,
    warnings,
    ...(cut ? { warnings_total: allWarnings.length } : {}),
    error,
    updated_at: view.updated_at,
  };
}

/**
 * A retry's answer: the HTTP status the caller answers with, its body, and
 * the rows the call wrote (`audit`, beside the body, never in it).
 */
export type ImportRetryResult =
  | { status: 200 | 502; body: ImportJobView; audit: ServiceAudit }
  | { status: 409; body: { error: string }; audit: ServiceAudit };

/**
 * Retry a FAILED import, for `actor` (the job's classroom OWNER, with the
 * tool naming the surface). `job` is the row the caller authorized on: every
 * row written goes in its own `classroom_id`.
 *
 * This function checks no role. The CALLER must have read `job` from the
 * database and gated `actor` as OWNER of `job.classroom_id` before calling it
 * (the web route's `assertClassroomAccess`); a job id from a request is never
 * enough on its own.
 *
 * Resumes; it does not restart. Only the phases that actually FAILED go back to
 * `pending`; every phase already `done` keeps its status, and the orchestrator
 * skips those on the next run. That is what makes retrying safe when the
 * per-item creates are not idempotent — nothing already imported is touched.
 *
 * Refused for any status but FAILED: retrying a live PENDING or RUNNING job
 * would put two workers on the same row, and a COMPLETED one has nothing to
 * redo. A stalled one (see `isStalled`) has no worker left, so it counts as
 * FAILED.
 */
export async function retry(job: ImportJobRow, actor: AuditActor): Promise<ImportRetryResult> {
  const stalled = isStalled(job);
  if (job.status !== 'FAILED' && !stalled) {
    return {
      status: 409,
      body: { error: `Only a failed import can be retried (this one is ${job.status}).` },
      audit: NO_SERVICE_AUDIT,
    };
  }

  const progress = job.progress as unknown as ImportProgress;
  // A stalled run died mid-phase without marking it failed: its `running`
  // phases are the ones to redo.
  const redo = IMPORT_PHASE_ORDER.filter(key => {
    const status = progress.phases?.[key]?.status;
    return status === 'failed' || (stalled && status === 'running');
  });
  const reset = applyPhaseUpdates(
    progress,
    redo.map(phase => ({
      phase,
      status: 'pending' as const,
      note: null,
    }))
  );

  // Claim the row with `status: 'FAILED'` in the WHERE, not just the read above:
  // the import pipeline is not idempotent, and two POSTs arriving together would
  // both see FAILED and both trigger it. Exactly one `updateMany` can move the
  // row off FAILED, and only that one goes on to trigger.
  //
  // PENDING before the trigger: if the trigger throws, the row is left claiming
  // a run that never started, which the caller sees and can retry again.
  // A stalled job is claimed on the same `updated_at` the check read, so a run
  // that wakes up and writes in between keeps the row.
  //
  // `phase` is cleared with the error: it names the phase THIS attempt is in,
  // so an attempt that fails before any phase runs is recorded as `start`,
  // not as the phase the previous attempt stopped in.
  //
  // `classroom_id` is in the WHERE too: the rows below are written in
  // `job.classroom_id`, so a row handed in with another classroom's id claims
  // nothing rather than retrying one classroom's import under another's name.
  const { count } = await getPrisma().importJob.updateMany({
    where: stalled
      ? {
          id: job.id,
          classroom_id: job.classroom_id,
          status: job.status as ImportJobStatusValue,
          updated_at: job.updated_at,
        }
      : { id: job.id, classroom_id: job.classroom_id, status: 'FAILED' },
    data: {
      status: 'PENDING',
      phase: null,
      error: null,
      progress: reset as unknown as object,
    },
  });

  if (count !== 1) {
    return {
      status: 409,
      body: { error: 'This import was already retried — poll for its current status.' },
      audit: NO_SERVICE_AUDIT,
    };
  }

  const updated = await getPrisma().importJob.findUniqueOrThrow({ where: { id: job.id } });

  try {
    // The run records how this attempt ended, for the person retrying it.
    await tasks.trigger(CLASSROOM_IMPORT_TASK_ID, {
      importJobId: job.id,
      auditActor: actor,
    } satisfies ClassroomImportPayload);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to re-trigger classroom import:', error);
    const failed = await getPrisma().importJob.update({
      where: { id: job.id },
      data: { status: 'FAILED', error: `Could not restart the import: ${message}` },
    });
    // No run will record how this attempt ended, so this call does, as `run`
    // does for a job it ends itself: the import_finished row, for the person
    // retrying.
    const data = importFinishedAuditData(failed);
    const audit = data
      ? await recordForActor(actor, {
          classroomId: job.classroom_id,
          action: 'UPDATE',
          resourceType: 'IMPORT_JOB',
          resourceId: job.id,
          data,
        })
      : NO_SERVICE_AUDIT;
    return { status: 502, body: toJobView(failed), audit };
  }

  // The retry is under way: one row, on the job (a retry whose run could not
  // start went back to FAILED above and records how it ended instead).
  const audit = await recordForActor(actor, {
    classroomId: job.classroom_id,
    action: 'UPDATE',
    resourceType: 'IMPORT_JOB',
    resourceId: job.id,
    data: { phases_reset: redo.length, stalled },
  });

  return { status: 200, body: toJobView(updated), audit };
}

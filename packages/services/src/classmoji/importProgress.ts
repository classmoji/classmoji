/**
 * importProgress.ts — the shape of `ImportJob.progress` plus the pure builders
 * and reducer that produce it.
 *
 * Lives in @classmoji/services (not beside any one consumer) because the
 * producers and the readers are in different packages: whatever seeds the row
 * and whatever advances it run server-side, while the progress UI renders the
 * same JSON in the browser. One definition is what stops them drifting.
 *
 * Everything here is PURE — no DB, no GitHub, no clock, and no imports but the
 * dependency-free project template note rule (`@classmoji/utils/import-project-template`),
 * so it is safe to pull into a client bundle (exported as
 * `@classmoji/services/import-progress`; the package root barrel drags octokit
 * and cheerio in and must not be imported from a component).
 *
 * The intended write pattern: the writer owns the canonical progress object in
 * memory and persists it WHOLESALE. These helpers only ever compute a NEW
 * object from an old one, so a persist can never read-modify-write (and lose) a
 * concurrent phase update.
 *
 * Phase keys vs the `ImportJob.phase` column: the column is coarse
 * (config|repositories|templates|lexicon|content|modules — what the user is
 * told is happening), while progress carries `pages` and `slides` as SEPARATE
 * counted phases. One column value, `content`, covers both — see
 * CONTENT_PHASE_KEYS. `forms` has no column value at all: the create request
 * copies forms itself, with the repositories, so no run is ever in that phase.
 * `lexicon` (the source's terms) runs before the content, whose pages name
 * the copies. `media` (the files of
 * the source's media library, copied after the content) and `links` are their
 * own column values; `links` is the run's last phase, after modules.
 */

import { isProjectTemplateNote } from '@classmoji/utils/import-project-template';

/** Per-phase lifecycle. `skipped` means the user never selected that phase. */
export type ImportPhaseStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

/** The coarse phase names stored on `ImportJob.phase`. */
export type ImportPhaseName =
  | 'config'
  | 'repositories'
  | 'templates'
  | 'lexicon'
  | 'content'
  | 'media'
  | 'modules'
  | 'links';

/** Every phase tracked inside `progress.phases`. */
export type ImportPhaseKey =
  | 'config'
  | 'repositories'
  | 'forms'
  | 'templates'
  | 'lexicon'
  | 'pages'
  | 'slides'
  | 'media'
  | 'modules'
  | 'links';

/** The progress phases the coarse `content` phase expands into. */
export const CONTENT_PHASE_KEYS = ['pages', 'slides'] as const;

/** Phases reported as one line — no per-item count is meaningful for them. */
export const SUMMARY_PHASE_KEYS = ['config', 'lexicon', 'modules', 'links'] as const;

/** Phases long enough to deserve a done/total bar. */
export const COUNTED_PHASE_KEYS = [
  'repositories',
  'forms',
  'templates',
  'pages',
  'slides',
  'media',
] as const;

/** Stable render order for the per-phase breakdown. */
export const IMPORT_PHASE_ORDER: readonly ImportPhaseKey[] = [
  'config',
  'repositories',
  'forms',
  'templates',
  'lexicon',
  'pages',
  'slides',
  'media',
  'modules',
  'links',
];

/** Human labels for the progress UI (kept beside the order so they can't diverge). */
export const IMPORT_PHASE_LABELS: Record<ImportPhaseKey, string> = {
  config: 'Settings, scales & calendar',
  repositories: 'Repositories',
  forms: 'Forms',
  templates: 'Template repositories',
  lexicon: 'Lexicon',
  pages: 'Pages',
  slides: 'Slide decks',
  media: 'Media files',
  modules: 'Modules',
  links: 'Linked materials',
};

/**
 * A phase reported as a single line.
 *
 * `note` is TRANSIENT operator-facing status for a phase that is still running
 * — most importantly "waiting out GitHub rate limit (~Ns)". Without it a
 * rate-limit backoff looks identical to a hang, which is the exact failure this
 * feature exists to make visible.
 */
export interface SummaryPhaseProgress {
  status: ImportPhaseStatus;
  summary?: string;
  note?: string;
  /** 'warn' = an actual limit/backoff wait (amber in the banner); absent = routine activity (neutral). */
  note_level?: 'info' | 'warn';
}

/** A phase with fine-grained per-item counts. */
export interface CountedPhaseProgress {
  status: ImportPhaseStatus;
  done: number;
  total: number;
  note?: string;
  /** See SummaryPhaseProgress.note_level. */
  note_level?: 'info' | 'warn';
}

/**
 * Source id → new id, per entity kind, accumulated ACROSS phases.
 *
 * Two jobs, both load-bearing:
 *  - HAND-OFF: the modules phase remaps module items onto ids minted by earlier
 *    phases (repositories/quizzes in the synchronous action, pages/slides in the
 *    content task). Carrying them on the row is what lets those phases run in
 *    separate task runs with no shared memory.
 *  - RESUME: a retried run skips source items already present here, so a phase
 *    that died halfway does not duplicate what it already created.
 *
 * `templates` is keyed by source template ref (`owner/name`) rather than an id,
 * matching `TemplateDuplicationSummary.template_map`.
 *
 * `modules` maps a source module to the target module its contents landed in:
 * the repository copy creates the modules its assignments (and quiz
 * assignments) need, and the modules phase reuses them instead of creating a
 * second module of the same title.
 */
export interface ImportIdMaps {
  repositories?: Record<string, string>;
  quizzes?: Record<string, string>;
  modules?: Record<string, string>;
  pages?: Record<string, string>;
  slides?: Record<string, string>;
  /** Source form → its copy, made by the create request; the modules phase places them. */
  forms?: Record<string, string>;
  templates?: Record<string, string>;
  /**
   * Source media object id → the copy made in the destination, recorded as
   * each copy lands. A retried content phase reuses a copy that is still READY
   * instead of copying the object (and billing the destination) a second time.
   */
  media?: Record<string, string>;
  /**
   * Source calendar event → its copy, made by the create request's settings
   * copy. The links phase copies the events' links to pages, decks and
   * assignments through it. Absent on jobs created before links were copied.
   */
  calendar_events?: Record<string, string>;
  /**
   * Source lexicon term → the term its marks are repointed at in the new
   * class: the copy the lexicon phase made (its id derived from the job), or a
   * term of the same name the new class already held, which it adopts. The
   * content phase rewrites the copied pages' term marks through it.
   */
  lexicon_terms?: Record<string, string>;
}

export interface ImportProgress {
  phases: {
    config: SummaryPhaseProgress;
    repositories: CountedPhaseProgress;
    /**
     * Absent on jobs created before forms were copied: every reader treats a
     * missing phase as `skipped`.
     */
    forms?: CountedPhaseProgress;
    templates: CountedPhaseProgress;
    /**
     * The source's lexicon terms, copied before the pages so the pushed pages
     * can name the copies. Absent on jobs created before the lexicon was
     * copied: every reader treats a missing phase as `skipped`, the run never
     * starts it, and their pages' term marks are pushed as they were.
     */
    lexicon?: SummaryPhaseProgress;
    pages: CountedPhaseProgress;
    slides: CountedPhaseProgress;
    /**
     * The files of the source's media library, copied after the content (those
     * the content references are copied with it, and counted here as already
     * in place). Absent on jobs created before the library was copied: every
     * reader treats a missing phase as `skipped`, and the run never starts it.
     */
    media?: CountedPhaseProgress;
    modules: SummaryPhaseProgress;
    /**
     * The links between coursework and content (a quiz's source material, an
     * assignment's or repository's pages and decks) and the calendar events'
     * links, copied once both ends exist. Absent on jobs created before links
     * were copied: every reader treats a missing phase as `skipped`, and the
     * run never starts it.
     */
    links?: SummaryPhaseProgress;
  };
  /**
   * Final success-message parts, filled once at COMPLETED. Stored (rather than
   * recomputed in the card) so the wording is built and unit-tested in exactly
   * one place — the same parts the old synchronous action returned inline.
   */
  parts?: string[];
  /** See ImportIdMaps — cross-phase hand-off plus resume skip-sets. */
  id_maps?: ImportIdMaps;
  /**
   * The source page the source's student start page named, when the settings
   * copy brought it: the create request writes the target the dashboard, and
   * the links phase points it at this page's copy (`placeStartPage`).
   */
  start_page_source_id?: string;
  /**
   * True once the links phase has put every copied module's assignments in
   * the source's order (`orderImportedModuleAssignments`), which it does once
   * per import: a later run of that phase (a retry) leaves the modules as they
   * are, so an order someone made after the import ordered them is kept.
   * Only the links phase sets it (only then does every assignment exist);
   * absent on jobs made before it existed. Never shown.
   */
  modules_ordered?: boolean;
  /**
   * What each finished phase actually imported, accumulated as the run goes.
   * The action seeds the phases it ran synchronously; the task adds its own.
   * `buildSummaryParts` turns this into the final success line — which is why
   * it has to survive on the row rather than living in one phase's memory.
   */
  counts?: ImportSummaryCounts;
}

/**
 * A verbatim snapshot of the `importConfig` the create-classroom request
 * carried, stored on `ImportJob.selections`.
 *
 * The task reads its WHOLE input from this row, which is what keeps the trigger
 * payload a bare `{ importJobId }` and the run replayable. `config` and
 * `repositories` describe phases the action already ran synchronously — they
 * are kept for the record (and for a future resume of those phases), not re-run.
 */
export interface ImportJobSelections {
  /** ClassroomSettings groups, as the create-classroom form posts them. */
  config?: Record<string, boolean>;
  /** Source repository ids the user picked, with their per-repo quiz flag. */
  repositories?: Array<{ id: string; includeQuizzes?: boolean }>;
  /**
   * Whether quizzes may be copied into the new classroom at all (it shows
   * quizzes), decided by the create action. The modules phase copies the
   * source modules' quizzes on this, including quizzes linked to no
   * repository. Absent on jobs created before it existed: there the modules
   * phase copies quizzes when at least one picked repository asked for its
   * quizzes, and then copies every quiz placed in a source module the same
   * way (quizzes linked to no repository, or to one not picked, included);
   * when none asked, it copies none. Either way, a quiz linked to a
   * repository picked WITHOUT its quizzes is left out.
   */
  quizzes?: boolean;
  content?: {
    pages?: boolean;
    slides?: boolean;
    modules?: boolean;
    duplicateTemplates?: boolean;
    /**
     * Copy the source's form definitions (never their responses). The create
     * request does it; kept here for the record.
     */
    forms?: boolean;
    /**
     * Copy the source's lexicon terms (never anyone's "Know it" ticks). Pages
     * copied without it lose their term marks (the text stays).
     */
    lexicon?: boolean;
  };
}

/** Which phases the user actually asked for. Unselected phases start `skipped`. */
export interface ImportPhaseSelections {
  config?: boolean;
  repositories?: boolean;
  forms?: boolean;
  templates?: boolean;
  lexicon?: boolean;
  pages?: boolean;
  slides?: boolean;
  media?: boolean;
  modules?: boolean;
  links?: boolean;
}

/**
 * Totals known cheaply at seed time (the action counts source rows). Anything
 * omitted starts at 0 and is filled in by the task when the phase begins.
 */
export interface ImportPhaseCounts {
  repositories?: number;
  forms?: number;
  templates?: number;
  pages?: number;
  slides?: number;
  /** The source's media library files (`libraryRowsWhere`). */
  media?: number;
}

const countedPhase = (selected: boolean, total: number): CountedPhaseProgress => ({
  status: selected ? 'pending' : 'skipped',
  done: 0,
  total: selected ? Math.max(0, Math.trunc(total)) : 0,
});

const summaryPhase = (selected: boolean): SummaryPhaseProgress => ({
  status: selected ? 'pending' : 'skipped',
});

/**
 * The progress skeleton for a freshly created ImportJob: every selected phase
 * `pending`, every unselected phase `skipped`, counted phases seeded with
 * whatever totals the caller could count cheaply.
 */
export function buildInitialProgress(
  selections: ImportPhaseSelections = {},
  counts: ImportPhaseCounts = {}
): ImportProgress {
  return {
    phases: {
      config: summaryPhase(!!selections.config),
      repositories: countedPhase(!!selections.repositories, counts.repositories ?? 0),
      forms: countedPhase(!!selections.forms, counts.forms ?? 0),
      templates: countedPhase(!!selections.templates, counts.templates ?? 0),
      lexicon: summaryPhase(!!selections.lexicon),
      pages: countedPhase(!!selections.pages, counts.pages ?? 0),
      slides: countedPhase(!!selections.slides, counts.slides ?? 0),
      media: countedPhase(!!selections.media, counts.media ?? 0),
      modules: summaryPhase(!!selections.modules),
      links: summaryPhase(!!selections.links),
    },
  };
}

/**
 * One phase mutation. Every field is optional so callers patch only what they
 * know: a per-item callback sends `{ done }`, a phase start sends
 * `{ status: 'running', total }`, a backoff sends `{ note }`.
 *
 * `note: null` CLEARS the note (a plain `undefined` leaves it alone) — that is
 * how a phase drops its "waiting out GitHub rate limit" line once it resumes.
 * `done`/`summary` are ignored for phases that have no such field, so a caller
 * can hand the same patch shape to any phase.
 */
export interface ImportPhaseUpdate {
  phase: ImportPhaseKey;
  status?: ImportPhaseStatus;
  done?: number;
  total?: number;
  summary?: string;
  note?: string | null;
  /** Rides with `note`; cleared whenever the note clears. */
  note_level?: 'info' | 'warn';
}

const isCountedKey = (key: ImportPhaseKey): key is (typeof COUNTED_PHASE_KEYS)[number] =>
  (COUNTED_PHASE_KEYS as readonly string[]).includes(key);

/** Apply `note` (undefined = leave, null = clear) to a phase patch. The level
 * always follows the note: cleared with it, replaced with it, never orphaned. */
function applyNote<T extends { note?: string; note_level?: 'info' | 'warn' }>(
  next: T,
  note: string | null | undefined,
  level?: 'info' | 'warn'
): T {
  if (note === undefined) return next;
  if (note === null) {
    delete next.note;
    delete next.note_level;
    return next;
  }
  next.note = note;
  if (level) next.note_level = level;
  else delete next.note_level;
  return next;
}

/**
 * Return a NEW progress object with one phase patched. Pure: the input is never
 * mutated, so the task can keep the canonical object and swap it atomically.
 *
 * `done` is clamped to >= 0 and, once a total is known, never exceeds it — a
 * bar that reads 13/12 reads as a bug to the person watching it.
 */
export function applyPhaseUpdate(
  progress: ImportProgress,
  update: ImportPhaseUpdate
): ImportProgress {
  const { phase } = update;
  const phases = { ...progress.phases };

  if (isCountedKey(phase)) {
    // A phase a job created before it existed lacks (see `forms`, `media`) starts skipped.
    const current = progress.phases[phase] ?? countedPhase(false, 0);
    const next: CountedPhaseProgress = { ...current };
    if (update.status !== undefined) next.status = update.status;
    if (update.total !== undefined) next.total = Math.max(0, Math.trunc(update.total));
    if (update.done !== undefined) next.done = Math.max(0, Math.trunc(update.done));
    // Clamp AFTER both, so a patch that raises total and done together works.
    if (next.total > 0) next.done = Math.min(next.done, next.total);
    phases[phase] = applyNote(next, update.note, update.note_level);
  } else {
    // A phase a job created before it existed lacks (see `links`) starts skipped.
    const current = progress.phases[phase] ?? summaryPhase(false);
    const next: SummaryPhaseProgress = { ...current };
    if (update.status !== undefined) next.status = update.status;
    if (update.summary !== undefined) next.summary = update.summary;
    phases[phase] = applyNote(next, update.note, update.note_level);
  }

  return { ...progress, phases };
}

/** Apply several phase patches in order (same purity guarantee). */
export function applyPhaseUpdates(
  progress: ImportProgress,
  updates: readonly ImportPhaseUpdate[]
): ImportProgress {
  return updates.reduce(applyPhaseUpdate, progress);
}

/** Mark the copied modules as ordered (see `modules_ordered`; returns a new object). */
export function withModulesOrdered(progress: ImportProgress): ImportProgress {
  return { ...progress, modules_ordered: true };
}

/** Attach the final success-message parts (returns a new object). */
export function withSummaryParts(progress: ImportProgress, parts: string[]): ImportProgress {
  return { ...progress, parts };
}

/** Every kind an ImportIdMaps can carry, so merges iterate one list. */
const ID_MAP_KINDS: readonly (keyof ImportIdMaps)[] = [
  'repositories',
  'quizzes',
  'modules',
  'pages',
  'slides',
  'forms',
  'templates',
  'media',
  'calendar_events',
  'lexicon_terms',
];

/**
 * Merge id-map entries into `progress.id_maps` (returns a new object; neither
 * input is mutated).
 *
 * Merge, never replace: a phase only ever knows about the ids IT minted, and
 * blowing away another phase's entries would break both the modules hand-off
 * and the resume skip-sets. Later entries win per key, which makes a re-run of
 * the same item idempotent rather than duplicative.
 */
export function withIdMaps(progress: ImportProgress, maps: ImportIdMaps): ImportProgress {
  const merged: ImportIdMaps = { ...progress.id_maps };
  for (const kind of ID_MAP_KINDS) {
    const incoming = maps[kind];
    if (!incoming) continue;
    merged[kind] = { ...merged[kind], ...incoming };
  }
  return { ...progress, id_maps: merged };
}

/** The ids of one kind already imported — the resume skip-set for that phase. */
export function importedSourceIds(
  progress: ImportProgress,
  kind: keyof ImportIdMaps
): ReadonlySet<string> {
  return new Set(Object.keys(progress.id_maps?.[kind] ?? {}));
}

/**
 * Merge counted results into `progress.counts` (returns a new object).
 *
 * Patch, not replace: each phase only reports what IT imported, and the final
 * success line is the union. A repeated key overwrites rather than adds, so a
 * resumed phase that re-reports its own total stays accurate instead of
 * doubling.
 */
export function withCounts(progress: ImportProgress, patch: ImportSummaryCounts): ImportProgress {
  return { ...progress, counts: { ...progress.counts, ...patch } };
}

/** Everything the final success line can mention. Every field optional/zeroed. */
export interface ImportSummaryCounts {
  repositories?: number;
  assignments?: number;
  quizzes?: number;
  /** Forms copied (their definitions; their assignments are not in `assignments`). */
  forms?: number;
  /** true when any ClassroomSettings field was actually copied. */
  settings?: boolean;
  /** emoji + letter-grade mappings, already summed. */
  grade_mappings?: number;
  calendar_events?: number;
  pages?: number;
  slides?: number;
  /**
   * Lexicon terms of the source the new class has after the run: the copies
   * made and the same-name terms adopted, whichever attempt made them.
   */
  lexicon_terms?: number;
  /**
   * Files of the source's media library with a copy in the new class after the
   * run, referenced by the copied content or not, whichever attempt copied them.
   */
  media_files?: number;
  modules?: number;
  duplicated_templates?: number;
  /**
   * Page and deck links copied onto coursework: a quiz's source material, an
   * assignment's or repository's materials. Those in place after the run,
   * whichever attempt wrote them. Not part of the success line.
   */
  content_links?: number;
  /** Calendar event links copied (to pages, decks, assignments), counted the same way. */
  calendar_links?: number;
}

/** `1 page` / `3 pages` — irregular plurals passed explicitly. */
function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

/**
 * The final success-message fragments, in the order the synchronous action used
 * to emit them ("Classroom created with <parts joined by ', '> imported!").
 *
 * Pure and unit-tested here rather than in the banner, because the phases that
 * produce these counts now finish in a background task long after the action
 * returned — the wording has to be built somewhere both sides agree on.
 * A zero/absent count contributes NOTHING: a run that imported no quizzes must
 * not claim "0 quizzes".
 */
export function buildSummaryParts(counts: ImportSummaryCounts): string[] {
  const parts: string[] = [];
  if (counts.repositories) parts.push(plural(counts.repositories, 'repository', 'repositories'));
  if (counts.assignments) parts.push(plural(counts.assignments, 'assignment'));
  if (counts.quizzes) parts.push(plural(counts.quizzes, 'quiz', 'quizzes'));
  if (counts.forms) parts.push(plural(counts.forms, 'form'));
  if (counts.settings) parts.push('settings');
  if (counts.grade_mappings) parts.push(plural(counts.grade_mappings, 'grade mapping'));
  if (counts.calendar_events) parts.push(plural(counts.calendar_events, 'calendar event'));
  if (counts.pages) parts.push(plural(counts.pages, 'page'));
  if (counts.slides) parts.push(plural(counts.slides, 'slide deck'));
  if (counts.lexicon_terms) parts.push(plural(counts.lexicon_terms, 'lexicon term'));
  if (counts.media_files) parts.push(plural(counts.media_files, 'media file'));
  if (counts.modules) parts.push(plural(counts.modules, 'module'));
  if (counts.duplicated_templates) {
    parts.push(plural(counts.duplicated_templates, 'duplicated template'));
  }
  return parts;
}

/**
 * Overall completion as a 0-100 integer, for the single top-level bar.
 *
 * Counted phases contribute their real done/total ratio; summary phases are
 * all-or-nothing. `skipped` phases are excluded from the denominator entirely,
 * so an import of settings alone reaches 100%. A `failed` phase counts as
 * finished — the run is over for it, and the bar must not stall at 80% forever.
 */
export function overallPercent(progress: ImportProgress): number {
  let done = 0;
  let total = 0;
  for (const key of IMPORT_PHASE_ORDER) {
    const phase = progress.phases[key];
    // A phase the job predates (see `forms`) counts as skipped.
    if (!phase || phase.status === 'skipped') continue;
    total += 1;
    if (phase.status === 'done' || phase.status === 'failed') {
      done += 1;
      continue;
    }
    if (phase.status === 'running' && isCountedKey(key)) {
      const counted = phase as CountedPhaseProgress;
      if (counted.total > 0) done += Math.min(1, counted.done / counted.total);
    }
  }
  if (total === 0) return 100;
  return Math.round((done / total) * 100);
}

// ─── The audit row of a finished import ─────────────────────────────────────

/** The numeric counts an `import_finished` row carries, in this order. */
const FINISHED_COUNT_KEYS = [
  'repositories',
  'assignments',
  'quizzes',
  'forms',
  'grade_mappings',
  'calendar_events',
  'pages',
  'slides',
  'lexicon_terms',
  'media_files',
  'modules',
  'duplicated_templates',
  'content_links',
  'calendar_links',
] as const;

/** A count as stored, or 0: a non-negative whole number only. */
const countOf = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;

/**
 * The item warning an import adds when it could not put some copied modules'
 * assignments back in the source class's order (`orderImportedModuleAssignments`).
 * Everything was copied; only the order may differ. Fixed text.
 */
export const MODULE_ORDER_WARNING =
  "Some modules' assignments could not be put in the source class's order.";

/**
 * A job warning that is a note about what the importer may copy, not an item
 * that failed or was skipped while copying: shown to a non-owner of the source
 * when their selection of its API keys was dropped. Stored in the job's
 * `warnings` with the item warnings (the banner lists them together), so it is
 * told apart by this exact text.
 */
export const API_KEYS_STRIPPED_NOTE =
  'AI API keys were not copied — only an owner of the source classroom can copy its keys.';

/**
 * The note an import into a class on the Free plan adds when it copied
 * something that needs Pro to work: quizzes, forms, the Ask Moji switch turned
 * on, media files, or pages or slide decks past the Free plan's limits.
 * Everything is copied whatever the target's plan (decided for #1127); the
 * gates that decide what shows and works are unchanged, so this says what to
 * expect. Fixed text: no titles, no counts.
 */
export const FREE_PLAN_COPY_NOTE =
  'This class is on the Free plan. Everything you chose was copied, but quizzes, forms, Ask Moji ' +
  'and media files may not work without Pro, and once a class has more pages or slide decks than ' +
  "the Free plan's limits, it can only add more on Pro.";

/**
 * The note an import adds when a copied form had a peer review scoped to a
 * team tag or repository that was not copied: the copy's peer review covers
 * the whole class instead (it never names the source's tag or repository).
 * Every form was still copied, so it is a note, not an item warning. Fixed
 * text: no titles, no counts.
 */
export const FORM_SCOPE_WIDENED_NOTE =
  'Some forms had peer reviews limited to a team tag or repository that was not copied; in this ' +
  'class those peer reviews cover the whole class. Check them before you publish the forms.';

/**
 * The note an import adds when a settings group was asked for and the source
 * classroom has no settings saved: no settings were copied (its grade scales
 * and calendar events were, as asked). Nothing failed, so it is a note. Fixed
 * text.
 */
export const SOURCE_SETTINGS_MISSING_NOTE =
  'The source classroom has no settings saved, so no settings were copied.';

/**
 * The note an import adds when it copies pages but not the lexicon, from a
 * source that has terms: a term id resolves only in its own classroom, so
 * every term mark in the copied pages is dropped (the words stay). Shown in
 * the plan (the dry run, the create wizard's Review step) and kept on the
 * job. Fixed text.
 */
export const LEXICON_LEFT_NOTE =
  'The lexicon was not copied: words the copied pages marked as lexicon terms are plain text in ' +
  'this class.';

/**
 * The note an import adds when its source has file upload assignments: an
 * import copies none of them (nor a team set to hand in with), so the person
 * makes them again. In the plan and in the job's notes alike.
 */
export const FILE_UPLOADS_LEFT_NOTE =
  'File upload assignments were not copied: create them again in this class.';

/** How every note of the quizzes an import leaves behind starts (`isImportNote` tells it by that). */
export const QUIZZES_LEFT_NOTE_PREFIX = 'Quizzes not copied: ';

/**
 * The note an import adds where quiz import is offered when its selection
 * leaves some of the source's quizzes behind (`quizzesLeftBehind` in
 * `@classmoji/utils`, the rule `quizzesToImport` counts by): how many, and for
 * each cause what would bring them. A repository picked without its quizzes
 * (include them); placed in modules not copied (copy the modules); and when
 * nothing in the selection copies quizzes, every one outside the picked
 * repositories (copying the modules brings them all). Those the rest of the
 * selection would copy but did not get one reason, first: the source's
 * quizzes switch, copied with its feature and appearance settings (the web's
 * "Features & appearance", the MCP's `features`); quizzes switched off in the
 * new class; or a copy that could not be made (`quizzesLeftForCommit`). While
 * the source's switch is copied off, the other causes' advice says "also":
 * it brings nothing alone. Null when nothing is left. A note, not a skipped
 * item. Built from counts only, under the job view's 300-character cut for
 * any reachable combination.
 */
export function quizzesLeftBehindNote(
  left: {
    total: number;
    ofRepositoriesWithout: number;
    placed: number;
    inNoModule: number;
    /** Absent counts as none, as for the three after it. */
    switchedOff?: number;
    sourceSwitchOff?: boolean;
    classSwitchedOff?: number;
    notCopied?: number;
  } | null
): string | null {
  if (!left) return null;
  const switchedOff = left.switchedOff ?? 0;
  const classSwitchedOff = left.classSwitchedOff ?? 0;
  const notCopied = left.notCopied ?? 0;
  const also = left.sourceSwitchOff ? 'also ' : '';
  const outside = left.inNoModule > 0 ? left.placed + left.inNoModule : 0;
  const others = [
    left.ofRepositoriesWithout > 0
      ? `${left.ofRepositoriesWithout} on repositories picked without their quizzes ` +
        `(${also}include their quizzes)`
      : null,
    outside > 0
      ? `${outside} outside the picked repositories (${also}copy the modules)`
      : left.placed > 0
        ? `${left.placed} placed in modules (${also}copy the modules)`
        : null,
  ].filter((part): part is string => part !== null);
  const parts = [
    switchedOff > 0
      ? `${switchedOff} kept off by the source's quizzes switch (leave out its feature ` +
        'and appearance settings)'
      : left.sourceSwitchOff && others.length > 0
        ? 'quizzes are off in the source (leave out its feature and appearance settings)'
        : null,
    classSwitchedOff > 0 ? `${classSwitchedOff} because this class has quizzes switched off` : null,
    notCopied > 0 ? `${notCopied} that could not be copied` : null,
    ...others,
  ].filter((part): part is string => part !== null);
  if (switchedOff + classSwitchedOff + notCopied === 0 && others.length === 0) return null;
  const count =
    switchedOff +
    classSwitchedOff +
    notCopied +
    left.ofRepositoriesWithout +
    left.placed +
    left.inNoModule;
  return `${QUIZZES_LEFT_NOTE_PREFIX}${count} of the source's ${left.total}: ${parts.join('; ')}.`;
}

/**
 * `FREE_PLAN_COPY_NOTE` as jobs stored it before forms were copied. Notes are
 * told apart by their exact text, so a job that holds this wording keeps it as
 * a note, and it counts as the Free-plan note already being there
 * (`withImportNote`): a retry never adds the newer wording beside it.
 */
export const FREE_PLAN_COPY_NOTE_BEFORE_FORMS =
  'This class is on the Free plan. Everything you chose was copied, but quizzes, Ask Moji and ' +
  'media files may not work without Pro, and once a class has more pages or slide decks than the ' +
  "Free plan's limits, it can only add more on Pro.";

/** The wordings a note was stored under before its current one. */
const EARLIER_WORDINGS: Readonly<Record<string, readonly string[]>> = {
  [FREE_PLAN_COPY_NOTE]: [FREE_PLAN_COPY_NOTE_BEFORE_FORMS],
};

/** Every job warning that is a note (see API_KEYS_STRIPPED_NOTE), not an item warning. */
export const IMPORT_NOTES: readonly string[] = [
  API_KEYS_STRIPPED_NOTE,
  FREE_PLAN_COPY_NOTE,
  FREE_PLAN_COPY_NOTE_BEFORE_FORMS,
  FORM_SCOPE_WIDENED_NOTE,
  SOURCE_SETTINGS_MISSING_NOTE,
  LEXICON_LEFT_NOTE,
  FILE_UPLOADS_LEFT_NOTE,
];

/**
 * Whether a stored job warning is a note rather than an item that failed or
 * was skipped: one of `IMPORT_NOTES`, or a project template note
 * (`isProjectTemplateNote`) or a quizzes-left note (`quizzesLeftBehindNote`),
 * which carry names or counts and so are told apart by how they start.
 */
export const isImportNote = (warning: unknown): boolean =>
  (typeof warning === 'string' &&
    (IMPORT_NOTES.includes(warning) || warning.startsWith(QUIZZES_LEFT_NOTE_PREFIX))) ||
  isProjectTemplateNote(warning);

/**
 * `warnings` with `note` in it exactly once: kept where it is when already
 * there (a retry, or the request and the background run both deciding it),
 * under this wording or an earlier one, otherwise put first, so a list already
 * at its cap (`max`) keeps the note and drops its last item warning instead.
 */
export function withImportNote(
  warnings: readonly string[],
  note: string,
  max = Number.POSITIVE_INFINITY
): string[] {
  const wordings = [note, ...(EARLIER_WORDINGS[note] ?? [])];
  if (warnings.some(warning => wordings.includes(warning))) return [...warnings];
  return [note, ...warnings].slice(0, max);
}

/**
 * How a warning of the media phase starts: the files of the source's media
 * library the phase could not copy, a few summaries per run (one per reason),
 * about the library as a whole. The content phase's own media warnings (about
 * files its pages and decks use) start `media: ` and are never these.
 */
export const MEDIA_LIBRARY_WARNING_PREFIX = 'media library: ';

/** Whether a stored job warning is one the media phase wrote. */
export const isMediaLibraryWarning = (warning: unknown): boolean =>
  typeof warning === 'string' && warning.startsWith(MEDIA_LIBRARY_WARNING_PREFIX);

/**
 * `warnings` with the media phase's warnings replaced by this run's
 * (`details`, unprefixed): every earlier run's are removed, and this run's
 * take the place of the first of them, or go last when there were none. So a
 * retried media phase never adds to what an earlier attempt said, and the job
 * holds one run's few summaries however many times it ran. Capped at `max`,
 * like every other write of the list.
 *
 * Room is kept for the first of this run's lines even when the other warnings
 * already fill the list: they then keep `max - 1` places (the last one goes).
 * Every other phase's warning is about an item of its own; a library line is
 * the only record that files of the library were left out, and with the list
 * full, appending and cutting would drop it on every run.
 */
export function withMediaLibraryWarnings(
  warnings: readonly string[],
  details: readonly string[],
  max = Number.POSITIVE_INFINITY
): string[] {
  const next = details.map(detail => `${MEDIA_LIBRARY_WARNING_PREFIX}${detail}`);
  const first = warnings.findIndex(isMediaLibraryWarning);
  const others = warnings.filter(warning => !isMediaLibraryWarning(warning));
  if (next.length === 0) return others.slice(0, max);
  const kept = others.length >= max ? others.slice(0, Math.max(0, max - 1)) : others;
  const at = Math.min(first === -1 ? kept.length : first, kept.length);
  return [...kept.slice(0, at), ...next, ...kept.slice(at)].slice(0, max);
}

/** The coarse phase names a failure is recorded under; anything else is `start`. */
const FAILED_PHASES: readonly string[] = [
  'config',
  'repositories',
  'templates',
  'lexicon',
  'content',
  'media',
  'modules',
  'links',
];

/**
 * The `data` of the one IMPORT_JOB / UPDATE row an import writes when its job
 * reaches a final state (`event: 'import_finished'`), from the job row alone:
 *
 *   - `status`: `completed`, `partial` (completed with at least one item that
 *     failed or was skipped while copying) or `failed`. A note
 *     (`isImportNote`) alone leaves a complete import `completed`;
 *   - `source_classroom_id`, the classroom copied FROM (the row itself goes in
 *     the classroom copied into);
 *   - `counts`: what the job imported, per kind (`settings` says whether any
 *     setting was copied); `warnings`: how many warnings it collected in all,
 *     `notes` how many of those are notes;
 *   - `failed_phase`, for a failure: the coarse phase it stopped in
 *     (`ImportJob.phase`), or `start` when it stopped before any phase.
 *
 * Counts and codes only: no titles, no warning or error text. Null while the
 * job is not finished (PENDING or RUNNING), so nothing is written for it.
 */
export function importFinishedAuditData(job: {
  status: string;
  phase: string | null;
  source_classroom_id: string;
  progress: unknown;
  warnings: unknown;
}): Record<string, unknown> | null {
  if (job.status !== 'COMPLETED' && job.status !== 'FAILED') return null;
  const stored =
    typeof job.progress === 'object' && job.progress !== null
      ? ((job.progress as { counts?: unknown }).counts ?? {})
      : {};
  const raw = (typeof stored === 'object' && stored !== null ? stored : {}) as Record<
    string,
    unknown
  >;
  const counts: Record<string, number | boolean> = { settings: raw.settings === true };
  for (const key of FINISHED_COUNT_KEYS) counts[key] = countOf(raw[key]);
  const storedWarnings: unknown[] = Array.isArray(job.warnings) ? job.warnings : [];
  const warnings = storedWarnings.length;
  const notes = storedWarnings.filter(isImportNote).length;
  const failed = job.status === 'FAILED';
  return {
    event: 'import_finished',
    status: failed ? 'failed' : warnings - notes > 0 ? 'partial' : 'completed',
    source_classroom_id: job.source_classroom_id,
    counts,
    warnings,
    notes,
    ...(failed
      ? { failed_phase: job.phase && FAILED_PHASES.includes(job.phase) ? job.phase : 'start' }
      : {}),
  };
}

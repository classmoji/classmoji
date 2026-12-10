/**
 * The lines an import's plan gives for a selection that the create wizard's
 * Review step shows too: the quizzes the selection leaves behind
 * (`quizzesLeftBehind`, `quizzesLeftBehindNote`), the term marks pages copied
 * without the lexicon lose (`LEXICON_LEFT_NOTE`) and the template copies'
 * lines (`templateCopyForecast`). One function, so the dry run
 * (`classroomImport.planImport`) and the Review step cannot drift apart. The
 * general template line (`TEMPLATE_COPY_PLAN_NOTE`, what only the copy can
 * find) comes apart from the specific ones: the plan gives it, and the Review
 * step does not, since it gives a person nothing to act on.
 *
 * Pure, and safe in a client bundle (exported as
 * `@classmoji/services/import-plan-lines`): it imports only dependency-free
 * rules. The caller passes what it read: the import source as
 * `classroomCreateOptions.loadImportableClassrooms` loads it, and whether
 * quiz import is offered and the background service configured here.
 */

import { quizzesLeftBehind, type ImportQuizCountSource } from '@classmoji/utils/import-quizzes';
import {
  TEMPLATE_COPY_PLAN_NOTE,
  templateCopyForecast,
  type TemplateOrgRef,
} from '@classmoji/utils/import-templates';
import { LEXICON_LEFT_NOTE, quizzesLeftBehindNote } from './importProgress.ts';

/** A selection of an import, as the plan and the Review step read it. */
export interface ImportPlanLinesSelection {
  /** The import source; its repositories carry their template. */
  source: Omit<ImportQuizCountSource, 'repositories'> & {
    repositories?: ReadonlyArray<
      NonNullable<ImportQuizCountSource['repositories']>[number] & { template?: string | null }
    >;
    /** The source's counts: its pages and lexicon terms (absent counts as none) among them. */
    _count?: { pages?: number; lexicon_terms?: number; [kind: string]: number | undefined };
  };
  /** The picked repositories of the source, by id, in the order picked. */
  selectedModules: ReadonlyMap<string, { includeQuizzes?: boolean }>;
  /** Quiz import is offered here (the quiz runtime is configured). */
  quizzesOffered: boolean;
  /** The background service is configured here: the template copies run in it. */
  backgroundAvailable: boolean;
  /** The "features" settings group, which copies the source's quizzes switch. */
  featuresSelected: boolean;
  /** The Modules switch as chosen. */
  modulesSelected: boolean;
  /** The template copies switch. */
  duplicateTemplates: boolean;
  /** The Pages switch, after the check that the source can be read. */
  pagesSelected: boolean;
  /** The Lexicon switch. */
  lexiconSelected: boolean;
  /** The source's organization (provider and login), when it has one. */
  sourceOrg: TemplateOrgRef | null;
  /** The new classroom's organization: where the template copies go. */
  targetOrg: TemplateOrgRef & { login: string };
}

/**
 * Whether an import says `LEXICON_LEFT_NOTE`: it copies pages (switched on,
 * the background available, the source has some) without the lexicon, from a
 * source that has terms. The one rule the plan (`importPlanLines`) and the
 * commit (`classroomImport.run`) read.
 */
export function lexiconLeftNoteDue(selection: {
  backgroundAvailable: boolean;
  pagesSelected: boolean;
  lexiconSelected: boolean;
  sourcePages: number;
  sourceTerms: number;
}): boolean {
  return (
    selection.backgroundAvailable &&
    selection.pagesSelected &&
    selection.sourcePages > 0 &&
    !selection.lexiconSelected &&
    selection.sourceTerms > 0
  );
}

/**
 * The quizzes-left note (none for a selection that asks for no coursework, or
 * where quiz import is not offered); the lexicon note (`lexiconLeftNoteDue`);
 * and, where the template copies run
 * (switched on, a repository of the source picked, the background
 * available): the general line when at least one template is read through an
 * installation (`templateNote`), and the warning of each template none reads
 * (`templateLines`). The plan gives them in this order.
 */
export function importPlanLines(selection: ImportPlanLinesSelection): {
  quizzesLeft: string | null;
  lexiconLeft: string | null;
  templateNote: string | null;
  templateLines: string[];
} {
  const { source, selectedModules } = selection;
  const picked = (source.repositories ?? []).filter(r => selectedModules.has(r.id));
  // In the order picked, as the copy reads its rows.
  const order = [...selectedModules.keys()];
  picked.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const templatesCopied =
    selection.backgroundAvailable && selection.duplicateTemplates && picked.length > 0;
  const forecast = templatesCopied
    ? templateCopyForecast({
        rows: picked.map(r => ({ template: r.template ?? null })),
        sourceOrg: selection.sourceOrg,
        targetOrg: selection.targetOrg,
      })
    : { warnings: [], readable: 0 };
  return {
    quizzesLeft: quizzesLeftBehindNote(
      quizzesLeftBehind({
        source,
        selectedModules,
        quizzesOffered: selection.quizzesOffered,
        modulesSelected: selection.modulesSelected,
        featuresSelected: selection.featuresSelected,
      })
    ),
    lexiconLeft: lexiconLeftNoteDue({
      backgroundAvailable: selection.backgroundAvailable,
      pagesSelected: selection.pagesSelected,
      lexiconSelected: selection.lexiconSelected,
      sourcePages: source._count?.pages ?? 0,
      sourceTerms: source._count?.lexicon_terms ?? 0,
    })
      ? LEXICON_LEFT_NOTE
      : null,
    templateNote: forecast.readable > 0 ? TEMPLATE_COPY_PLAN_NOTE : null,
    templateLines: forecast.warnings,
  };
}

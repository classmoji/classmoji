/**
 * The lines an import's plan gives for a selection that the create wizard's
 * Review step shows too: the quizzes the selection leaves behind
 * (`quizzesLeftBehind`, `quizzesLeftBehindNote`) and the template copies'
 * lines (`templateCopyPlanLines`). One function, so the dry run
 * (`classroomImport.planImport`) and the Review step cannot drift apart.
 *
 * Pure, and safe in a client bundle (exported as
 * `@classmoji/services/import-plan-lines`): it imports only dependency-free
 * rules. The caller passes what it read: the import source as
 * `classroomCreateOptions.loadImportableClassrooms` loads it, and whether
 * quiz import is offered and the background service configured here.
 */

import {
  quizzesLeftBehind,
  templateCopyPlanLines,
  type ImportQuizCountSource,
  type TemplateOrgRef,
} from '@classmoji/utils';
import { quizzesLeftBehindNote } from './importProgress.ts';

/** A selection of an import, as the plan and the Review step read it. */
export interface ImportPlanLinesSelection {
  /** The import source; its repositories carry their template. */
  source: Omit<ImportQuizCountSource, 'repositories'> & {
    repositories?: ReadonlyArray<
      NonNullable<ImportQuizCountSource['repositories']>[number] & { template?: string | null }
    >;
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
  /** The source's organization (provider and login), when it has one. */
  sourceOrg: TemplateOrgRef | null;
  /** The new classroom's organization: where the template copies go. */
  targetOrg: TemplateOrgRef & { login: string };
}

/**
 * The quizzes-left note (none for a selection that asks for no coursework, or
 * where quiz import is not offered) and the template copies' lines (none
 * unless the copies run: switched on, a repository of the source picked, the
 * background available), in the order the plan gives them.
 */
export function importPlanLines(selection: ImportPlanLinesSelection): {
  quizzesLeft: string | null;
  templateLines: string[];
} {
  const { source, selectedModules } = selection;
  const picked = (source.repositories ?? []).filter(r => selectedModules.has(r.id));
  // In the order picked, as the copy reads its rows.
  const order = [...selectedModules.keys()];
  picked.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const templatesCopied =
    selection.backgroundAvailable && selection.duplicateTemplates && picked.length > 0;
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
    templateLines: templatesCopied
      ? templateCopyPlanLines({
          rows: picked.map(r => ({ template: r.template ?? null })),
          sourceOrg: selection.sourceOrg,
          targetOrg: selection.targetOrg,
        })
      : [],
  };
}

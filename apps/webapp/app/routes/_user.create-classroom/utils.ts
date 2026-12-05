import { importBringsQuiz } from '@classmoji/utils';
import type { ImportableClassroom, ModuleConfig } from './types';

export const slugify = (str: string) => {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
};

// Typing-safe form of `slugify`, for the field the user edits character by
// character. It lowercases and converts invalid characters but leaves dashes
// where they are: trimming edge dashes on every keystroke deletes the dash the
// moment it is typed, so a hyphenated slug can never be entered by hand.
// `slugify` runs on blur to settle the final value.
export const slugifyInput = (str: string) => str.toLowerCase().replace(/[^a-z0-9-]+/g, '-');

export const STEPS = [{ title: 'Basic Info' }, { title: 'Import' }, { title: 'Review' }];

/**
 * The quiz count the import and review steps show: what the server copies.
 *
 * None unless quiz import is offered (the server clears every repository's
 * quizzes otherwise), the new class will have quizzes on (the server decides
 * after the settings copy: the "features" group copies the source's switch,
 * and without it the new class keeps the default, on), and something copies
 * quizzes: a repository picked with its quizzes, or the modules. Then every source quiz comes except those of a
 * repository picked without its quizzes (`importBringsQuiz`, the rule both
 * server copiers share):
 *   - a repository picked with its quizzes: all of them (its copy brings them);
 *   - a repository not picked: its quizzes in no module, and with the modules
 *     its placed ones too (each without a repository);
 *   - no repository: the quizzes in no module, and with the modules the
 *     placed ones.
 */
export const quizzesToImport = ({
  source,
  selectedModules,
  quizzesOffered,
  modulesSelected,
  featuresSelected,
}: {
  source: ImportableClassroom | null | undefined;
  selectedModules: ReadonlyMap<string, ModuleConfig>;
  quizzesOffered: boolean;
  modulesSelected: boolean;
  /** The "features" settings group, which copies the source's quizzes switch. */
  featuresSelected: boolean;
}): number => {
  if (!source || !quizzesOffered) return 0;
  if (featuresSelected && source.quizzes_enabled === false) return 0;
  const repositories = source.repositories ?? [];
  const anyWithQuizzes = repositories.some(r => selectedModules.get(r.id)?.includeQuizzes);
  if (!anyWithQuizzes && !modulesSelected) return 0;
  // Picked without its quizzes: the server's `includeQuizzes !== true`.
  const declined = new Set(
    repositories
      .filter(r => selectedModules.has(r.id) && selectedModules.get(r.id)?.includeQuizzes !== true)
      .map(r => r.id)
  );
  let total = 0;
  for (const repository of repositories) {
    if (!importBringsQuiz(repository.id, declined)) continue;
    const all = repository._count?.quizzes ?? 0;
    if (selectedModules.get(repository.id)?.includeQuizzes) {
      total += all;
      continue;
    }
    const inNoModule = repository.quizzes_in_no_module ?? 0;
    total += inNoModule + (modulesSelected ? Math.max(all - inNoModule, 0) : 0);
  }
  total += source.quizzes_in_no_module ?? 0;
  if (modulesSelected) total += source.placed_quizzes_without_repository ?? 0;
  return total;
};

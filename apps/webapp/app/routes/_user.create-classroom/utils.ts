import type { ClassroomModule, ModuleConfig } from './types';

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
 * The quiz count the import and review steps show: the picked repositories'
 * quizzes (those picked with their quizzes), plus the source's quizzes with
 * no assignment and no repository whenever quizzes will be copied, as the
 * server decides it: quiz import offered, and a repository picked with its
 * quizzes or the modules selected.
 */
export const quizzesToImport = ({
  repositories,
  selectedModules,
  quizzesInNoModule,
  quizzesOffered,
  modulesSelected,
}: {
  repositories: readonly ClassroomModule[];
  selectedModules: ReadonlyMap<string, ModuleConfig>;
  quizzesInNoModule: number;
  quizzesOffered: boolean;
  modulesSelected: boolean;
}): number => {
  let total = 0;
  let anyWithQuizzes = false;
  for (const repository of repositories) {
    if (selectedModules.get(repository.id)?.includeQuizzes) {
      anyWithQuizzes = true;
      total += repository._count?.quizzes || 0;
    }
  }
  if (quizzesOffered && (anyWithQuizzes || modulesSelected)) total += quizzesInNoModule;
  return total;
};

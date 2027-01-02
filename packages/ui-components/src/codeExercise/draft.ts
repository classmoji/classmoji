import { codeExerciseCanStart } from '@classmoji/utils/code-exercise';
import type {
  MojishellAuthoring,
  MojishellExercise,
  MojishellFileChange,
  MojishellResult,
} from '@classmoji/ui-components/mojishell';

/**
 * The edit dialog's steps over an exercise, as plain functions over
 * Mojishell's authoring helpers. The author's code lives in a sandbox while
 * they type; `withFiles` brings it back into the exercise.
 */

/**
 * The exercise as the author's sandbox gets it: under an id of its own (so no
 * reader's saved code meets it), with every file open to edit. The seed of a
 * SQL exercise is the exception: no sandbox may change it, so it stays
 * read-only and the dialog has a field for it.
 */
export function authorCopy(exercise: MojishellExercise, id: string): MojishellExercise {
  const paths = exercise.files.map(file => file.path);
  const first = exercise.tabOrder ?? [];
  return {
    ...exercise,
    id,
    files: exercise.files.map(({ path, content }) => ({
      path,
      content,
      role: path === exercise.seed ? 'read-only' : 'starter',
    })),
    tabOrder: [...first, ...paths.filter(path => !first.includes(path))],
  };
}

/** The files that can be the one that runs, and the one that is. */
export const runnable = (exercise: MojishellExercise): string[] =>
  exercise.files
    .map(file => file.path)
    .filter(path => path === exercise.entry || codeExerciseCanStart(exercise, path));

const extension = (path: string) => path.slice(path.lastIndexOf('.') + 1).toLowerCase();

/**
 * A stored exercise whose one fault is that the file it runs is not there,
 * with another in its place for the author to check: the first of its kind, or
 * none where no file can run and for a web page, which starts from its
 * index.html. Null for any other.
 */
export function mendEntry(authoring: MojishellAuthoring, input: unknown): MojishellExercise | null {
  const { entry, ...rest } = (input ?? {}) as Partial<MojishellExercise>;
  if (typeof entry !== 'string') return null;
  const result = authoring.normaliseExercise(rest);
  if (!result.ok) return null;
  const { exercise } = result;
  if (exercise.files.some(({ path }) => path === entry)) return null;
  if (exercise.files.some(({ path }) => path === 'index.html')) return exercise;
  const paths = runnable(exercise);
  const instead = paths.find(path => extension(path) === extension(entry)) ?? paths[0];
  return instead === undefined ? exercise : { ...exercise, entry: instead };
}

/** `exercise` with the text the author has typed. */
export function withFiles(
  authoring: MojishellAuthoring,
  exercise: MojishellExercise,
  typed: Record<string, string>
): MojishellResult {
  const changes: MojishellFileChange[] = exercise.files
    .filter(file => Object.hasOwn(typed, file.path) && typed[file.path] !== file.content)
    .map(file => ({ type: 'change', path: file.path, content: typed[file.path] }));
  if (changes.length === 0) return { ok: true, exercise };
  return authoring.editExercise(exercise, { files: changes });
}

const withoutRevision = (exercise: MojishellExercise) => {
  const { revision: _revision, ...rest } = exercise;
  return JSON.stringify(rest);
};

/** Whether two versions of an exercise differ in anything but their number. */
export const differs = (a: MojishellExercise, b: MojishellExercise): boolean =>
  withoutRevision(a) !== withoutRevision(b);

/** The revision number in a stored exercise; 0 when it has none. */
export function revisionOf(json: string): number {
  try {
    const { revision } = JSON.parse(json) as { revision?: unknown };
    return typeof revision === 'number' && Number.isInteger(revision) ? revision : 0;
  } catch {
    return 0;
  }
}

/**
 * What a save stores: one revision on, however many steps the edit took. `over`
 * is what it replaces, which another author may have saved since `stored` was
 * opened: no two versions share a number, since a reader's sandbox goes by it.
 */
export const nextRevision = (
  stored: MojishellExercise,
  edited: MojishellExercise,
  over = ''
): MojishellExercise => ({
  ...edited,
  revision: Math.max(stored.revision, revisionOf(over)) + 1,
});

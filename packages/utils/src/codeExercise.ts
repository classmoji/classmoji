/**
 * `@classmoji/utils/code-exercise` — a code exercise as Classmoji stores it:
 * one JSON string in Mojishell's exercise format (a page block's `exercise`
 * prop, a script tag in a slide).
 *
 * This is the little that servers and read-only views need, without Mojishell,
 * which only browsers load: the title and code to show and index, and a check
 * of the outer shape. Whether an exercise really runs is decided by Mojishell
 * in the browser, in the edit dialog and before each run.
 *
 * Pure: no imports, safe in a browser.
 */

export const CODE_EXERCISE_FORMAT = 'mojishell.exercise';

/** What an exercise with no title of its own is called. */
export const CODE_EXERCISE_FALLBACK_TITLE = 'Code exercise';

/** The most one exercise may hold; Mojishell's format allows no more. */
export const CODE_EXERCISE_MAX_BYTES = 1024 * 1024;
export const CODE_EXERCISE_MAX_FILES = 200;

export interface CodeExerciseFile {
  path: string;
  content: string;
}

/** What a read-only view shows of an exercise. */
export interface CodeExerciseView {
  title: string;
  instructions: string;
  /** The files a student sees, in tab order. Files marked hidden are left out. */
  files: CodeExerciseFile[];
}

type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

function parse(json: unknown): Obj | null {
  if (typeof json !== 'string' || !json.trim()) return null;
  try {
    const value: unknown = JSON.parse(json);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** The title and code of a stored exercise, or null when it cannot be read. */
export function readCodeExercise(json: unknown): CodeExerciseView | null {
  const exercise = parse(json);
  if (!exercise || !Array.isArray(exercise.files)) return null;

  const files = exercise.files
    .filter(isObject)
    .filter(file => typeof file.path === 'string' && typeof file.content === 'string')
    .filter(file => file.role !== 'hidden')
    .map(file => ({ path: textOf(file.path), content: textOf(file.content) }));
  const tabs = Array.isArray(exercise.tabOrder) ? exercise.tabOrder : [exercise.entry];
  const place = (path: string) => {
    const at = tabs.indexOf(path);
    return at === -1 ? tabs.length : at;
  };
  files.sort((a, b) => place(a.path) - place(b.path));

  return {
    title: textOf(exercise.title).trim() || CODE_EXERCISE_FALLBACK_TITLE,
    instructions: textOf(exercise.instructions).trim(),
    files,
  };
}

/** The words of an exercise for search: its title, instructions and shown code. */
export function codeExerciseText(json: unknown): string {
  const view = readCodeExercise(json);
  if (!view) return '';
  return [view.title, view.instructions, ...view.files.map(file => file.content.trim())]
    .filter(Boolean)
    .join('\n');
}

/**
 * What is wrong with an exercise's outer shape, as a sentence, or null: it is
 * JSON of this format, names a language, has files with a path and text, and is
 * within the size limits. Not a full check (see above).
 */
export function codeExerciseProblem(json: unknown): string | null {
  if (typeof json !== 'string') return 'the exercise must be JSON text';
  if (json.length > CODE_EXERCISE_MAX_BYTES) return 'the exercise is larger than 1 MB';
  const exercise = parse(json);
  if (!exercise) return 'the exercise is not a JSON object';
  if (exercise.format !== CODE_EXERCISE_FORMAT) {
    return `the exercise's format must be "${CODE_EXERCISE_FORMAT}"`;
  }
  if (!Number.isInteger(exercise.formatVersion)) {
    return 'the exercise has no formatVersion number';
  }
  if (!textOf(exercise.language).trim()) return 'the exercise has no language';
  const { files } = exercise;
  if (!Array.isArray(files) || files.length === 0) return 'the exercise has no files';
  if (files.length > CODE_EXERCISE_MAX_FILES) {
    return `the exercise has more than ${CODE_EXERCISE_MAX_FILES} files`;
  }
  const bad = files.some(
    file => !isObject(file) || !textOf(file.path) || typeof file.content !== 'string'
  );
  return bad ? 'every file of the exercise needs a path and content' : null;
}

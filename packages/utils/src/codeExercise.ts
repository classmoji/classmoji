/**
 * `@classmoji/utils/code-exercise` — a code exercise as Classmoji stores it:
 * one JSON string in Mojishell's exercise format (a page block's `exercise`
 * prop, a script tag in a slide).
 *
 * This is the little that read-only views and search need, without Mojishell:
 * the title and code to show and index, and the words for one that cannot
 * run. Whether an exercise is valid is Mojishell's to say: in a browser
 * through `@classmoji/ui-components/mojishell`, on a server through
 * `@classmoji/services/code-exercise-check`.
 *
 * Pure: no imports, safe in a browser.
 */

export const CODE_EXERCISE_FORMAT = 'mojishell.exercise';

/** What an exercise with no title of its own is called. */
export const CODE_EXERCISE_FALLBACK_TITLE = 'Code exercise';

/** The most one exercise may hold; Mojishell's format allows no more. */
export const CODE_EXERCISE_MAX_BYTES = 1024 * 1024;
export const CODE_EXERCISE_MAX_FILES = 200;

/** What stands in the place of an exercise that cannot be read at all. */
export const CODE_EXERCISE_UNREADABLE = 'This exercise can’t be shown.';

/**
 * What a reader is told where a stored exercise cannot run: Mojishell's own
 * words (its react package's messages and its runner), for a render that runs
 * nothing. A test holds the two together.
 */
export const CODE_EXERCISE_WORDS = {
  invalid: 'This exercise cannot be shown. Something in how it was written is not valid.',
  newer: 'This exercise needs a newer version of this page. Reload the page to run it.',
  language: (language: string) =>
    `Running ${language} is not available in this build of the runner.`,
} as const;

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
  /** Why it cannot run, in a stand-in made by `codeExerciseNotice`. */
  notice?: string;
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

/** The format of `codeExerciseNotice`'s stand-in; never stored. */
const NOTICE_FORMAT = 'classmoji.exercise-notice';

/**
 * A stand-in for an exercise that cannot run, for a render: its title and
 * instructions with `notice`, and its code when readers still see that.
 */
export function codeExerciseNotice(json: string, notice: string, withCode: boolean): string {
  const { title, instructions, files, tabOrder, entry } = parse(json) ?? {};
  return JSON.stringify({
    format: NOTICE_FORMAT,
    title,
    instructions,
    notice,
    files: withCode && Array.isArray(files) ? files : [],
    tabOrder,
    entry,
  });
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
    ...(exercise.format === NOTICE_FORMAT && { notice: textOf(exercise.notice) }),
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
 * Whether slide html is worth parsing for exercises: html can spell a name in
 * any case and with character references, so only the parsed html decides.
 */
export const mayHoldCodeExercise = (html: string | null | undefined): html is string =>
  !!html && /mojishell|&/i.test(html);

/** What decides which file of an exercise runs. */
export interface StartableExercise {
  files: ReadonlyArray<{ path: string }>;
  /** 'python' or 'sql'; any other runs scripts. */
  language?: unknown;
  /** Set for a web page, React included. */
  template?: unknown;
  entry?: string;
  /** The file that makes a SQL exercise's tables. */
  seed?: string;
}

const SCRIPT = /\.[cm]?[jt]sx?$/i;

/** Per language: the files that can run, and those tried when no entry is named. */
const RUNS: Record<string, { can: RegExp; first: string[]; needs: string }> = {
  python: {
    can: /\.py$/i,
    first: ['main.py'],
    needs: 'A Python exercise needs a .py file as the file that runs.',
  },
  sql: {
    can: /\.sql$/i,
    first: ['query.sql', 'main.sql'],
    needs: 'A SQL exercise needs a .sql file of queries, not its tables, as the file that runs.',
  },
};
const PAGE_NEEDS = 'A web page needs a file named “index.html”, or a script as the file that runs.';
const SCRIPT_NEEDS =
  'A JavaScript exercise needs a script, such as index.js, as the file that runs.';
const PAGE_FIRST = /^(src\/index|index|main)\.[jt]s$/;
const REACT_FIRST = /^(src\/)?App\.([jt]sx|js)$/;

const runsOf = ({ language }: StartableExercise) =>
  typeof language === 'string' && Object.hasOwn(RUNS, language) ? RUNS[language] : undefined;

/** Whether `path` can be the file that runs; a SQL exercise's tables never are. */
export const codeExerciseCanStart = (exercise: StartableExercise, path: string): boolean =>
  path !== exercise.seed && (runsOf(exercise)?.can ?? SCRIPT).test(path);

/**
 * What an exercise with no file its runner can start needs, as a sentence for
 * its author, or null. Mojishell's own validator leaves this to the run.
 */
export function codeExerciseStartProblem(exercise: StartableExercise): string | null {
  const { files, entry, template } = exercise;
  const paths = files.map(file => file.path);
  const can = (path: string | undefined) =>
    path !== undefined && codeExerciseCanStart(exercise, path);
  if (template !== undefined) {
    if (paths.includes('index.html')) return null;
    const react = template === 'react' || template === 'react-ts';
    const usual = (path: string) => PAGE_FIRST.test(path) || (react && REACT_FIRST.test(path));
    return (entry === undefined ? paths.some(usual) : can(entry)) ? null : PAGE_NEEDS;
  }
  const runs = runsOf(exercise);
  if (!runs) return (entry === undefined ? paths.some(can) : can(entry)) ? null : SCRIPT_NEEDS;
  // With no entry the runner takes one of these names, else the first file.
  const started = entry ?? runs.first.find(path => paths.includes(path)) ?? paths[0];
  return can(started) ? null : runs.needs;
}

/** The block type of a code exercise on a page; its one prop is `exercise`. */
export const CODE_EXERCISE_BLOCK = 'codeExercise';

/** One code exercise block of a page: its block id and its stored exercise. */
export interface PageCodeExercise {
  blockId: string | null;
  /** '' while the block has none. */
  exercise: unknown;
}

/** The code exercise blocks of a page, nested ones included, in order. */
export function pageCodeExercises(
  blocks: unknown,
  out: PageCodeExercise[] = []
): PageCodeExercise[] {
  if (!Array.isArray(blocks)) return out;
  for (const block of blocks) {
    if (!isObject(block)) continue;
    if (block.type === CODE_EXERCISE_BLOCK) {
      const props = isObject(block.props) ? block.props : {};
      out.push({
        blockId: typeof block.id === 'string' ? block.id : null,
        exercise: props.exercise ?? '',
      });
    }
    pageCodeExercises(block.children, out);
  }
  return out;
}

/**
 * What is wrong with an exercise's outer shape, as a sentence, or null: it is
 * JSON of this format, names a language, has files with a path and text, and is
 * within the size limits. Not a full check: it is for the live editing server,
 * whose image does not hold Mojishell.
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
  if (isObject(files)) return "the exercise's files must be a list, not an object";
  if (!Array.isArray(files) || files.length === 0) return 'the exercise has no files';
  if (files.length > CODE_EXERCISE_MAX_FILES) {
    return `the exercise has more than ${CODE_EXERCISE_MAX_FILES} files`;
  }
  const bad = files.some(
    file => !isObject(file) || !textOf(file.path) || typeof file.content !== 'string'
  );
  return bad ? 'every file of the exercise needs a path and content' : null;
}

/**
 * `@classmoji/services/code-exercise-check` — a code exercise built and judged
 * by Mojishell's own rules, for every server path that can store or draw one:
 * the page and deck tools of the MCP, the pages and slides editors' saves, and
 * the render views.
 *
 * The one server module that imports Mojishell, and only its contract package
 * (`@mojishell/contract/authoring`: no browser code, no dependencies). Import
 * it by this path, never through the package's index: the images of the
 * webapp, hook-station, collab and the workers do not hold the package.
 */

import { isDeepStrictEqual } from 'node:util';
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import {
  createExercise,
  editExercise,
  normaliseExercise,
  STARTER_KINDS,
  type ExerciseEdit,
  type ExerciseProblem,
  type FileChange,
  type StarterKind,
} from '@mojishell/contract/authoring';
import type { Exercise, ExerciseFile, FileRole } from '@mojishell/contract';
import {
  CODE_EXERCISE_BLOCK,
  CODE_EXERCISE_FORMAT,
  CODE_EXERCISE_MAX_BYTES,
  CODE_EXERCISE_UNREADABLE,
  CODE_EXERCISE_WORDS,
  codeExerciseCanStart,
  codeExerciseNotice,
  codeExerciseStartProblem,
  mayHoldCodeExercise,
} from '@classmoji/utils/code-exercise';

/** The starters a new exercise can be made from, in menu order. */
export const CODE_EXERCISE_STARTERS: readonly StarterKind[] = STARTER_KINDS;

/** An exercise a caller gave cannot be stored; the message says how to fix it. */
export class CodeExerciseError extends Error {
  code = 'INVALID_EXERCISE' as const;

  constructor(message: string) {
    super(message);
    this.name = 'CodeExerciseError';
  }
}

type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const sentences = (problems: ExerciseProblem[]): string =>
  problems
    .slice(0, 5)
    .map(problem => problem.message)
    .join(' ');

/** Each starter as Mojishell makes it. */
const starters = STARTER_KINDS.map(kind => {
  const made = createExercise(kind);
  if (!made.ok) throw new Error(`Mojishell refused its own starter: ${kind}`);
  return made.exercise;
});

/** The languages the runner runs, each with the runtime its starters name. */
const RUNTIMES = new Map(starters.map(({ language, runtime }) => [language, runtime]));
const LANGUAGES = [...RUNTIMES.keys()].sort();
/** The one format version this Mojishell reads. */
const VERSION = starters[0].formatVersion;

// ─── Judging a stored exercise ───────────────────────────────────────────────

export interface CodeExerciseFault {
  /** What is wrong, for whoever can fix it. */
  problem: string;
  /** What a reader is told in its place, or when they run it. */
  shown: string;
  /** Whether a reader still sees the code. */
  codeShown: boolean;
}

function judge(value: unknown): { exercise: Exercise } | { fault: CodeExerciseFault } {
  const result = normaliseExercise(value);
  if (!result.ok) {
    const newer = result.problems.some(problem => problem.code === 'newer-version');
    const { format, formatVersion } = isObject(value) ? value : ({} as Obj);
    const versioned = format === CODE_EXERCISE_FORMAT && formatVersion !== VERSION;
    return {
      fault: {
        problem: versioned
          ? `formatVersion must be ${VERSION}` +
            (newer ? `; ${formatVersion} is from a newer version of Mojishell.` : '.')
          : sentences(result.problems),
        shown: newer ? CODE_EXERCISE_WORDS.newer : CODE_EXERCISE_WORDS.invalid,
        codeShown: newer,
      },
    };
  }
  const { exercise } = result;
  if (!RUNTIMES.has(exercise.language)) {
    return {
      fault: {
        problem:
          `The language “${exercise.language}” cannot be run. ` +
          `The languages are ${LANGUAGES.join(', ')}.`,
        shown: CODE_EXERCISE_WORDS.language(exercise.language),
        codeShown: true,
      },
    };
  }
  // Mojishell's validator leaves this one to the run.
  const problem = codeExerciseStartProblem(exercise);
  if (problem) {
    return { fault: { problem, shown: 'This exercise has no file to run.', codeShown: true } };
  }
  return { exercise };
}

/** What is wrong with a stored exercise, or null when a reader can run it. */
export function codeExerciseFault(json: unknown): CodeExerciseFault | null {
  const unreadable = (problem: string): CodeExerciseFault => ({
    problem,
    shown: CODE_EXERCISE_UNREADABLE,
    codeShown: false,
  });
  if (typeof json !== 'string') return unreadable('The exercise must be JSON text.');
  if (!json.trim()) return unreadable('There is no exercise in the block yet.');
  if (json.length > CODE_EXERCISE_MAX_BYTES) return unreadable('The exercise is over 1 MB.');
  const value = parseJson(json);
  if (!isObject(value)) return unreadable('The exercise is not a JSON object.');
  const found = judge(value);
  return 'fault' in found ? found.fault : null;
}

/**
 * A stored exercise for a view that runs nothing: itself, or, when a reader
 * could not run it, what they are told in its place.
 */
export function codeExerciseForRender(json: string): string {
  const fault = codeExerciseFault(json);
  return fault && isObject(parseJson(json))
    ? codeExerciseNotice(json, fault.shown, fault.codeShown)
    : json;
}

/** A page's blocks for a view that runs nothing (`codeExerciseForRender`). */
export function pageCodeExercisesForRender(blocks: unknown): unknown {
  if (!Array.isArray(blocks)) return blocks;
  return blocks.map(block => {
    if (!isObject(block)) return block;
    const { type, props, children } = block;
    const exercise =
      type === CODE_EXERCISE_BLOCK && isObject(props) && typeof props.exercise === 'string'
        ? { props: { ...props, exercise: codeExerciseForRender(props.exercise) } }
        : {};
    const nested = Array.isArray(children)
      ? { children: pageCodeExercisesForRender(children) }
      : {};
    return { ...block, ...exercise, ...nested };
  });
}

// ─── Building one from what a client sent ────────────────────────────────────

const SHAPE =
  'Give an exercise as { starter, title, files: [{ path, content }], entry? } with starter one ' +
  `of ${STARTER_KINDS.join(', ')}, or as a whole exercise in Mojishell's format.`;

const SHORT_FIELDS = [
  'starter',
  'title',
  'instructions',
  'files',
  'entry',
  'layout',
  'packages',
] as const;
type Short = Partial<Record<(typeof SHORT_FIELDS)[number], unknown>>;

interface GivenFile {
  path: string;
  content: string;
  role?: FileRole;
}

/** The files a client sent, as a list; anything else is named in words. */
function givenFiles(files: unknown, shape: string): Obj[] {
  if (!Array.isArray(files)) {
    throw new CodeExerciseError(
      `files must be a list of ${shape}${isObject(files) ? ', not an object keyed by file name' : ''}.`
    );
  }
  if (files.length === 0) throw new CodeExerciseError('An exercise needs at least one file.');
  files.forEach((file, i) => {
    if (!isObject(file) || typeof file.path !== 'string' || typeof file.content !== 'string') {
      throw new CodeExerciseError(`files[${i}] must be ${shape}, both text.`);
    }
  });
  return files as Obj[];
}

const extension = (path: string) => path.slice(path.lastIndexOf('.') + 1).toLowerCase();

/** The file to run where `ran` is not there: the first of its kind that can, else any that can. */
function runsInstead(
  exercise: Exercise,
  files: ReadonlyArray<{ path: string }>,
  ran: string
): string | null {
  const can = files.map(file => file.path).filter(path => codeExerciseCanStart(exercise, path));
  return can.find(path => extension(path) === extension(ran)) ?? can[0] ?? null;
}

/** The changes that leave `exercise` with exactly `files`, and the fields that follow them. */
function fileEdit(exercise: Exercise, files: GivenFile[], entry: string | undefined): ExerciseEdit {
  const given = new Set(files.map(file => file.path));
  const had = new Set(exercise.files.map(file => file.path));
  if (given.size < files.length) {
    const twice = files.find((file, i) => files.findIndex(f => f.path === file.path) !== i);
    throw new CodeExerciseError(`There is already a file named “${twice?.path}”.`);
  }
  const changes: FileChange[] = [
    ...exercise.files
      .filter(file => !given.has(file.path))
      .map(file => ({ type: 'remove' as const, path: file.path })),
    ...files.map(file => ({ type: had.has(file.path) ? 'change' : 'add', ...file }) as FileChange),
  ];
  const edit: ExerciseEdit = { files: changes };

  // The file that runs: the one named, else the one that ran, else the first
  // of its kind. With none, the check of the result says what it needs.
  const ran = exercise.entry;
  const kept =
    ran === undefined
      ? exercise.template !== undefined || !codeExerciseStartProblem({ ...exercise, files })
      : given.has(ran);
  if (entry === undefined && !kept) edit.entry = runsInstead(exercise, files, ran ?? '');
  if (exercise.seed && !given.has(exercise.seed)) {
    if (files.length > 1) {
      throw new CodeExerciseError(
        `A SQL exercise's tables go in a file named “${exercise.seed}”; the other files are queries.`
      );
    }
    edit.seed = null;
  }
  const roles = new Map(exercise.files.map(file => [file.path, file.role]));
  const tabs = files
    .filter(file => (file.role ?? roles.get(file.path)) !== 'hidden')
    .map(file => file.path);
  edit.tabOrder = tabs.length > 1 ? tabs : null;
  return edit;
}

/** `from` with the short form's fields applied, at revision `revision`. */
function applyShort(from: Exercise, short: Short, revision: number): Exercise {
  const unknown = Object.keys(short).filter(
    key => !(SHORT_FIELDS as readonly string[]).includes(key)
  );
  if (unknown.length > 0) {
    throw new CodeExerciseError(
      `“${unknown[0]}” is not something this form can set. Its fields are ${SHORT_FIELDS.join(', ')}.`
    );
  }
  const edit: ExerciseEdit = {};
  if (short.files !== undefined) {
    const files = givenFiles(short.files, '{ path, content }').map((file, i) => {
      const extra = Object.keys(file).find(key => !['path', 'content', 'role'].includes(key));
      if (extra) {
        throw new CodeExerciseError(
          `files[${i}] has “${extra}”: a file has path, content and, if wanted, role.`
        );
      }
      return file as unknown as GivenFile;
    });
    Object.assign(edit, fileEdit(from, files, short.entry as string | undefined));
  }
  if (short.title !== undefined) edit.title = short.title as string;
  if (short.instructions !== undefined) edit.instructions = short.instructions as string;
  if (short.entry !== undefined) edit.entry = short.entry as string;
  if (short.packages !== undefined) edit.packages = short.packages as ExerciseEdit['packages'];
  if (short.layout !== undefined) {
    edit.display = { layout: (short.layout || null) as never };
  }
  const edited = editExercise(from, edit);
  if (!edited.ok) throw new CodeExerciseError(sentences(edited.problems));
  return { ...edited.exercise, revision };
}

/** The stored exercise an edit starts from; a file that runs but is not there is let go. */
function editable(json: string): Exercise {
  const raw = parseJson(json);
  if (!isObject(raw)) {
    throw new CodeExerciseError(`The exercise stored now cannot be read: replace it. ${SHAPE}`);
  }
  const files = Array.isArray(raw.files) ? (raw.files as ExerciseFile[]) : [];
  const missing = raw.entry !== undefined && !files.some(file => file?.path === raw.entry);
  const { entry, ...rest } = raw;
  const found = normaliseExercise(missing ? rest : raw);
  if (!found.ok) {
    throw new CodeExerciseError(
      `The exercise stored now is not valid: replace it. ${sentences(found.problems)}`
    );
  }
  // A web page starts from its index.html.
  if (!missing || files.some(file => file.path === 'index.html')) return found.exercise;
  const instead = runsInstead(found.exercise, files, String(entry));
  return instead === null ? found.exercise : { ...found.exercise, entry: instead };
}

/** A whole exercise with the fields a client may leave out filled in. */
function fillIn(raw: Obj): Obj {
  const { format = CODE_EXERCISE_FORMAT, formatVersion = 1, language } = raw;
  if (format !== CODE_EXERCISE_FORMAT) {
    throw new CodeExerciseError(`format must be “${CODE_EXERCISE_FORMAT}”. ${SHAPE}`);
  }
  const runtime = typeof language === 'string' ? RUNTIMES.get(language) : undefined;
  if (runtime === undefined && formatVersion === 1) {
    throw new CodeExerciseError(
      typeof language === 'string'
        ? `The language “${language}” cannot be run. The languages are ${LANGUAGES.join(', ')}.`
        : `The exercise has no language: one of ${LANGUAGES.join(', ')}. ${SHAPE}`
    );
  }
  const files = givenFiles(raw.files, '{ path, content }');
  return {
    format,
    formatVersion,
    id: `ex-${crypto.randomUUID().replaceAll('-', '')}`,
    revision: 1,
    ...(runtime !== undefined && { runtime }),
    ...raw,
    files: files.map(file => ({
      role: file.path === raw.seed ? 'read-only' : 'starter',
      ...file,
    })),
  };
}

const revisionOf = (exercise: unknown): number => {
  const revision = isObject(exercise) ? exercise.revision : 0;
  return typeof revision === 'number' && Number.isInteger(revision) && revision > 0 ? revision : 0;
};

const sameButRevision = (a: object, b: object) =>
  isDeepStrictEqual({ ...a, revision: 0 }, { ...b, revision: 0 });

/** `exercise` under the id of the one it replaces, unless that is not a valid id. */
function underIdOf(before: Obj, exercise: Exercise): Exercise {
  const same = { ...exercise, id: before.id as string };
  return 'fault' in judge(same) ? exercise : same;
}

/**
 * An exercise a client sent, as the JSON text to store. It may send:
 *
 * - `{ starter, title, instructions, files, entry, layout, packages }`: a new
 *   exercise from that starter. `files` are all of its files; without them it
 *   has the starter's own.
 * - the same without `starter`, when the block holds an exercise (`current`):
 *   an edit of it, in which a field left out stays as it is.
 * - a whole exercise in Mojishell's format, as an object or JSON text. `id`,
 *   `revision`, `runtime`, a file's `role` and the format are filled in.
 *
 * The result passed Mojishell's validator and has a file to run. Over `current` it keeps its id and
 * has a later revision, which is what a reader's sandbox goes by.
 *
 * @throws {CodeExerciseError} with the validator's reason.
 */
export function prepareCodeExercise(input: unknown, current?: string | null): string {
  const value = typeof input === 'string' ? parseJson(input) : input;
  if (!isObject(value)) {
    throw new CodeExerciseError(
      typeof input === 'string' ? `The exercise is not a JSON object. ${SHAPE}` : SHAPE
    );
  }
  const before = current ? parseJson(current) : undefined;
  const next = revisionOf(before) + 1;

  let exercise: Exercise;
  if ('starter' in value) {
    const made = createExercise(value.starter as StarterKind);
    if (!made.ok) {
      throw new CodeExerciseError(
        `${sentences(made.problems)} The starters are ${STARTER_KINDS.join(', ')}.`
      );
    }
    const { starter: _starter, ...fields } = value;
    exercise = applyShort(made.exercise, fields, next);
    if (isObject(before)) exercise = underIdOf(before, exercise);
  } else if ('format' in value || 'language' in value) {
    const found = judge(fillIn(value));
    if ('fault' in found) throw new CodeExerciseError(found.fault.problem);
    exercise = found.exercise;
    if (isObject(before)) {
      exercise = underIdOf(before, exercise);
      if (exercise.revision < next && !sameButRevision(exercise, before)) {
        exercise = { ...exercise, revision: next };
      }
    }
  } else if (current && SHORT_FIELDS.some(field => field in value)) {
    exercise = applyShort(editable(current), value, next);
  } else {
    throw new CodeExerciseError(SHAPE);
  }

  // Judged as it will be read back: the starters' languages included.
  const json = JSON.stringify(exercise);
  const fault = codeExerciseFault(json);
  if (fault) throw new CodeExerciseError(fault.problem);
  return json;
}

/**
 * Every field the format has, which the type makes this hold in full, but
 * `requires`: it asks for a run on a server, and here all run in the browser.
 */
const FIELDS: Record<Exclude<keyof Exercise, 'requires'>, 1> = {
  format: 1,
  formatVersion: 1,
  id: 1,
  revision: 1,
  title: 1,
  instructions: 1,
  locale: 1,
  language: 1,
  runtime: 1,
  template: 1,
  files: 1,
  open: 1,
  tabOrder: 1,
  entry: 1,
  assets: 1,
  dependencies: 1,
  lock: 1,
  packages: 1,
  seed: 1,
  tests: 1,
  limits: 1,
  network: 1,
  display: 1,
  run: 1,
  grading: 1,
  testSuite: 1,
};

/**
 * What the author of a valid exercise should know, since all of it reaches a
 * reader's browser: files marked hidden, and fields that do nothing here.
 */
export function codeExerciseWarnings(json: string): string[] {
  const exercise = parseJson(json);
  if (!isObject(exercise) || !Array.isArray(exercise.files)) return [];
  const name = `Exercise “${typeof exercise.title === 'string' ? exercise.title : ''}”`;
  const hidden = (exercise.files as ExerciseFile[]).filter(file => file.role === 'hidden');
  const unknown = Object.keys(exercise).filter(key => !Object.hasOwn(FIELDS, key));
  return [
    ...(hidden.length > 0
      ? [
          `${name}: ${hidden.map(file => file.path).join(', ')} is not shown in the editor, but ` +
            'the whole exercise is sent to every reader, who can find it. Keep answers out of it.',
        ]
      : []),
    ...(unknown.length > 0
      ? [
          `${name}: ${unknown.join(', ')} is not used here, so it does nothing, and every ` +
            'reader is sent it.',
        ]
      : []),
  ];
}

// ─── Slides ──────────────────────────────────────────────────────────────────

const SCRIPT = 'script[data-mojishell-exercise]';
const BLOCK = '.sl-block[data-block-type="mojishell"]';

/** One code exercise of a slide: its text as stored; null for a block with none. */
const slideTexts = ($: cheerio.CheerioAPI): Array<string | null> => [
  ...$(SCRIPT)
    .toArray()
    .map(script => $(script).text()),
  ...$(BLOCK)
    .toArray()
    .filter(block => $(block).find(SCRIPT).length === 0)
    .map(() => null),
];

/** The stored exercises in a slide's html; '' for an exercise block that has none. */
export function slideCodeExercises(html: string | null | undefined): string[] {
  if (!mayHoldCodeExercise(html)) return [];
  return slideTexts(cheerio.load(html, null, false)).map(text => text ?? '');
}

/**
 * A slide's html as an agent wrote it, with each exercise in it prepared
 * (`prepareCodeExercise`) and written so nothing in its code can end the
 * script element. Exercises the deck holds already (`held`) are left alone,
 * so an unrelated edit of a slide with a broken one is not refused.
 *
 * @throws {CodeExerciseError}
 */
export function prepareSlideCodeExercises(
  html: string,
  held: ReadonlySet<string>
): { html: string; exercises: string[] } {
  const exercises: string[] = [];
  if (!mayHoldCodeExercise(html)) return { html, exercises };
  const $ = cheerio.load(html, null, false);
  if (slideTexts($).every(text => held.has(text ?? ''))) return { html, exercises };

  const place =
    'An exercise in slide html is <div class="sl-block" data-block-type="mojishell"><div ' +
    'class="sl-block-content"><div class="mojishell-embed"><script type="application/json" ' +
    'data-mojishell-exercise>…</script></div></div></div>. The block_add op (type mojishell) ' +
    'writes it for you.';
  for (const block of $(BLOCK).toArray()) {
    if ($(block).find(SCRIPT).length !== 1 && !held.has('')) throw new CodeExerciseError(place);
  }
  for (const node of $(SCRIPT).toArray() as Element[]) {
    const text = $(node).text();
    if (held.has(text)) continue;
    const block = $(node).parent('.mojishell-embed').parent('.sl-block-content').parent(BLOCK);
    if (block.length === 0 || block.parents('.sl-block').length > 0) {
      throw new CodeExerciseError(place);
    }
    if (!isObject(parseJson(text))) {
      throw new CodeExerciseError(
        "The exercise's JSON in the slide html could not be read. Write every < in it as " +
          '\\u003c: a </script> in the code ends the exercise early. The block_add op (type ' +
          'mojishell) does this for you.'
      );
    }
    const json = prepareCodeExercise(text);
    exercises.push(json);
    $(node).text(json.replace(/</g, '\\u003c'));
    node.attribs['type'] = 'application/json';
  }
  return { html: $.html(), exercises };
}

/** A slide's html for a view that runs nothing (`codeExerciseForRender`). */
export function slideCodeExercisesForRender(html: string): string {
  if (!mayHoldCodeExercise(html)) return html;
  const $ = cheerio.load(html, null, false);
  let changed = false;
  for (const script of $(SCRIPT).toArray()) {
    const text = $(script).text();
    const drawn = codeExerciseForRender(text);
    if (drawn === text) continue;
    $(script).text(drawn.replace(/</g, '\\u003c'));
    changed = true;
  }
  return changed ? $.html() : html;
}

// ─── The editors' saves ──────────────────────────────────────────────────────

/**
 * The first fault among the exercises a web save brings that the document did
 * not hold already, or null: it names the exercise by its place among them and
 * its title. `held` is asked only when there is a fault. A block with no
 * exercise yet is fine: its author has not chosen a starter.
 */
export async function newCodeExerciseFault(
  brought: readonly unknown[],
  held: () => Promise<readonly unknown[]>
): Promise<string | null> {
  const faulty = brought.flatMap((exercise, i) => {
    const fault = exercise === '' ? null : codeExerciseFault(exercise);
    return fault ? [{ exercise, place: i + 1, problem: fault.problem }] : [];
  });
  if (faulty.length === 0) return null;
  const before = new Set(await held());
  const found = faulty.find(({ exercise }) => !before.has(exercise));
  if (!found) return null;
  const value = typeof found.exercise === 'string' ? parseJson(found.exercise) : null;
  const title = isObject(value) && typeof value.title === 'string' ? value.title.trim() : '';
  const name = `Code exercise ${found.place} in this save${title && `, “${title}”,`}`;
  return `${name} is not valid, so nothing was saved. ${found.problem}`;
}

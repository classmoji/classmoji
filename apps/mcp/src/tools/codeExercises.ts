/**
 * Code exercises in the page and deck tools: what a client sends becomes the
 * exercise that is stored (`@classmoji/services/code-exercise-check`, which is
 * Mojishell's own rules), before the ops are tried or sent anywhere. The deck
 * and page op engines, and the live editing server, know only that an exercise
 * is JSON.
 *
 * A client sends the same `exercise` value to both: a starter with its own
 * files, the fields to change on an exercise that is there, or a whole
 * exercise.
 */

import {
  CODE_EXERCISE_STARTERS,
  CodeExerciseError,
  codeExerciseFault,
  codeExerciseWarnings,
  prepareCodeExercise,
  prepareSlideCodeExercises,
  slideCodeExercises,
} from '@classmoji/services/code-exercise-check';
import type { DeckJson, DeckSlide } from '@classmoji/services/slides';
import {
  DeckOpError,
  applyDeckOps,
  collectIds,
  ensureSlideBlockIds,
  findSlide,
  readSlideBlocks,
  type DeckOp,
} from '@classmoji/services/slides/ops';
import {
  CODE_EXERCISE_BLOCK,
  mayHoldCodeExercise,
  pageCodeExercises,
} from '@classmoji/utils/code-exercise';
import { ToolError } from '../mcp/errors.ts';

/** What `exercise` takes, for the tools' parameter descriptions. */
export const EXERCISE_HELP =
  '{ starter, title, instructions?, files: [{ path, content, role? }], entry?, layout?, ' +
  `packages? }. starter: ${CODE_EXERCISE_STARTERS.join(', ')}. files are all its files (left ` +
  "out: the starter's own); role: starter (readers edit it), read-only, or hidden. entry is the " +
  'file that runs (left out: chosen for you). layout, for a web page: preview-right, ' +
  "preview-bottom or preview-only. packages: Python's, such as ['numpy']. To change one that is " +
  'there, leave starter out and send only the fields that change (files: always the whole ' +
  "list). A whole exercise in Mojishell's format works too. Every file reaches readers: no answers in it";

type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const refusal = (where: string, message: string) =>
  new ToolError(
    'invalid_params',
    `Nothing was written. Code exercise ${where}: ${message}`,
    'INVALID_EXERCISE'
  );

/** Runs `make`, naming the exercise it was for when it is refused. */
function named<T>(where: string, make: () => T): T {
  try {
    return make();
  } catch (error) {
    if (error instanceof CodeExerciseError) throw refusal(where, error.message);
    throw error;
  }
}

/** The part of a write's result that tells the author about its exercises. */
export function exerciseWarnings(
  exercises: readonly string[],
  classroom: unknown
): { warnings?: string[] } {
  if (exercises.length === 0) return {};
  const off = isObject(classroom) && classroom.code_exercises_enabled === false;
  const warnings = [
    ...new Set(exercises.flatMap(codeExerciseWarnings)),
    ...(off
      ? ['Code exercises are off for this class: readers see the code and cannot run it.']
      : []),
  ];
  return warnings.length > 0 ? { warnings } : {};
}

// ─── Pages ───────────────────────────────────────────────────────────────────

const PAGE_SHAPE =
  "the block is { type: 'codeExercise', props: { exercise } } and exercise is its only prop: " +
  EXERCISE_HELP;

const BLOCK_KEYS = new Set(['id', 'type', 'props', 'content', 'children']);

const isEmpty = (value: unknown) =>
  value === undefined || value === null || (Array.isArray(value) && value.length === 0);

/**
 * `blocks` with every code exercise in them made ready to store. `current`
 * gives the exercise a block id holds now; one the page holds already (`held`)
 * is left as it is. The exercises made are added to `made`.
 */
function preparePageBlocks(
  blocks: readonly unknown[],
  at: string,
  current: (id: string) => string | undefined,
  held: ReadonlySet<unknown>,
  made: string[]
): unknown[] {
  return blocks.map((given, i) => {
    if (!isObject(given)) return given;
    const here = `${at}[${i}]`;
    // Without a type the page would take it for a paragraph and lose the exercise.
    const untyped =
      given.type === undefined &&
      ((isObject(given.props) && 'exercise' in given.props) ||
        (typeof given.id === 'string' && current(given.id) !== undefined));
    const block = untyped ? { ...given, type: CODE_EXERCISE_BLOCK } : given;
    const children = Array.isArray(block.children)
      ? { children: preparePageBlocks(block.children, `${here}.children`, current, held, made) }
      : {};
    if (block.type !== CODE_EXERCISE_BLOCK) return { ...block, ...children };

    const id = typeof block.id === 'string' ? block.id : undefined;
    const where = id ? `block '${id}'` : `at ${here}`;
    const { exercise, ...props } = isObject(block.props) ? block.props : ({} as Obj);
    const wrong = [
      ...Object.keys(props),
      ...Object.keys(block).filter(key => !BLOCK_KEYS.has(key)),
      ...(isEmpty(block.content) ? [] : ['content']),
    ];
    if (wrong.length > 0) {
      throw refusal(where, `it has no ${wrong.map(key => `“${key}”`).join(', ')}: ${PAGE_SHAPE}.`);
    }
    // Sent back as the page holds it, as when a whole page is written again.
    if (held.has(exercise ?? '')) return { ...block, ...children };
    if (exercise === undefined || exercise === '') {
      throw refusal(where, `it has no exercise: ${PAGE_SHAPE}.`);
    }
    const json = named(where, () => prepareCodeExercise(exercise, id ? current(id) : undefined));
    made.push(json);
    return { ...block, ...children, props: { exercise: json } };
  });
}

/** Blocks for a new page, with the code exercises in them made ready to store. */
export function prepareExerciseBlocks(blocks: unknown[]): unknown[] {
  return preparePageBlocks(blocks, 'blocks', () => undefined, new Set(), []);
}

/**
 * Page ops with the code exercises in them made ready to store, and those
 * exercises. `prior` is the page the ops apply to.
 */
export function prepareExerciseOps<Op extends { op: string }>(
  ops: Op[],
  prior: unknown
): { ops: Op[]; exercises: string[] } {
  const before = pageCodeExercises(prior);
  const held = new Set(before.map(({ exercise }) => exercise));
  const now = new Map(before.map(({ blockId, exercise }) => [blockId, exercise]));
  const current = (id: string) => {
    const exercise = now.get(id);
    return typeof exercise === 'string' ? exercise : undefined;
  };
  const exercises: string[] = [];
  const prepared = ops.map((op, i) => {
    const given = op as Op & { id?: string; block?: unknown; blocks?: unknown[] };
    // An inserted block is a new one, whatever id it asks for.
    const known = op.op === 'insert' ? () => undefined : current;
    const run = (blocks: unknown[], at: string) => {
      const out = preparePageBlocks(blocks, at, known, held, exercises);
      for (const { blockId, exercise } of pageCodeExercises(out)) now.set(blockId, exercise);
      return out;
    };
    if (op.op === 'update' && isObject(given.block)) {
      // The op's id is the block's, as the engine has it.
      const [block] = run([{ ...given.block, id: given.id }], `ops[${i}].block`);
      return { ...op, block };
    }
    if (!Array.isArray(given.blocks)) return op;
    return { ...op, blocks: run(given.blocks, `ops[${i}].blocks`) };
  });
  return { ops: prepared, exercises };
}

/** A stored code exercise readers cannot run, for the reads and renders. */
interface ExerciseProblem {
  /** What is wrong, for whoever fixes it. */
  problem: string;
  /** What readers see. */
  shown: string;
}

/** `exercise_problems` for a page's read or render: nothing when all can run. */
export function pageExerciseProblems(blocks: unknown): {
  exercise_problems?: Array<ExerciseProblem & { block_id: string | null }>;
} {
  const problems = pageCodeExercises(blocks).flatMap(({ blockId, exercise }) => {
    const fault = codeExerciseFault(exercise);
    return fault ? [{ block_id: blockId, problem: fault.problem, shown: fault.shown }] : [];
  });
  return problems.length > 0 ? { exercise_problems: problems } : {};
}

// ─── Decks ───────────────────────────────────────────────────────────────────

const DECK_SHAPE = `a block of type mojishell takes exercise, and no source, src or rev: ${EXERCISE_HELP}.`;

/** `slides` and their children, in order. */
const everySlide = (slides: readonly DeckSlide[]): DeckSlide[] =>
  slides.flatMap(slide => [slide, ...everySlide(slide.children ?? [])]);

/** The code exercises of a slide by block id, an old block under the id the ops name it by. */
function slideBlockExercises(html: string | undefined): Map<string, string> {
  if (!mayHoldCodeExercise(html)) return new Map();
  return new Map(
    readSlideBlocks(ensureSlideBlockIds(html)).flatMap(block =>
      block.type === 'mojishell' && block.id ? [[block.id, block.exercise ?? '']] : []
    )
  );
}

/** A deck op as a client sends it: the block ops also take `exercise`. */
export type AgentDeckOp = DeckOp & { exercise?: unknown };

/**
 * Deck ops with the code exercises in them made ready to store, in block ops
 * and in slide html, and those exercises. `deck` is the deck they apply to. One
 * in speaker notes, which are only ever text, is refused.
 *
 * @throws {DeckOpError} for an op on a slide or block the deck does not have,
 * ahead of what is wrong with an exercise: an edit of one that is not there
 * reads as an incomplete new one.
 */
export function prepareExerciseDeckOps(
  ops: AgentDeckOp[],
  deck: DeckJson
): { ops: DeckOp[]; exercises: string[] } {
  try {
    return prepareDeckExercises(ops, deck);
  } catch (refusal) {
    try {
      applyDeckOps(
        deck,
        ops.map(({ exercise, ...op }) => {
          return (exercise === undefined ? op : { ...op, source: '{}' }) as DeckOp;
        })
      );
    } catch (error) {
      if (error instanceof DeckOpError && error.code === 'UNKNOWN_TARGET') throw error;
    }
    throw refusal;
  }
}

function prepareDeckExercises(
  ops: AgentDeckOp[],
  deck: DeckJson
): { ops: DeckOp[]; exercises: string[] } {
  const held = new Set(everySlide(deck.slides).flatMap(slide => slideCodeExercises(slide.html)));
  const exercises: string[] = [];
  // Each slide's exercises as the ops so far leave them.
  const now = new Map<string, Map<string, string>>();
  const blocksOf = (slideId: string) => {
    let blocks = now.get(slideId);
    if (!blocks) {
      blocks = slideBlockExercises(findSlide(deck.slides, slideId)?.slide.html);
      now.set(slideId, blocks);
    }
    return blocks;
  };
  const markup = (html: string, where: string) => {
    const done = named(where, () => prepareSlideCodeExercises(html, held));
    exercises.push(...done.exercises);
    // Each exercise block gets the id later ops and reads name it by.
    return slideCodeExercises(done.html).length > 0 ? ensureSlideBlockIds(done.html) : done.html;
  };
  const heldNotes = new Set(
    everySlide(deck.slides).flatMap(slide => slideCodeExercises(slide.notes))
  );
  const checkNotes = (notes: string | null | undefined, where: string) => {
    if (slideCodeExercises(notes).every(exercise => heldNotes.has(exercise))) return;
    throw refusal(where, 'speaker notes cannot run an exercise. Put it on the slide.');
  };

  const prepared = ops.map((given, i): DeckOp => {
    const { exercise, ...op } = given;
    if (op.op === 'update') checkNotes(op.notes, `in slide '${op.id}'`);
    if (op.op === 'update' && typeof op.html === 'string') {
      const html = markup(op.html, `in slide '${op.id}'`);
      now.set(op.id, slideBlockExercises(html));
      return { ...op, html };
    }
    if (op.op === 'insert') {
      const slides = op.slides.map((slide, n) => {
        const where = `in ops[${i}].slides[${n}]`;
        for (const { notes } of [slide, ...(slide.children ?? [])]) checkNotes(notes, where);
        return {
          ...slide,
          ...(slide.html !== undefined && { html: markup(slide.html, where) }),
          ...(slide.children && {
            children: slide.children.map(child => ({ ...child, html: markup(child.html, where) })),
          }),
        };
      });
      return { ...op, slides };
    }
    if (op.op !== 'block_add' && op.op !== 'block_update') return op as DeckOp;

    const blocks = blocksOf(op.slide);
    const where = op.block_id ? `block '${op.block_id}'` : `at ops[${i}]`;
    const isExercise =
      op.op === 'block_add' ? op.type === 'mojishell' : blocks.has(op.block_id ?? '');
    if (!isExercise) {
      if (exercise === undefined) return op as DeckOp;
      throw refusal(
        where,
        'only a block of type mojishell takes exercise. deck_outline lists each slide’s blocks.'
      );
    }
    // `source` may hold it too, as it does for the other types.
    const sent = exercise ?? op.source;
    const { source: _source, ...rest } = op;
    if ((exercise !== undefined && op.source !== undefined) || op.src || op.rev) {
      throw refusal(where, DECK_SHAPE);
    }
    if (sent === undefined) {
      if (op.op === 'block_add') throw refusal(where, `it has no exercise: ${DECK_SHAPE}`);
      return op as DeckOp;
    }
    const before = op.op === 'block_update' ? blocks.get(op.block_id) : undefined;
    const json = named(where, () => prepareCodeExercise(sent, before));
    exercises.push(json);
    if (op.block_id) blocks.set(op.block_id, json);
    return { ...rest, source: json } as DeckOp;
  });
  return { ops: prepared, exercises };
}

/** The titles of a slide's code exercises, for its text preview. */
export function slideExerciseTitles(html: string | undefined): string[] {
  if (!mayHoldCodeExercise(html)) return [];
  return readSlideBlocks(html, { content: false }).flatMap(block =>
    block.type === 'mojishell' && block.title ? [block.title] : []
  );
}

/** `exercise_problems` for a deck's read or render; `only` limits it to some slides. */
export function deckExerciseProblems(
  deck: DeckJson,
  only?: readonly string[]
): { exercise_problems?: Array<ExerciseProblem & { slide_id: string }> } {
  const ids = new Set(only ?? collectIds(deck.slides));
  const problems = everySlide(deck.slides)
    .filter(slide => ids.has(slide.id))
    .flatMap(slide =>
      slideCodeExercises(slide.html).flatMap(exercise => {
        const fault = codeExerciseFault(exercise);
        return fault ? [{ slide_id: slide.id, problem: fault.problem, shown: fault.shown }] : [];
      })
    );
  return problems.length > 0 ? { exercise_problems: problems } : {};
}

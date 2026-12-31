/**
 * A page save that brings a code exercise readers could not run is refused, as
 * the MCP's page tools refuse one. The dialog cannot make one; this is for
 * whatever else posts a page. An exercise the page holds already is let by, so
 * an old broken one never blocks the rest of the page.
 */

import { newCodeExerciseFault } from '@classmoji/services/code-exercise-check';
import { pageCodeExercises } from '@classmoji/utils/code-exercise';

const exercisesOf = (blocks: unknown) => pageCodeExercises(blocks).map(({ exercise }) => exercise);

/** The blocks an ops save brings. */
export const blocksOfOps = (ops: readonly unknown[]): unknown[] =>
  ops.flatMap(op => {
    const { block, blocks } = op as { block?: unknown; blocks?: unknown };
    return Array.isArray(blocks) ? blocks : [block];
  });

/**
 * The answer to a save whose `blocks` bring a faulty exercise, or null. Never
 * a `code`: the editor would send the whole document again, to the same end.
 */
export async function exerciseRefusal(
  blocks: unknown,
  stored: () => Promise<unknown>
): Promise<Response | null> {
  const fault = await newCodeExerciseFault(exercisesOf(blocks), async () =>
    exercisesOf(await stored())
  );
  return fault ? Response.json({ error: fault, badExercise: true }, { status: 422 }) : null;
}

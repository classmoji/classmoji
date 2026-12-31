/**
 * A deck save that brings a code exercise readers could not run is refused, as
 * the MCP's deck tools refuse one. The dialog cannot make one; this is for
 * whatever else posts a deck. An exercise the deck holds already is let by, so
 * an old broken one never blocks the rest of the deck.
 */

import { newCodeExerciseFault, slideCodeExercises } from '@classmoji/services/code-exercise-check';
import type { DeckOp } from '@classmoji/services/slides/ops';

interface SlideHtml {
  html?: string;
  notes?: string | null;
  children?: SlideHtml[];
}

/** The exercises some slides hold, in their html and their notes. */
export const exercisesOfSlides = (slides: readonly SlideHtml[]): string[] =>
  slides.flatMap(slide => [
    ...slideCodeExercises(slide.html),
    ...slideCodeExercises(slide.notes),
    ...exercisesOfSlides(slide.children ?? []),
  ]);

/** The exercises an ops save brings, in slides and in block ops. */
export const exercisesOfOps = (ops: readonly DeckOp[]): string[] =>
  ops.flatMap(op => {
    if (op.op === 'insert') return exercisesOfSlides(op.slides);
    if (op.op === 'update') return exercisesOfSlides([op]);
    if (op.op === 'block_add') return op.type === 'mojishell' ? [op.source ?? ''] : [];
    // The op does not name the block's type: a svg is never JSON.
    if (op.op === 'block_update') return op.source?.trim().startsWith('{') ? [op.source] : [];
    return [];
  });

/**
 * What is wrong with an exercise the save brings, or null. The editor puts it
 * in a sentence of its own, so it ends without a full stop.
 */
export async function deckSaveExerciseFault(
  exercises: readonly string[],
  stored: () => Promise<readonly SlideHtml[]>
): Promise<string | null> {
  const fault = await newCodeExerciseFault(exercises, async () =>
    exercisesOfSlides(await stored())
  );
  return fault?.replace(/\.$/, '') ?? null;
}

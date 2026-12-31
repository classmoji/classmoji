/**
 * A deck save that brings a code exercise readers could not run is refused, as
 * the MCP's deck tools refuse one. The dialog cannot make one; this is for
 * whatever else posts a deck. An exercise the deck holds already is let by, so
 * an old broken one never blocks the rest of the deck.
 */

import { newCodeExerciseFault, slideCodeExercises } from '@classmoji/services/code-exercise-check';

interface SlideHtml {
  html?: string;
  children?: SlideHtml[];
}

const exercisesOf = (slides: readonly SlideHtml[]): string[] =>
  slides.flatMap(slide => [
    ...slideCodeExercises(slide.html),
    ...exercisesOf(slide.children ?? []),
  ]);

/** The slides an ops save brings: the editor sends whole slides, never block ops. */
export const slidesOfOps = (ops: ReadonlyArray<{ op: string }>): SlideHtml[] =>
  ops.flatMap(op => {
    const { html, slides } = op as { html?: string; slides?: SlideHtml[] };
    return slides ?? [{ html }];
  });

/**
 * What is wrong with an exercise the save's `slides` bring, or null. The editor
 * puts it in a sentence of its own, so it ends without a full stop.
 */
export async function deckSaveExerciseFault(
  slides: readonly SlideHtml[],
  stored: () => Promise<readonly SlideHtml[]>
): Promise<string | null> {
  const fault = await newCodeExerciseFault(exercisesOf(slides), async () =>
    exercisesOf(await stored())
  );
  return fault?.replace(/\.$/, '') ?? null;
}

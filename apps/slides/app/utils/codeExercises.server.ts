/**
 * Where a deck's code exercises run, for the documents that show the deck; null
 * and they show their title and code only (the class has them off, no runner,
 * an LMS learner's session). The caller has checked who may see the deck; the
 * token route checks again (routes/api.slides.$slideId.code-exercise-token).
 */

import { getAuthSession } from '@classmoji/auth/server';
import { codeExerciseRunnerFor } from '@classmoji/services/code-exercises';
import type { CodeExerciseRunner } from '@classmoji/ui-components/code-exercise';

export async function deckCodeExercises(
  request: Request,
  slide: { id: string; classroom: { code_exercises_enabled?: boolean | null } | null },
  shareCode: string | null = null
): Promise<CodeExerciseRunner | null> {
  if (!codeExerciseRunnerFor(slide.classroom)) return null;
  const session = await getAuthSession(request, { allowConfined: true });
  const runner = codeExerciseRunnerFor(slide.classroom, { confined: Boolean(session?.confined) });
  if (!runner) return null;
  const query = shareCode ? `?shareCode=${encodeURIComponent(shareCode)}` : '';
  return {
    ...runner,
    tokenUrl: `/api/slides/${encodeURIComponent(slide.id)}/code-exercise-token${query}`,
    user: session?.userId ?? null,
  };
}

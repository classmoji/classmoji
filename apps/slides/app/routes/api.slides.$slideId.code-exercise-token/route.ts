/**
 * GET /api/slides/:slideId/code-exercise-token[?shareCode=…]
 *
 * A short-lived token for running the code exercises of one deck: `{ token }`,
 * or 403 when this class's exercises do not run here.
 *
 * Gated like viewing the deck (`assertSlideAccess` view: a public deck and a
 * follower's share code need no session), and the class is the deck's own. An
 * LMS learner's confined session gets none: exercises show their code only
 * there.
 */

import getPrisma from '@classmoji/database';
import { assertSlideAccess, getAuthSession } from '@classmoji/auth/server';
import { codeExerciseTokenResponse } from '@classmoji/services/code-exercises';
import { isDeckSlide } from '@classmoji/services/slides';

export const loader = async ({
  params,
  request,
}: {
  params: Record<string, string | undefined>;
  request: Request;
}) => {
  const { slideId } = params;
  if (!slideId) return Response.json({ error: 'Missing slideId' }, { status: 400 });

  const slide = await getPrisma().slide.findUnique({
    where: { id: slideId },
    include: { classroom: { include: { git_organization: true } } },
  });
  if (!slide) return Response.json({ error: 'Slide not found' }, { status: 404 });

  await assertSlideAccess({
    request,
    slideId,
    slide,
    accessType: 'view',
    shareCode: new URL(request.url).searchParams.get('shareCode'),
  });
  if (!isDeckSlide(slide)) {
    return Response.json({ error: 'Only a deck holds code exercises.' }, { status: 409 });
  }

  const session = await getAuthSession(request, { allowConfined: true });
  return codeExerciseTokenResponse(slide.classroom, { confined: Boolean(session?.confined) });
};

import { codeExerciseTokenResponse } from '@classmoji/services/code-exercises';

import { assertPageAccess } from '~/utils/auth.server.ts';
import { confinementOf } from '~/utils/confined.ts';
import { ClassmojiService, getAuthSession } from '~/utils/db.server.ts';
import { sessionReadFailed } from '~/utils/sessionRead.server.ts';

/**
 * A short-lived token for running the code exercises of one page.
 *
 * GET /api/code-exercise-token?pageId=<id>
 * Returns: `{ token }`, or 403 when this class's exercises do not run here.
 *
 * Gated like viewing the page (a public page needs no session), and the class
 * is the page's own, never one the caller names. An LMS learner's confined
 * session gets none, on any page: exercises show their code only there.
 */
export const loader = async ({ request }: { request: Request }) => {
  const pageId = new URL(request.url).searchParams.get('pageId');
  const page = pageId
    ? await ClassmojiService.page.findById(pageId, { includeClassroom: true })
    : null;
  if (!page) return Response.json({ error: 'Page not found' }, { status: 404 });

  await assertPageAccess({ request, page, accessType: 'view' });
  const session = await getAuthSession(request, { allowConfined: true }).catch(sessionReadFailed);
  return codeExerciseTokenResponse(page.classroom, { confined: Boolean(confinementOf(session)) });
};

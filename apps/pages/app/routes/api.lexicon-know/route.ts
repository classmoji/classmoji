import { handleLexiconKnowPost } from '~/utils/lexiconApi.server.ts';
import { lexiconApiDeps } from '~/utils/lexiconApiDeps.server.ts';

/**
 * A reader's "Know it" tick on a lexicon term.
 *
 * POST /api/lexicon-know  `{ pageId, term_id, known }` → `{ known, changed }`
 *
 * A resource route (no component), so an anonymous call is a 401, not a
 * sign-in redirect. Every rule lives in `~/utils/lexiconApi.server.ts`
 * (pure, unit-tested); the service writes the audit row when the tick changed.
 */

type RouteArgs = { request: Request };

export const action = ({ request }: RouteArgs) => handleLexiconKnowPost(request, lexiconApiDeps());

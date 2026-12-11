import { handleLexiconGet, handleLexiconPost } from '~/utils/lexiconApi.server.ts';
import { lexiconApiDeps } from '~/utils/lexiconApiDeps.server.ts';

/**
 * The class lexicon's terms, for the page editor.
 *
 * GET  /api/lexicon?pageId=&q=   → `{ terms: LexiconCard[] }` (A to Z, at most 50)
 * POST /api/lexicon  `{ pageId, intent: 'create' | 'update', … }` → `{ term }`
 *
 * A resource route (no component), so an anonymous call is a 401, not a
 * sign-in redirect. Every rule lives in `~/utils/lexiconApi.server.ts`
 * (pure, unit-tested); the service writes each change's audit row.
 */

type RouteArgs = { request: Request };

export const action = ({ request }: RouteArgs) => handleLexiconPost(request, lexiconApiDeps());

export const loader = ({ request }: RouteArgs) => handleLexiconGet(request, lexiconApiDeps());

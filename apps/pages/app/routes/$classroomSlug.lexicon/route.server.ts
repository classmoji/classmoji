import { loadLexiconPage } from './lexiconPage.server.ts';
import { lexiconPageDeps } from './lexiconPageDeps.server.ts';

/**
 * `/:classroomSlug/lexicon`: the class lexicon, for its members. The gate
 * and what ships are `lexiconPage.server.ts`'s (its own check, never the
 * layout's).
 */
export const loader = ({
  params,
  request,
  url,
}: {
  params: Record<string, string | undefined>;
  request: Request;
  url: URL;
}) =>
  loadLexiconPage({ request, url, classroomSlug: params.classroomSlug ?? '' }, lexiconPageDeps());

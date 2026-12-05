import { redirect } from 'react-router';
import type { LoaderFunctionArgs } from 'react-router';

import { pagePathAliasTarget } from '~/utils/pagePathAlias.ts';

/**
 * `/{classroomSlug}/pages/{pageId}`: the web app's address for a page, sent on
 * to this app's own, `/{classroomSlug}/{pageId}` (see `pagePathAlias.ts`).
 *
 * No session and no lookup, on purpose: the answer is the same for everyone and
 * says nothing about whether the classroom or the page exists. The page route
 * it redirects to decides who may read the page, exactly as it does for a
 * request that arrives there directly.
 *
 * A RESOURCE route (no component), like `site/forms.ts`: a browser's request
 * for it runs this loader alone, so a signed-out reader following a link to a
 * public page is not sent to sign in on the way. (Links in a page open as
 * browser requests. A client-side navigation here would also run the root
 * loader, which asks a signed-out reader to sign in first.)
 */
export const loader = ({ params, url }: LoaderFunctionArgs) => {
  // Both params are in the route's path, so both are always present.
  return redirect(pagePathAliasTarget(params.classroomSlug!, params.pageId!, url.search), {
    status: 302,
  });
};

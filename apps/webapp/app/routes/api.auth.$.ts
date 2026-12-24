import { finishGithubMergeProof } from '@classmoji/auth/account-merge';
import { auth } from '@classmoji/auth/server';
import {
  corsPreflightResponse,
  isOAuthCorsPreflight,
  withFormBodyLimited,
  withOAuthCors,
} from '@classmoji/auth/oauth-http';
import { rejectUnsafeDynamicClientRegistration } from '@classmoji/auth/oauth-redirect';
import { withoutSessionTokens } from '@classmoji/auth/session-response';
import type { LoaderFunctionArgs, ActionFunctionArgs } from 'react-router';

/**
 * better-auth on the webapp's origin, in this order:
 *   1. a body better-auth would parse as a form is read through the
 *      byte-counting reader with its fields counted, or refused with a 413
 *      (@classmoji/auth/oauth-http);
 *   2. a CORS preflight for the endpoints browser-based clients call is
 *      answered here;
 *   3. a client registration naming a redirect URI the consent page would not
 *      follow is refused (@classmoji/auth/oauth-redirect);
 *   4. Github's answer to an account merge's sign-in is ours, not
 *      better-auth's: it comes to the same callback address, told apart by
 *      its state (@classmoji/auth/account-merge);
 *   5. everything else is better-auth's, and session responses leave without
 *      their rows' `token` field (@classmoji/auth/session-response);
 *   6. those endpoints' answers carry the CORS headers, errors included (the
 *      refusal in step 1 too).
 * React Router hands GET, HEAD and OPTIONS to the loader and the rest to the
 * action; both run the same steps.
 */
async function handle(request: Request): Promise<Response> {
  const limited = await withFormBodyLimited(request);
  // CORS is decided on the request's path alone (withOAuthCors reads only its URL).
  if (limited instanceof Response) return withOAuthCors(request, limited);
  if (isOAuthCorsPreflight(limited)) return corsPreflightResponse();
  const refused =
    (await rejectUnsafeDynamicClientRegistration(limited)) ??
    (await finishGithubMergeProof(limited));
  const response = refused ?? (await withoutSessionTokens(limited, await auth.handler(limited)));
  return withOAuthCors(limited, response);
}

export async function loader({ request }: LoaderFunctionArgs) {
  return handle(request);
}

export async function action({ request }: ActionFunctionArgs) {
  return handle(request);
}

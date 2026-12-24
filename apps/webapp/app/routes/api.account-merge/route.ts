import { data, redirect } from 'react-router';

import {
  MERGE_RETURN_PATHS,
  confirmGithubMerge,
  isMergeReturnTo,
  previewGithubMerge,
  startGithubMergeProof,
} from '@classmoji/auth/account-merge';
import { allowAccountMergeAttempt } from '~/utils/accountMergeRate.server';
import { requireAccountSession } from '~/utils/confinedSession.server';
import { checkOrigin } from '~/utils/originCheck.server';
import type { Route } from './+types/route';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/**
 * Merging an empty old account that holds the person's Github account into
 * the account they are signed in to (the rule: @classmoji/auth,
 * accountMerge.ts). For the signed-in person only, about their own accounts;
 * refused while viewing as someone. Nothing here takes an account, a Github
 * username or an id from the request: the account to merge is the one the
 * session's Github proof names.
 *
 * GET: what a confirm would do, for the dialog. Nothing changes.
 */
export const loader = async ({ request }: Route.LoaderArgs) => {
  const { userId } = await requireAccountSession(request);
  if (!allowAccountMergeAttempt(userId, Date.now(), 'preview')) {
    return data(
      { status: 'refused' as const, reason: 'slow' as const },
      { status: 429, headers: NO_STORE }
    );
  }
  return data(await previewGithubMerge(request), { headers: NO_STORE });
};

/** The preview names the other account: never cached (a fetcher's `.data` request reads this). */
export const headers = () => NO_STORE;

/**
 * POST `start` (a page form): sends the person to sign in to Github, the
 * answer bound to this session. POST `confirm` (a fetch): the merge.
 */
export const action = async ({ request }: Route.ActionArgs) => {
  // Only this app's own pages post here: another site, a sibling classmoji.io
  // host included, cannot start or confirm a merge with the person's cookie.
  if (!checkOrigin(request).ok) return data({ error: 'Forbidden' }, { status: 403 });
  const { userId } = await requireAccountSession(request);
  const form = await request.formData();
  const intent = form.get('intent');

  if (intent === 'start') {
    const from = form.get('from');
    const returnTo = isMergeReturnTo(from) ? from : 'settings';
    const back = (code: string) => redirect(`${MERGE_RETURN_PATHS[returnTo]}?merge=${code}`);
    if (!allowAccountMergeAttempt(userId)) return back('slow');
    const started = await startGithubMergeProof(request, returnTo);
    if ('refused' in started) return back(started.refused);
    return redirect(started.url, { headers: { 'Set-Cookie': started.cookie } });
  }

  if (intent === 'confirm') {
    if (!allowAccountMergeAttempt(userId)) {
      return data({ merged: false as const, reason: 'slow' as const }, { status: 429 });
    }
    const result = await confirmGithubMerge(request, '/api/account-merge');
    return data(result, { status: result.merged ? 200 : 409 });
  }

  return data({ merged: false as const, reason: 'unknown_intent' as const }, { status: 400 });
};

import { data, redirect } from 'react-router';

import {
  confirmGithubMerge,
  isMergeReturnTo,
  previewGithubMerge,
  startGithubMergeProof,
} from '@classmoji/auth/account-merge';
import { requireAuth } from '@classmoji/auth/server';
import { allowAccountMergeAttempt } from '~/utils/accountMergeRate.server';
import type { Route } from './+types/route';

/** Where each page the merge is offered on lives. */
const RETURN_PATHS = { settings: '/settings/connections', picker: '/select-organization' } as const;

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
  await requireAuth(request);
  return data(await previewGithubMerge(request), { headers: { 'cache-control': 'no-store' } });
};

/**
 * POST `start` (a page form): sends the person to sign in to Github, the
 * answer bound to this session. POST `confirm` (a fetch): the merge.
 */
export const action = async ({ request }: Route.ActionArgs) => {
  const { userId } = await requireAuth(request);
  const form = await request.formData();
  const intent = form.get('intent');

  if (intent === 'start') {
    const from = form.get('from');
    const returnTo = isMergeReturnTo(from) ? from : 'settings';
    const back = (code: string) => redirect(`${RETURN_PATHS[returnTo]}?merge=${code}`);
    if (!allowAccountMergeAttempt(userId)) return back('slow');
    const started = await startGithubMergeProof(request, returnTo);
    if ('refused' in started) return back(started.refused);
    return redirect(started.url);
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

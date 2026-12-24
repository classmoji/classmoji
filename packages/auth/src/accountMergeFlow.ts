/**
 * The account merge on the web: the request side of ./accountMerge.ts, which
 * has the rule. Every step reads the session from its database row, takes
 * the account to act on from that session and its proof, and refuses a
 * "View as" session: the person merging is the one signed in.
 *
 *   startGithubMergeProof     the address to sign in to Github at;
 *   finishGithubMergeProof    Github's answer, on better-auth's own callback
 *                             address (the only one a Github App allows);
 *   previewGithubMerge        what a confirm would do;
 *   confirmGithubMerge        the merge.
 */

import getPrisma from '@classmoji/database';
import { reportError } from '@classmoji/utils/error-report';

import {
  MERGE_RETURN_PATHS,
  MERGE_STATE_PREFIX,
  type MergePreview,
  type MergeRefusal,
  type MergeReturnTo,
  type MergeRules,
  applyMerge,
  beginMergeProof,
  claimMergeState,
  dropMergeProof,
  githubAccountForCode,
  githubProofUrl,
  previewMerge,
  storeMergeProof,
} from './accountMerge.ts';
import { AUTH_BASE_PATH } from './oauthHttp.ts';
import {
  PLATFORM_ADMIN_USER_IDS,
  auth,
  clearTokenCache,
  getAuthSession,
  isViewingAsAnotherUser,
  recordViewAs,
  roleIncludesAdmin,
} from './server.ts';

export type { MergePreview, MergeRefusal, MergeReturnTo };
export { isMergeReturnTo } from './accountMerge.ts';

export const MERGE_VIEWING_AS_MESSAGE =
  "Merging accounts isn't available while viewing as another user.";

/** Which accounts are platform admins: never merged away. */
const mergeRules = (): MergeRules => ({
  adminIds: PLATFORM_ADMIN_USER_IDS,
  isAdminRole: roleIncludesAdmin,
});

/** Github sends every sign-in back to better-auth's callback address. */
const GITHUB_CALLBACK_PATH = `${AUTH_BASE_PATH}/callback/github`;
const githubRedirectUri = () =>
  `${(process.env.WEBAPP_URL ?? '').replace(/\/$/, '')}${GITHUB_CALLBACK_PATH}`;

type OwnSession = { sessionId: string; userId: string } | { refused: 'signed_out' | 'viewing_as' };

/**
 * The request's own session, from its row: never the cookie cache (an ended
 * session lives on there), never a "View as" session.
 */
async function ownSession(request: Request): Promise<OwnSession> {
  if (await isViewingAsAnotherUser(request.headers)) {
    return { refused: 'viewing_as' };
  }
  const stored = await auth.api.getSession({
    headers: request.headers,
    query: { disableRefresh: true, disableCookieCache: true },
  });
  if (stored) {
    return { sessionId: String(stored.session.id), userId: String(stored.user.id) };
  }
  if (process.env.NODE_ENV === 'development') {
    // test-login's cookie is unsigned, so better-auth finds no session for it.
    const dev = await getAuthSession(request);
    const row = (
      dev?.session as { session?: { id?: unknown; impersonatedBy?: unknown } } | undefined
    )?.session;
    if (dev?.userId && typeof row?.id === 'string' && !row.impersonatedBy) {
      return { sessionId: row.id, userId: dev.userId };
    }
  }
  return { refused: 'signed_out' };
}

/** Where to send the person to sign in to Github, for a proof bound to this session. */
export async function startGithubMergeProof(
  request: Request,
  returnTo: MergeReturnTo
): Promise<{ url: string } | { refused: 'signed_out' | 'viewing_as' }> {
  const own = await ownSession(request);
  if ('refused' in own) return own;
  const state = await beginMergeProof(getPrisma(), { ...own, returnTo });
  return {
    url: githubProofUrl({
      clientId: process.env.GITHUB_CLIENT_ID as string,
      redirectUri: githubRedirectUri(),
      state,
    }),
  };
}

/** What Github's answer came to, as `?merge=` on the page the person returns to. */
export type MergeProofOutcome = 'ready' | 'expired' | 'cancelled' | 'failed';

const backTo = (returnTo: MergeReturnTo, outcome: MergeProofOutcome) =>
  new Response(null, {
    status: 302,
    headers: {
      location: `${MERGE_RETURN_PATHS[returnTo]}?merge=${outcome}`,
      'cache-control': 'no-store',
    },
  });

/**
 * Github's answer to a sign-in `startGithubMergeProof` began; null for any
 * other request (better-auth's own sign-ins and connects, which never carry
 * our state prefix).
 *
 * The state must be the one this request's session started: taken once,
 * before Github is asked anything. Then Github is asked which account the
 * code is for, and that account goes on the proof.
 */
export async function finishGithubMergeProof(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.pathname !== GITHUB_CALLBACK_PATH) return null;
  const state = url.searchParams.get('state');
  if (!state?.startsWith(MERGE_STATE_PREFIX)) return null;

  const own = await ownSession(request);
  if ('refused' in own) return backTo('settings', 'expired');
  const prisma = getPrisma();
  const claimed = await claimMergeState(prisma, { state, ...own });
  if (!claimed) return backTo('settings', 'expired');

  const code = url.searchParams.get('code');
  if (!code) {
    await dropMergeProof(prisma, claimed.id);
    return backTo(claimed.returnTo, 'cancelled');
  }
  const githubAccountId = await githubAccountForCode({
    code,
    clientId: process.env.GITHUB_CLIENT_ID as string,
    clientSecret: process.env.GITHUB_CLIENT_SECRET as string,
    redirectUri: githubRedirectUri(),
  });
  if (!githubAccountId) {
    await dropMergeProof(prisma, claimed.id);
    return backTo(claimed.returnTo, 'failed');
  }
  await storeMergeProof(prisma, { id: claimed.id, githubAccountId });
  return backTo(claimed.returnTo, 'ready');
}

/** What confirming would do for this session's proof; nothing changes. */
export async function previewGithubMerge(
  request: Request
): Promise<MergePreview | { status: 'refused'; reason: 'signed_out' | 'viewing_as' }> {
  const own = await ownSession(request);
  if ('refused' in own) return { status: 'refused', reason: own.refused };
  return previewMerge(getPrisma(), own, mergeRules());
}

export type MergeConfirmResult =
  | { merged: true; github: string | null }
  | { merged: false; reason: MergeRefusal | 'signed_out' | 'viewing_as' };

/**
 * The merge, for this session's proof. Afterwards: the cached Github tokens
 * of both accounts are dropped (the Github account changed hands), and the
 * end of each "View as" session of the old account is recorded.
 */
export async function confirmGithubMerge(
  request: Request,
  path: string
): Promise<MergeConfirmResult> {
  const own = await ownSession(request);
  if ('refused' in own) return { merged: false, reason: own.refused };
  const result = await applyMerge(getPrisma(), { ...own, path }, mergeRules());
  if (!result.merged) return result;

  clearTokenCache(result.oldUserId);
  clearTokenCache(own.userId);
  for (const { id, impersonatedBy, expires_at: expiresAt } of result.viewAs) {
    await recordViewAs(
      'impersonate.end',
      { id, userId: result.oldUserId, impersonatedBy, expiresAt },
      path,
      'system',
      // The account is gone: its id, never a name read from it.
      result.oldUserId
    ).catch(error => {
      console.error('[auth] View as end not recorded', error);
      reportError(error, { surface: 'auth.account_merge.view_as_end' });
    });
  }
  return { merged: true, github: result.github };
}

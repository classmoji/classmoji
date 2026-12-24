/**
 * The MCP bearer tokens Classmoji mints itself (`askmoji_…`, one per Ask Moji
 * or quiz turn, and the development-only dev mint): a row in
 * `mcp_internal_tokens`, looked up by the token's SHA-256
 * (packages/auth/src/mcpToken.ts). A token that is not there is refused.
 *
 * A token is accepted while:
 *   - its row exists, names one of the two internal client ids, and has not
 *     expired;
 *   - its user is not banned (a ban with an end date counts until then);
 *   - when it was minted for a View as session, that session still exists, is
 *     the same user's, names the same admin, and has not expired. The admin
 *     the viewer records is the row's, never a header's;
 *   - when it was minted for a confined launch session, that session still
 *     stands (`liveConfinedSession`), is the same user's and is still in the
 *     classroom the row names. The viewer is then confined to that classroom
 *     (`Viewer.confined`). A confined session that no longer stands is ended
 *     (its row deleted) as the token is refused;
 *   - its user is not a launch-only account, unless it was minted for one of
 *     those two sessions: such an account has no other session to speak for it.
 */

import getPrisma from '@classmoji/database';
import { endSessionRow, liveConfinedSession } from '@classmoji/services/lti-launch';
import { isLinkSession } from '@classmoji/services/lti-link';
import {
  hashInternalToken,
  INTERNAL_CLIENT_IDS,
  INTERNAL_TOKEN_PREFIX,
} from '@classmoji/auth/mcp-token';
import { TokenStoreUnavailableError, UnauthorizedError } from '../mcp/errors.ts';
import { isTokenStoreUnavailable } from './tokenStoreErrors.ts';
import { isBanned, type Viewer } from './viewer.ts';

/** Whether a bearer has the internal tokens' shape (and is looked up in their table). */
export function isInternalToken(bearer: string): boolean {
  return bearer.startsWith(INTERNAL_TOKEN_PREFIX);
}

/** A read that fails because the store is unavailable → 503; anything else is passed on. */
async function read<T>(query: () => Promise<T>): Promise<T> {
  try {
    return await query();
  } catch (error) {
    if (isTokenStoreUnavailable(error)) throw new TokenStoreUnavailableError({ cause: error });
    throw error;
  }
}

export async function resolveInternalToken(bearer: string, now = Date.now()): Promise<Viewer> {
  const prisma = getPrisma();
  const row = await read(() =>
    prisma.mcpInternalToken.findUnique({
      where: { token_hash: hashInternalToken(bearer) },
      select: {
        client_id: true,
        user_id: true,
        scopes: true,
        expires_at: true,
        impersonation_session_id: true,
        impersonated_by: true,
        confined_session_id: true,
        confined_classroom_id: true,
        user: { select: { banned: true, ban_expires_at: true, lti_created_at: true } },
      },
    })
  );
  if (!row || !INTERNAL_CLIENT_IDS.includes(row.client_id)) {
    throw new UnauthorizedError('Missing or invalid access token');
  }
  if (row.expires_at.getTime() <= now) {
    throw new UnauthorizedError('Access token expired');
  }
  if (isBanned(row.user, now)) {
    throw new UnauthorizedError('Access token user is banned');
  }

  if (row.impersonation_session_id || row.impersonated_by) {
    const sessionId = row.impersonation_session_id;
    const session = sessionId
      ? await read(() =>
          prisma.session.findUnique({
            where: { id: sessionId },
            select: { user_id: true, impersonatedBy: true, expires_at: true },
          })
        )
      : null;
    if (
      !session ||
      !row.impersonated_by ||
      session.user_id !== row.user_id ||
      session.impersonatedBy !== row.impersonated_by ||
      session.expires_at.getTime() <= now
    ) {
      throw new UnauthorizedError('The View as session this token was minted for has ended');
    }
  }

  let confined: Viewer['confined'] = null;
  if (row.confined_session_id || row.confined_classroom_id) {
    const sessionId = row.confined_session_id;
    const live = sessionId ? await read(() => liveConfinedSession(sessionId)) : null;
    if (sessionId && !live && !(await read(() => isLinkSession({ id: sessionId })))) {
      // A confined session that no longer stands is ended here as the web
      // app ends it: its row deleted and its user's session epoch bumped.
      await read(() => endSessionRow(sessionId));
    }
    if (
      !live ||
      row.impersonation_session_id ||
      row.impersonated_by ||
      live.userId !== row.user_id ||
      live.classroomId !== row.confined_classroom_id
    ) {
      throw new UnauthorizedError('The session this token was minted for has ended');
    }
    confined = { sessionId: live.sessionId, classroomId: live.classroomId };
  } else if (row.user.lti_created_at && !row.impersonated_by) {
    throw new UnauthorizedError('Missing or invalid access token');
  }

  return {
    tokenKind: 'internal',
    userId: row.user_id,
    clientId: row.client_id,
    scopes: new Set(row.scopes),
    impersonatedBy: row.impersonated_by ?? null,
    confined,
  };
}

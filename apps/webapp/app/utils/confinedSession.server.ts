import { getAuthSession, requireAuth } from '@classmoji/auth/server';
import { CONFINED_REFUSED_MESSAGE } from './confinedMessage';

/**
 * A confined launch session (an LMS learner's, held to one classroom as
 * STUDENT) reads as no session to `getAuthSession` and `requireAuth`. The
 * account features such a session never uses (create and import, the example
 * classroom, the join link, settings, notifications, pins, the feedback
 * board's writes) read the session through the helpers below instead, so a
 * confined session is told "Open this class from your LMS, or sign in." (a
 * 403) rather than sent to sign in. The extra read happens only when the
 * ordinary read found no session.
 */

/** The 403 a confined launch session gets wherever this app refuses it. */
export const confinedRefusal = () =>
  new Response(CONFINED_REFUSED_MESSAGE, {
    status: 403,
    headers: { 'Content-Type': 'text/plain' },
  });

/** Throws `confinedRefusal()` for a confined launch session; anyone else passes. */
export async function refuseConfinedSession(request: Request): Promise<void> {
  const read = await getAuthSession(request, { allowConfined: true });
  if (read?.confined) throw confinedRefusal();
}

/** `getAuthSession`, with a confined launch session refused by name. */
export async function accountSession(request: Request) {
  const authData = await getAuthSession(request);
  if (!authData) await refuseConfinedSession(request);
  return authData;
}

/** `requireAuth`, with a confined launch session refused by name. */
export async function requireAccountSession(request: Request) {
  try {
    return await requireAuth(request);
  } catch (error: unknown) {
    if (error instanceof Response && error.status === 401) await refuseConfinedSession(request);
    throw error;
  }
}

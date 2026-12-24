/**
 * The real session lookup: better-auth's getSession from the socket's cookie,
 * with the cookie cache OFF (the cache would keep a revoked session valid for
 * up to a day), plus the dev fallback for test-login sessions.
 *
 * A confined launch session (an LMS learner's) is checked live, as
 * `getAuthSession` checks it (`resolveConfinement`, ./confined.ts): one that
 * no longer stands is ended and reads as signed out; one that does carries
 * its classroom, which `authenticate` holds it to.
 *
 * Imported only by index.ts: `@classmoji/auth/server` builds better-auth and
 * Prisma at module load, and the server core (and its tests) take a
 * `SessionResolver` instead.
 */
import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import { auth, confinedMarkerOf } from '@classmoji/auth/server';
import { sessionTokenFromCookieHeader } from '@classmoji/auth/secret';
import { endSessionRow, liveConfinedSession } from '@classmoji/services/lti-launch';
import { isLinkSession } from '@classmoji/services/lti-link';
import { withLogin } from '@classmoji/utils';

import type { CollabSession, SessionResolver } from './auth.ts';
import { resolveConfinement, type ConfinementDeps } from './confined.ts';

async function displayName(userId: string, fallback?: string | null): Promise<string> {
  const user = await getPrisma().user.findUnique({
    where: { id: userId },
    include: { ...GIT_IDENTITY },
  });
  const withIdentity = user
    ? (withLogin(user) as { name?: string | null; login?: string | null })
    : null;
  return withIdentity?.name || withIdentity?.login || fallback || 'Someone';
}

/** The platform admin behind a "View as" session (better-auth's `impersonatedBy`), else null. */
function impersonatorOf(session: unknown): string | null {
  const by = (session as { impersonatedBy?: unknown } | null | undefined)?.impersonatedBy;
  return typeof by === 'string' && by !== '' ? by : null;
}

const confinementDeps: ConfinementDeps = {
  markerOf: confinedMarkerOf,
  live: sessionId => liveConfinedSession(sessionId),
  end: sessionId => endSessionRow(sessionId),
  isLinkSession: sessionId => isLinkSession({ id: sessionId }),
};

/**
 * better-auth's refusal (an `APIError`, matched by name as better-auth's own
 * `isAPIError` does): a confined session whose refresh ended it is answered
 * UNAUTHORIZED, which is signed out, not an outage.
 */
const isAuthRefusal = (error: unknown): boolean =>
  (error as { name?: unknown } | null)?.name === 'APIError';

export function createSessionResolver(): SessionResolver {
  return {
    async resolve(cookieHeader) {
      if (!cookieHeader) return null;

      let session: Awaited<ReturnType<typeof auth.api.getSession>>;
      try {
        session = await auth.api.getSession({
          headers: new Headers({ cookie: cookieHeader }),
          query: { disableCookieCache: true },
        });
      } catch (error) {
        if (isAuthRefusal(error)) return null;
        throw error;
      }
      if (session?.user) {
        const confined = await resolveConfinement(session, session.user.id, confinementDeps);
        if (confined === 'ended') return null;
        return {
          userId: session.user.id,
          name: await displayName(session.user.id, session.user.name),
          sessionToken: session.session.token,
          impersonatedBy: impersonatorOf(session.session),
          confined,
        } satisfies CollabSession;
      }

      // Dev test sessions: a direct DB read by the configured cookie name,
      // confined like any other.
      if (process.env.NODE_ENV === 'development') {
        const fromCookie = sessionTokenFromCookieHeader(cookieHeader);
        if (fromCookie) {
          const token = fromCookie.split('.')[0];
          const direct = await getPrisma().session.findUnique({ where: { token } });
          if (direct && direct.expires_at > new Date()) {
            const confined = await resolveConfinement(
              { session: { id: direct.id, lti_classroom_id: direct.lti_classroom_id } },
              direct.user_id,
              confinementDeps
            );
            if (confined === 'ended') return null;
            return {
              userId: direct.user_id,
              name: await displayName(direct.user_id),
              sessionToken: direct.token,
              impersonatedBy: impersonatorOf(direct),
              confined,
            };
          }
        }
      }

      return null;
    },
  };
}

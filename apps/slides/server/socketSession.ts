/**
 * The user behind a socket handshake (the presenter sync's `io` and
 * `/multiplex` connections), read from its headers.
 *
 * The session is read the way every route reads it (`getAuthSession`), with
 * `allowConfined`, from the handshake's own cookie, `Origin` and
 * `Sec-Fetch-*` headers: a deck is a reader surface, so an LMS learner's
 * confined session connects, but a handshake another site starts is not a
 * navigation, so the confined session reads as none there
 * (`crossSiteRefusesConfined`). A confined session also connects only from
 * this deployment's own pages (`fromOwnPage`): the handshake's
 * `Sec-Fetch-Site` is `same-origin` or `same-site` (Socket.IO opens with a
 * long-polling GET to its own origin, which carries no `Origin`), or else its
 * `Origin` is one of our hosts. Neither header, a foreign `Origin`, or one
 * that is `null` or does not parse: refused.
 *
 * It is confined here, at the one place the socket learns who is
 * connecting: its memberships are cut to its STUDENT rows in its own
 * classroom, by the gates' rule (`confinedRoles`). A join to a slide of any
 * other classroom then finds no membership and is refused, as a signed-out
 * connection's is; a STUDENT row never drives a session.
 *
 * Pure apart from what `deps` reads, so the specs drive it without a server.
 */

import { originOf } from '@classmoji/utils/lti-frame';

/** What a session read hands over (`getAuthSession`'s result, in part). */
export interface SocketSessionRead {
  userId: string;
  confined?: { classroomId: string } | null;
}

/** A membership row as the join handler reads it. */
export interface SocketMembership {
  role: string;
  classroom: { id: string } | null;
}

export interface SocketSessionDeps<U extends { classroom_memberships: SocketMembership[] }> {
  /** `getAuthSession(request, { allowConfined: true })`. */
  readSession(request: Request): Promise<SocketSessionRead | null>;
  /** Whether `origin`, a parsed origin, is one of this deployment's hosts (`firstPartyOrigin`). */
  ownOrigin(origin: string): boolean;
  /** The user and every membership row they hold. */
  loadUser(userId: string): Promise<U | null>;
  /** `confinedRoles` from `@classmoji/auth/server`: the one confinement rule. */
  confinedRoles(
    confined: { classroomId: string } | null | undefined,
    classroomId: string,
    rolesForLookup: never[]
  ): readonly string[] | 'none' | undefined;
}

/** The address the handshake is read under; only its headers matter. */
const HANDSHAKE_URL = 'http://socket.handshake.invalid/';

/** The handshake headers the session read sees. */
const SESSION_HEADERS = ['cookie', 'origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest'];

/** A handshake's headers, as Socket.IO hands them over. */
export interface SocketHandshake {
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Whether the handshake came from one of our own pages: `Sec-Fetch-Site`
 * same-origin or same-site, else an `Origin` of one of our hosts.
 */
function fromOwnPage(headers: Headers, ownOrigin: (origin: string) => boolean): boolean {
  const site = headers.get('sec-fetch-site');
  if (site === 'same-origin' || site === 'same-site') return true;
  const origin = originOf(headers.get('origin'));
  return origin !== null && ownOrigin(origin);
}

/**
 * The connecting user, memberships confined for a confined session, or null
 * when there is no session.
 */
export async function socketSessionUser<U extends { classroom_memberships: SocketMembership[] }>(
  handshake: SocketHandshake,
  deps: SocketSessionDeps<U>
): Promise<U | null> {
  const headers = new Headers();
  for (const name of SESSION_HEADERS) {
    const value = handshake.headers[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  const session = await deps.readSession(new Request(HANDSHAKE_URL, { headers }));
  if (!session?.userId) return null;
  const confined = session.confined ?? null;
  if (confined && !fromOwnPage(headers, deps.ownOrigin)) return null;
  const user = await deps.loadUser(session.userId);
  if (!user) return null;
  if (!confined) return user;
  return {
    ...user,
    classroom_memberships: user.classroom_memberships.filter(row => {
      const roles = deps.confinedRoles(confined, row.classroom?.id ?? '', []);
      return roles !== undefined && roles !== 'none' && roles.includes(row.role);
    }),
  };
}

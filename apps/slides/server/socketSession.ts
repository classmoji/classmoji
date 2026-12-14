/**
 * The user behind a socket handshake (the presenter sync's `io` and
 * `/multiplex` connections), read from its cookie header.
 *
 * The session is read the way every route reads it (`getAuthSession`), with
 * `allowConfined`: a deck is a reader surface, so an LMS learner's confined
 * session connects. It is confined here, at the one place the socket learns
 * who is connecting: its memberships are cut to its STUDENT rows in its own
 * classroom, by the gates' rule (`confinedRoles`). A join to a slide of any
 * other classroom then finds no membership and is refused, as a signed-out
 * connection's is; a STUDENT row never drives a session.
 *
 * Pure apart from what `deps` reads, so the specs drive it without a server.
 */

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
  /** The user and every membership row they hold. */
  loadUser(userId: string): Promise<U | null>;
  /** `confinedRoles` from `@classmoji/auth/server`: the one confinement rule. */
  confinedRoles(
    confined: { classroomId: string } | null | undefined,
    classroomId: string,
    rolesForLookup: never[]
  ): readonly string[] | 'none' | undefined;
}

/** The address the handshake's cookie header is read under; only its headers matter. */
const HANDSHAKE_URL = 'http://socket.handshake.invalid/';

/**
 * The connecting user, memberships confined for a confined session, or null
 * when there is no session.
 */
export async function socketSessionUser<U extends { classroom_memberships: SocketMembership[] }>(
  cookieHeader: string,
  deps: SocketSessionDeps<U>
): Promise<U | null> {
  const session = await deps.readSession(
    new Request(HANDSHAKE_URL, { headers: { cookie: cookieHeader } })
  );
  if (!session?.userId) return null;
  const user = await deps.loadUser(session.userId);
  if (!user) return null;
  const confined = session.confined ?? null;
  if (!confined) return user;
  return {
    ...user,
    classroom_memberships: user.classroom_memberships.filter(row => {
      const roles = deps.confinedRoles(confined, row.classroom?.id ?? '', []);
      return roles !== undefined && roles !== 'none' && roles.includes(row.role);
    }),
  };
}

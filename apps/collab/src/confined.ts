/**
 * A confined launch session (an LMS learner's) in live editing.
 *
 * Such a session belongs to one classroom, as a STUDENT. It may join only a
 * room of that classroom, under the rule any student gets there (the page and
 * deck rooms admit editors only, so today it is refused, with a member's
 * audit row); a room of any other classroom is refused as if it had no
 * session (`authenticate`, `./auth.ts`).
 *
 * The rule is the gates' (`confinedRoles`, `@classmoji/auth/server`), applied
 * to the role an adapter read. This module is pure, so the server core and
 * its tests use it without building better-auth.
 */

/** The classroom a confined session is held to. */
export interface CollabConfinement {
  classroomId: string;
}

/**
 * The role a confined session holds in `classroomId`: unchanged for a full
 * session; STUDENT, when that is the role read, in its own classroom; null
 * anywhere else.
 */
export function confinedRole<R extends string>(
  confined: CollabConfinement | null | undefined,
  classroomId: string,
  role: R | null
): R | null {
  if (!confined) return role;
  if (confined.classroomId !== classroomId) return null;
  return role === 'STUDENT' ? role : null;
}

/** What `resolveConfinement` reads, injected so it runs without better-auth. */
export interface ConfinementDeps {
  /** `confinedMarkerOf` from `@classmoji/auth/server`. */
  markerOf(session: unknown): { sessionId: string; classroomId: string } | null;
  /** `liveConfinedSession` from `@classmoji/services/lti-launch`. */
  live(sessionId: string): Promise<{ userId: string; classroomId: string } | null>;
  /** `endSessionRow` from `@classmoji/services/lti-launch`. */
  end(sessionId: string): Promise<unknown>;
  /** `isLinkSession` from `@classmoji/services/lti-link`. */
  isLinkSession(sessionId: string): Promise<boolean>;
}

/**
 * A session's confinement, checked live as `getAuthSession` checks it: null
 * for a full session; the classroom for a confined one that still stands;
 * `'ended'` for one that no longer does (its row is deleted), which is
 * signed out. A link session (an LMS link in progress) is signed out here
 * too, but only the link flow ends it, as `getAuthSession` leaves it.
 */
export async function resolveConfinement(
  session: unknown,
  userId: string,
  deps: ConfinementDeps
): Promise<CollabConfinement | null | 'ended'> {
  const marker = deps.markerOf(session);
  if (!marker) return null;
  const live = await deps.live(marker.sessionId);
  if (!live || live.userId !== userId) {
    if (!live && (await deps.isLinkSession(marker.sessionId))) return 'ended';
    await deps.end(marker.sessionId);
    return 'ended';
  }
  return { classroomId: live.classroomId };
}

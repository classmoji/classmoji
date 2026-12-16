/**
 * A confined launch session (an LMS learner's) in this app.
 *
 * `getAuthSession(request, { allowConfined: true })` returns such a session
 * with `confined` set (its classroom, and whether its course link is
 * embedded); every other caller gets null for it, "signed out". The reader
 * surfaces opt in — the page loader and its layout, `/api/page-sections`,
 * `/api/page-comments`, `/api/page-reader`, media downloads, a classroom
 * form's fill page, the class site's member view, the Lexicon page,
 * `/api/lexicon` and `/api/lexicon-know` — and each one confines it with the
 * helpers below or through the services' rule (`lexiconViewer` takes its
 * classroom): in its own classroom it is a STUDENT and nothing
 * more; anywhere else it reads as no session at all.
 *
 * The rule is `confinedRoles` (`@classmoji/auth/server`) and its services
 * twin (`packages/services/src/classmoji/confinedScope.ts`), whose
 * `confinedMembershipWhere` the reads of membership rows go through (the
 * pageSections service exports it). This module is pure (no imports), so the
 * modules the specs load with stubs can use it as it is.
 */

/** What this app reads of a confined session (`ConfinedSessionInfo`). */
export interface ReaderConfinement {
  classroomId: string;
  /** The course link shows the reader without Classmoji's navigation. */
  embedded?: boolean;
  /** The origins its course link's platform frames Classmoji under. */
  frameOrigins?: string[];
  /** Its links to our hosts stay in the LMS's frame (`ConfinedSessionInfo.linksStayInFrame`). */
  linksStayInFrame?: boolean;
}

/** The confinement a session result carries, or null for a full session or none. */
export function confinementOf(authData: unknown): ReaderConfinement | null {
  const confined = (authData as { confined?: unknown } | null | undefined)?.confined as
    | {
        classroomId?: unknown;
        embedded?: unknown;
        frameOrigins?: unknown;
        linksStayInFrame?: unknown;
      }
    | null
    | undefined;
  if (!confined || typeof confined.classroomId !== 'string' || !confined.classroomId) return null;
  const frameOrigins = Array.isArray(confined.frameOrigins)
    ? confined.frameOrigins.filter((o): o is string => typeof o === 'string')
    : [];
  return {
    classroomId: confined.classroomId,
    embedded: confined.embedded === true,
    frameOrigins,
    linksStayInFrame: confined.linksStayInFrame === true,
  };
}

/**
 * The session as a reader of `classroomId` sees it: unchanged for a full
 * session, null (no session) for a confined one of another classroom.
 */
export function sessionInClassroom<T>(authData: T | null, classroomId: string): T | null {
  const confined = confinementOf(authData);
  if (confined && confined.classroomId !== classroomId) return null;
  return authData;
}

/**
 * A caller's highest role in `classroomId` as a confined session holds it:
 * unchanged for a full session; in its own classroom STUDENT when that is the
 * role read (a confined session holds no staff role anywhere, and one read
 * would not count); null in any other classroom.
 */
export function confinedRole<R extends string>(
  confined: ReaderConfinement | null | undefined,
  classroomId: string,
  role: R | null
): R | null {
  if (!confined) return role;
  if (confined.classroomId !== classroomId) return null;
  return role === 'STUDENT' ? role : null;
}

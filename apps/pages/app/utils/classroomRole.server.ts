/**
 * A user's role in a classroom — the highest of the rows they hold there, or
 * null when they hold none (`acceptedOnly` counts only accepted invites, as
 * the class site does).
 *
 * The shared helper, so the pages app and the collab server run the same page
 * edit rule: `@classmoji/auth/classroom-role`. `highestRole` stays in
 * `./classroomRole.ts` for modules that must not reach the database.
 *
 * `confined` is the caller's confined launch session, if any (`./confined.ts`):
 * in its own classroom it is a STUDENT, in any other it holds no role, and the
 * other classroom is not read at all.
 */
import { findClassroomRole as findSharedClassroomRole } from '@classmoji/auth/classroom-role';
import type { Role } from '@classmoji/database/client';

import { confinedRole, type ReaderConfinement } from './confined.ts';

export { canEditPages } from '@classmoji/auth/classroom-role';

export async function findClassroomRole({
  confined,
  ...args
}: {
  userId: string;
  classroomId: string;
  acceptedOnly?: boolean;
  confined?: ReaderConfinement | null;
}): Promise<Role | null> {
  if (confined && confined.classroomId !== args.classroomId) return null;
  return confinedRole(confined, args.classroomId, await findSharedClassroomRole(args));
}

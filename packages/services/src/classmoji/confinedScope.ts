/**
 * The membership rule for a confined launch session (an LMS learner's): it
 * sees only the classroom it was launched into, and only as STUDENT.
 *
 * Every service read of the CALLER's own memberships that may run for such a
 * session takes its confinement (`ConfinedScope`, the session's classroom) and
 * reads through this module, so the pages app, the class site and the MCP
 * cannot answer differently. A full session passes `null` or nothing and reads
 * as before.
 *
 * The same rule as `confinedRoles` in `@classmoji/auth/server`, which the
 * gates and the apps read; services cannot import that package, so it lives
 * here too, and the two must answer alike.
 */
import type { Role } from '@classmoji/database/client';

/** The confinement a session carries into a membership read: its one classroom. */
export interface ConfinedScope {
  classroomId: string;
}

/**
 * Which roles a confined session may be found under in `classroomId`:
 * `undefined` for a full session (no change); `'none'` outside its classroom,
 * or when the caller looks only for roles other than STUDENT; otherwise
 * `['STUDENT']`. `rolesForLookup` empty means any role.
 */
export function confinedRoles(
  confined: ConfinedScope | null | undefined,
  classroomId: string,
  rolesForLookup: readonly Role[] = []
): Role[] | 'none' | undefined {
  if (!confined) return undefined;
  if (confined.classroomId !== classroomId) return 'none';
  if (rolesForLookup.length > 0 && !rolesForLookup.includes('STUDENT')) return 'none';
  return ['STUDENT'];
}

/**
 * The extra `where` a read of the caller's membership rows in `classroomId`
 * takes: `{}` for a full session, `{ role: 'STUDENT' }` in a confined
 * session's own classroom, and null where it holds none (read nothing).
 */
export function confinedMembershipWhere(
  confined: ConfinedScope | null | undefined,
  classroomId: string
): { role?: Role } | null {
  const roles = confinedRoles(confined, classroomId);
  if (roles === undefined) return {};
  if (roles === 'none') return null;
  return { role: 'STUDENT' };
}

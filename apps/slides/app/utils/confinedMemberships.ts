/**
 * A user's membership rows as their session may use them: unchanged for a
 * full session; for a confined one (an LMS learner's), its STUDENT rows in its
 * own classroom only.
 *
 * The rule is the gates' (`confinedRoles` from `@classmoji/auth/server`),
 * passed in so this stays pure and the specs drive it without the auth server.
 */

/** `confinedRoles`' shape: which roles a session may be found under in a classroom. */
export type ConfinedRolesRule = (
  confined: { classroomId: string } | null | undefined,
  classroomId: string,
  rolesForLookup: never[]
) => readonly string[] | 'none' | undefined;

export function confineMemberships<T extends { role: string; classroom?: { id?: string } | null }>(
  confined: { classroomId: string } | null,
  rows: T[],
  rule: ConfinedRolesRule
): T[] {
  if (!confined) return rows;
  return rows.filter(row => {
    const roles = rule(confined, row.classroom?.id ?? '', []);
    return roles !== undefined && roles !== 'none' && roles.includes(row.role);
  });
}

/**
 * One person often holds several rows in one classroom: a class creator holds
 * OWNER, TEACHER, ASSISTANT and a test STUDENT ("Student view"). Lists of
 * classes (the classroom picker, the class switcher) show each class ONCE, at
 * the highest role; the "View as" menu inside a class lists the rest.
 *
 * Client-safe (no database import), unlike `@classmoji/auth/classroom-role`.
 */

/** Higher is more privileged; the test student is never above a staff role. */
export const ROLE_RANK: Record<string, number> = {
  OWNER: 4,
  TEACHER: 3,
  ASSISTANT: 2,
  STUDENT: 1,
};

interface RankedMembership {
  role: string;
  has_accepted_invite?: boolean | null;
}

/**
 * The row a class is shown at: the highest accepted role, else (only pending
 * invites) the highest pending one.
 */
export function pickClassMembership<T extends RankedMembership>(rows: readonly T[]): T | null {
  const better = (a: T, b: T) => {
    const accepted =
      Number(Boolean(b.has_accepted_invite)) - Number(Boolean(a.has_accepted_invite));
    if (accepted !== 0) return accepted < 0;
    return (ROLE_RANK[a.role] ?? 0) > (ROLE_RANK[b.role] ?? 0);
  };
  let best: T | null = null;
  for (const row of rows) if (best === null || better(row, best)) best = row;
  return best;
}

/** One row per class (`classroomIdOf`), each the row `pickClassMembership` chooses. */
export function onePerClass<T extends RankedMembership>(
  rows: readonly T[],
  classroomIdOf: (row: T) => string
): T[] {
  const byClass = new Map<string, T[]>();
  for (const row of rows) {
    const id = classroomIdOf(row);
    byClass.set(id, [...(byClass.get(id) ?? []), row]);
  }
  return [...byClass.values()].map(group => pickClassMembership(group)!);
}

/** The roles this person can view a class as, most privileged first (accepted rows only). */
export function viewableRoles<T extends RankedMembership & { is_test_student?: boolean | null }>(
  rows: readonly T[]
): T[] {
  return rows
    .filter(r => r.has_accepted_invite)
    .sort((a, b) => (ROLE_RANK[b.role] ?? 0) - (ROLE_RANK[a.role] ?? 0));
}

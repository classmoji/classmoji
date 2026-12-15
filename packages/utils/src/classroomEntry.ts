/**
 * The classroom entry rule: whether a classroom takes a person in, by its
 * status and their role there. An UNPUBLISHED classroom admits its owners
 * only; every other status admits every role (a LOCKED one is read-only for
 * non-owners, which the mutation rule decides; archiving closes it to no
 * member).
 *
 * The one copy: the gates (`@classmoji/auth/predicates`), the services and
 * an LMS launch read it. `role` null (no role, or a launch that names none)
 * is no owner.
 */
export function canEnterClassroom({
  status,
  role,
}: {
  status: string;
  role: string | null;
}): boolean {
  return !(status === 'UNPUBLISHED' && role !== 'OWNER');
}

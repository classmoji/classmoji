/**
 * Classrooms whose students need no Github or Gitlab account
 * (`Classroom.students_use_git` false). The classroom still has its git
 * organization: content and staff work as in every class. Its students join
 * and work with their Classmoji account alone, are never invited to the
 * organization and get no repositories, so the class has no repository
 * assignments; graded work is handed in through Classmoji (`handIn.ts`).
 */

/** Whether this classroom's students need no git account. */
export const studentsWithoutGit = (
  classroom: { students_use_git?: boolean | null } | null | undefined
): boolean => classroom?.students_use_git === false;

/**
 * The path segment that names a member on a people page
 * (`/admin/:class/students/:login`): their git username in the classroom,
 * else their user id, which the lookups accept too. A student of a classroom
 * whose students need no git account may have no username.
 */
export const memberPathKey = (member: { id: string; login?: string | null }) =>
  member.login || member.id;

/** What such a classroom refuses: student repositories. */
export const STUDENTS_WITHOUT_GIT_REFUSAL =
  "This classroom's students have no Github or Gitlab account, so it has no repositories.";

/** Thrown by a service asked for student repositories in such a classroom. */
export class StudentsWithoutGitError extends Error {
  readonly code = 'students_without_git' as const;
  constructor(message: string = STUDENTS_WITHOUT_GIT_REFUSAL) {
    super(message);
    this.name = 'StudentsWithoutGitError';
  }
}

/**
 * The message of a `StudentsWithoutGitError` (matched by its code, so a copy
 * of the class from another bundle counts too), else null: for a route's
 * catch, so the refusal reaches the person instead of a generic failure.
 */
export const studentsWithoutGitRefusal = (error: unknown): string | null =>
  error instanceof Error && (error as { code?: unknown }).code === 'students_without_git'
    ? error.message
    : null;

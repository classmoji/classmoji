/**
 * Who may grade a submission in a classroom.
 *
 * The grading POOL is the ASSISTANT and TEACHER memberships marked as graders
 * (`is_grader`): the web pickers offer them and the RANDOM bulk assignment
 * draws from them. An OWNER is never in the pool (the flag does not apply to
 * the role), but may always be picked by hand to grade their own classroom's
 * work (#1060). Pure, so the services' membership query and the MCP's
 * `list_teaching_team` apply the one rule.
 */

/** The roles `is_grader` applies to: the RANDOM pool. */
export const GRADER_POOL_ROLES = ['ASSISTANT', 'TEACHER'] as const;

/** Whether this membership may be picked by hand as a submission's grader. */
export function isAssignableGrader(membership: {
  role: string;
  is_grader?: boolean | null;
}): boolean {
  if (membership.role === 'OWNER') return true;
  return (
    (GRADER_POOL_ROLES as readonly string[]).includes(membership.role) &&
    membership.is_grader === true
  );
}

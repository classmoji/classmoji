/**
 * Shown everywhere a grader could otherwise touch a submission's grade
 * directly (the submission row's grade badge, the gradebook panel's own
 * picker) while its latest regrade request is still open (`IN_REVIEW`): the
 * grade can then change only through that regrade's own staged
 * Approve/Deny, never through the ordinary picker. One string so the UI's
 * tooltip/disabled-message copy and the server's refusal never drift apart.
 */
export const OPEN_REGRADE_GRADING_REFUSED_MESSAGE =
  'You must resolve this submission’s open regrade request in order to assign a new grade.';

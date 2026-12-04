/**
 * Where a REPO assignment's title links, for a student who already has a
 * submission row (a repo, and in ISSUE mode usually an issue too).
 *
 * Every surface that lists a REPO row used to send `issueUrl ?? repoUrl`
 * straight to the git host (`external: true`). They now all open the same
 * in-app, windowed instructions screen instead
 * (`student.$class.assignments_.$id`): the repo and issue links live in that
 * screen's own properties row, and a REPO assignment with no resolvable
 * instructions page falls back to that same screen's generic "open the
 * issue/repo" card rather than sending anyone straight to the git host. So the
 * destination no longer depends on whether a page resolves — only on whether
 * there is anything at all to show (a repo or issue link already exists for
 * this student). What differs page-to-page is only `hasDestination`: whether
 * the caller's own repo/issue links exist yet.
 *
 * The one thing every caller used to compute on its own; see
 * studentCoursework.service.ts's `repoFields`, studentTree.tsx's
 * `buildAssignmentLeaf`, and the dashboard's `UpNextCard`.
 */
export interface RepoAssignmentDestination {
  href: string | null;
  /** Whether `href` leaves the app. Always false now: the destination is always in-app. */
  external: boolean;
}

export const resolveRepoAssignmentHref = (
  classroomSlug: string,
  assignmentId: string,
  hasDestination: boolean,
  /**
   * The route prefix the screen lives under. The route itself exists only
   * under /student today; this defaults to it and exists only because
   * studentTree.tsx's other row actions (teamHref, quizzesHref) already
   * follow the prefix the read-only tree happens to render under (staff
   * browsing /teacher or /assistant to see the student's own view).
   */
  rolePrefix = 'student'
): RepoAssignmentDestination =>
  hasDestination
    ? { href: `/${rolePrefix}/${classroomSlug}/assignments/${assignmentId}`, external: false }
    : { href: null, external: false };

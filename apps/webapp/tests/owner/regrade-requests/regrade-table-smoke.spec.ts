import { test, expect } from '../../fixtures/auth.fixture';
import { TEST_CLASSROOM } from '../../helpers/env.helpers';
import { waitForDataLoad } from '../../helpers/wait.helpers';
import {
  getClassroomBySlug,
  getUserByLogin,
  seedStudentSubmission,
  seedAssignmentGrade,
  seedRegradeRequest,
  deleteRepositoryById,
} from '../../helpers/prisma.helpers';

/**
 * A smoke pass of the regrade-resolution matrix (full matrix:
 * tests/owner/assignments/regrade-resolution.spec.ts) against the
 * regrade/resubmit tab's own repo rows (`RegradeRequestsTable`,
 * `/admin|/teacher|/assistant|/student/:class/regrade-requests`) — the third
 * and last of the three surfaces sharing `SubmissionGradeCell` /
 * `SubmissionFeedbackCell`.
 *
 * Unlike the other two surfaces, this table's own Grade cell is built with
 * `showRegradeCaption={false}`: the row already IS the regrade request (its
 * Status column, and its Actions column's own one-click Resolve), so the
 * drawer's "Resolve regrade" / "Regrade resolved" caption would only repeat
 * that rather than add a second surface — on purpose, a deliberate
 * difference from the other two tables' appearance, not a gap. That also
 * means the drawer-staging cases (2, 8/9, 15 in the full matrix) do not
 * apply here at all: there is no drawer to open from this table. What *is*
 * shared and worth smoke-testing here is the Grade cell's own read logic —
 * the open-regrade grading gate on its badge (case 10) — which is covered
 * live below; the read-only graded/ungraded display split is covered by
 * this component's own unit tests
 * (RegradeRequestsTable.test.tsx).
 */

const path = (org: string, role: string) => `/${role}/${org}/regrade-requests`;

test.describe('Regrade/resubmit tab smoke — Grade cell parity', () => {
  test("case 10: the repo row's grade badge shows the open-regrade refusal tooltip, no popover", async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const classroom = await getClassroomBySlug(TEST_CLASSROOM);
    const student = await getUserByLogin('fake-student-1');
    const owner = await getUserByLogin('ksalesin');
    const setup = await seedStudentSubmission(classroom.id, student.id, 'qa-regrade-table-case10', {
      status: 'CLOSED',
    });
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    await seedRegradeRequest(setup.gitRepoAssignmentId, classroom.id, student.id, ['⭐']);

    try {
      await page.goto(path(testOrg, 'admin'));
      await waitForDataLoad(page);

      const row = page.getByRole('row').filter({ hasText: setup.assignmentTitle });
      const badge = row.getByTestId('emoji-grade-open-regrade-tooltip');
      await expect(badge).toHaveCount(1);
      await badge.hover();
      await expect(page.getByText(/open regrade request/i)).toBeVisible();
      await expect(page.getByTestId('emoji-grade-popover')).toHaveCount(0);
      // The row's own Resolve action is the real resolve entry here, not a
      // second drawer caption (see file docstring).
      await expect(row.getByTestId('regrade-repo-resolve')).toBeVisible();
      await expect(row.getByTestId('regrade-requested-button')).toHaveCount(0);
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });
});

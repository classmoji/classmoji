import { test, expect } from '../../fixtures/auth.fixture';
import type { Page } from '@playwright/test';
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
 * Status column, and the Status/Grade columns already say enough on their
 * own), so the drawer's "Resolve regrade" / "Regrade resolved" caption would
 * only repeat that rather than add a second surface. The Actions column's
 * own Resolve (a `RowActionButton`, not a one-click immediate approve) opens
 * the exact same shared `RegradeRequestedButton` drawer the other two tables
 * do, just from Actions instead of the Grade cell — the one entry point,
 * open or already resolved. What's worth smoke-testing here, beyond the
 * Grade cell's own read logic covered by this component's unit tests
 * (RegradeRequestsTable.test.tsx), is that this table's own Resolve wiring
 * actually opens and drives that shared drawer (case 2's shape) and that the
 * open-regrade grading gate on the Grade cell's badge still holds (case 10).
 */

const path = (org: string, role: string) => `/${role}/${org}/regrade-requests`;

/** Click the repo row's own Resolve (Actions column) and wait for the shared drawer. */
async function openTableResolveDrawer(page: Page, org: string, assignmentTitle: string) {
  await page.goto(path(org, 'admin'));
  await waitForDataLoad(page);
  const row = page.getByRole('row').filter({ hasText: assignmentTitle });
  await row.getByTestId('regrade-repo-resolve').click();
  await expect(page.getByTestId('regrade-requested-drawer')).toBeVisible();
  await expect(page.getByTestId('submission-detail-grade-options')).toBeVisible();
}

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

  test('Resolve opens the shared regrade drawer and can approve, like the other two surfaces', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const classroom = await getClassroomBySlug(TEST_CLASSROOM);
    const student = await getUserByLogin('fake-student-1');
    const ta = await getUserByLogin('fake-ta');
    const setup = await seedStudentSubmission(
      classroom.id,
      student.id,
      'qa-regrade-table-resolve',
      {
        status: 'CLOSED',
      }
    );
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', ta.id);
    await seedRegradeRequest(setup.gitRepoAssignmentId, classroom.id, student.id, ['⭐']);

    try {
      await openTableResolveDrawer(page, testOrg, setup.assignmentTitle);
      // The exact same drawer: the Grade section's before step and the
      // staged picker, not a thinner copy.
      await expect(page.getByTestId('submission-detail-grade-history')).toContainText('⭐');
      await page
        .getByTestId('submission-detail-grade-options')
        .getByTestId('emoji-grade-option-🟢')
        .click();
      await expect(page.getByTestId('submission-panel-regrade-was-now')).toContainText('🟢');
      await page.getByRole('button', { name: 'Approve' }).click();
      // `updateRegradeRequest` resolves through the update_regrade_request
      // Trigger.dev task; without a connected Trigger dev session the drawer
      // never sees a response and stays open — this assertion needs that
      // connection (see regrade-resolution.spec.ts's own file docstring for
      // the same caveat on the other two surfaces).
      await expect(page.getByTestId('regrade-requested-drawer')).toBeHidden();
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });
});

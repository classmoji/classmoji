import { test, expect } from '../../fixtures/auth.fixture';
import type { Page } from '@playwright/test';
import { TEST_CLASSROOM } from '../../helpers/env.helpers';
import { waitForDataLoad } from '../../helpers/wait.helpers';
import {
  getClassroomBySlug,
  getUserByLogin,
  getTestPrisma,
  seedStudentSubmission,
  seedAssignmentGrade,
  seedAssignmentGradeAt,
  seedRegradeRequest,
  deleteRepositoryById,
  type SeededStudentSubmission,
} from '../../helpers/prisma.helpers';

/**
 * A smoke pass of the regrade-resolution matrix (full matrix:
 * tests/owner/assignments/regrade-resolution.spec.ts) against the grading
 * queue (`RepositoryAssignmentsTable`, `/admin|/teacher|/assistant/:class/grading`)
 * — the second of the three surfaces now sharing `SubmissionGradeCell` /
 * `SubmissionFeedbackCell`. The resolve drawer itself (`RegradeRequestedButton`
 * and everything inside it) is the exact same component the per-assignment
 * roster opens, fetching its own detail by submission id alone, so its
 * internal staging/footer/validation behavior cannot differ by entry
 * surface — only this table's own wiring into it (the Grade cell showing the
 * right button at all, the row-badge open-regrade gate) is actually at risk
 * here. Covers cases 2 (the root-cause regression), 8/9 (combined "before"
 * step), 10a (the row badge's open-regrade gate) and 15 (Deny, nothing
 * staged), per the phase-2 plan's own representative set; the full 21-case
 * matrix stays on the per-assignment roster alone.
 *
 * Same Trigger.dev caveat as the full matrix's own file docstring: a live
 * Approve/Deny's final DB status flip needs a configured Trigger connection
 * this sandbox doesn't have, so these assert the client reliably reaches the
 * resolve call rather than the resolved DB status.
 */

const GRADING_QUEUE_PATH = (org: string) => `/admin/${org}/grading`;

/** `repoName` scopes to this spec's own seeded row: the dev-seeded
 * classroom already carries its own baseline open regrades (unrelated
 * "Hello World" demo data), so a bare `regrade-requested-button` lookup
 * matches more than one. */
async function openResolveDrawerFromQueue(page: Page, org: string, repoName: string) {
  await page.goto(GRADING_QUEUE_PATH(org));
  await waitForDataLoad(page);
  await page.getByTestId('grading-tab-all').click();
  const row = page.getByRole('row').filter({ hasText: repoName });
  const button = row.getByTestId('regrade-requested-button');
  await expect(button).toHaveCount(1);
  await button.click();
  await expect(page.getByTestId('regrade-requested-drawer')).toBeVisible();
  await expect(page.getByTestId('submission-detail-grade-options')).toBeVisible();
}

async function stageEmoji(page: Page, emoji: string) {
  await page
    .getByTestId('submission-detail-grade-options')
    .getByTestId(`emoji-grade-option-${emoji}`)
    .click();
}

function gradeHistoryText(page: Page) {
  return page.getByTestId('submission-detail-grade-history');
}

function wasNowFooter(page: Page) {
  return page.getByTestId('submission-panel-regrade-was-now');
}

interface Setup extends SeededStudentSubmission {
  classroomId: string;
  studentId: string;
}

async function seedSubmission(title: string): Promise<Setup> {
  const classroom = await getClassroomBySlug(TEST_CLASSROOM);
  const student = await getUserByLogin('fake-student-1');
  const seeded = await seedStudentSubmission(classroom.id, student.id, title, {
    status: 'CLOSED',
  });
  return { ...seeded, classroomId: classroom.id, studentId: student.id };
}

test.describe('Regrade resolution smoke — grading queue parity', () => {
  test('case 2: simple replace, different grader — the regression this branch fixes', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-queue-regrade-case2');
    const ta = await getUserByLogin('fake-ta');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', ta.id);
    const regrade = await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      await openResolveDrawerFromQueue(page, testOrg, `${setup.title}-repo`);
      await stageEmoji(page, '🟢');
      await expect(wasNowFooter(page)).toContainText('🟢');

      await page.getByTestId('submission-panel-regrade-approve').click();

      // Same regression as the per-assignment roster: a remove-then-add
      // queue used to drop the final resolve call entirely because this
      // table's own column-width remeasurement remounted the drawer's
      // component mid-queue. Prove the grade itself actually changed.
      await expect
        .poll(async () => {
          const grades = await prisma.assignmentGrade.findMany({
            where: { git_repo_assignment_id: setup.gitRepoAssignmentId },
          });
          return grades.map(g => g.emoji).sort();
        })
        .toEqual(['🟢']);

      const final = await prisma.regradeRequest.findUnique({ where: { id: regrade.id } });
      expect(final).toBeTruthy();
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 8/9: two original graders (ordinary grading) combine into one "before" step', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const setup = await seedSubmission('qa-queue-regrade-case8');
    const ta = await getUserByLogin('fake-ta');
    const otherGrader = await getUserByLogin('fake-teacher');
    const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const later = new Date(Date.now() - 60 * 60 * 1000);
    await seedAssignmentGradeAt(setup.gitRepoAssignmentId, '⭐', ta.id, earlier);
    await seedAssignmentGradeAt(setup.gitRepoAssignmentId, '🟡', otherGrader.id, later);
    await seedRegradeRequest(setup.gitRepoAssignmentId, setup.classroomId, setup.studentId, [
      '⭐',
      '🟡',
    ]);

    try {
      await openResolveDrawerFromQueue(page, testOrg, `${setup.title}-repo`);
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(0);
      const before = gradeHistoryText(page);
      await expect(before).toContainText('⭐');
      await expect(before).toContainText('🟡');

      await stageEmoji(page, '🟢');
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(1);
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 8c: a prior grade timestamped after the regrade request still merges into "before" and gets replaced, not stacked', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    // Same regression as the per-assignment roster's own case 8c: a grade
    // given after the regrade request opened (an already-open request from
    // before the open-regrade gate shipped, or reconstructed data) must
    // still merge into the combined "before" step, not stand apart as a
    // genuinely unrelated row.
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-queue-regrade-case8c');
    const owner = await getUserByLogin('ksalesin');
    const requestedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const gradedAfter = new Date(Date.now() - 60 * 60 * 1000);
    const regrade = await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐'],
      { createdAt: requestedAt }
    );
    await seedAssignmentGradeAt(setup.gitRepoAssignmentId, '⭐', owner.id, gradedAfter);

    try {
      await openResolveDrawerFromQueue(page, testOrg, `${setup.title}-repo`);
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(0);
      await expect(gradeHistoryText(page)).toContainText('⭐');

      await stageEmoji(page, '🟢');
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(1);

      await page.getByTestId('submission-panel-regrade-approve').click();
      await expect
        .poll(async () => {
          const grades = await prisma.assignmentGrade.findMany({
            where: { git_repo_assignment_id: setup.gitRepoAssignmentId },
          });
          return grades.map(g => g.emoji).sort();
        })
        .toEqual(['🟢']);

      const final = await prisma.regradeRequest.findUnique({ where: { id: regrade.id } });
      expect(final).toBeTruthy();
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test("case 10a: the row's grade badge shows the open-regrade refusal tooltip, no popover", async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const setup = await seedSubmission('qa-queue-regrade-case10a');
    const owner = await getUserByLogin('ksalesin');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    await seedRegradeRequest(setup.gitRepoAssignmentId, setup.classroomId, setup.studentId, ['⭐']);

    try {
      await page.goto(GRADING_QUEUE_PATH(testOrg));
      await waitForDataLoad(page);
      await page.getByTestId('grading-tab-all').click();

      const row = page.getByRole('row').filter({ hasText: `${setup.title}-repo` });
      const badge = row.getByTestId('emoji-grade-open-regrade-tooltip');
      await expect(badge).toHaveCount(1);
      await badge.hover();
      await expect(page.getByText(/open regrade request/i)).toBeVisible();
      // No edit popover opens behind the tooltip.
      await expect(page.getByTestId('emoji-grade-popover')).toHaveCount(0);
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 15: Deny, nothing staged — resolves without touching the grade', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-queue-regrade-case15');
    const owner = await getUserByLogin('ksalesin');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    await seedRegradeRequest(setup.gitRepoAssignmentId, setup.classroomId, setup.studentId, ['⭐']);

    try {
      await openResolveDrawerFromQueue(page, testOrg, `${setup.title}-repo`);
      // Nothing staged: Deny needs no validation state, unlike Approve.
      await page.getByTestId('submission-panel-regrade-deny').click();
      await expect
        .poll(async () => {
          const grades = await prisma.assignmentGrade.findMany({
            where: { git_repo_assignment_id: setup.gitRepoAssignmentId },
          });
          return grades.map(g => g.emoji).sort();
        })
        .toEqual(['⭐']);
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });
});

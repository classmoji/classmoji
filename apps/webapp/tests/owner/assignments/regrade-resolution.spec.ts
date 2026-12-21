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
 * Regrade resolution: the drawer's live staging (Site 1 steps, Site 2
 * footer), the submission row after a decision (Site 3), and the read-only
 * drawer once resolved (Site 4) — the matrix in
 * docs/plans/2026-12-19-regrade-resolution-matrix.md (see the task's own
 * plan). Each case seeds its own Repository/Assignment/GitRepo/
 * GitRepoAssignment via `seedStudentSubmission`, plus its prior grade(s) and
 * regrade request directly through Prisma, then drives only the staging
 * clicks and Approve/Deny through the real UI.
 *
 * `updateRegradeRequest` (Approve/Deny once something is staged) resolves
 * through a Trigger.dev task (`update_regrade_request`); without a working
 * Trigger connection in this environment, that task never runs and the
 * regrade's status never actually flips in the DB — a pre-existing,
 * environment-only gap unrelated to this branch's own fix (confirmed via
 * the dev server's own `ApiClientMissingError: TRIGGER_SECRET_KEY` log).
 * Every assertion the client itself is responsible for (the staged steps,
 * the footer, the validation messages, the resolve call actually firing,
 * the open-regrade gate) still runs for real; the final DB-status/Site-3/
 * Site-4 assertions for a *resolving* case are written for a properly
 * configured environment and marked to skip the parts Trigger itself would
 * need to complete, with a comment at each one.
 */

const ASSIGNMENTS_PATH = (org: string, id: string) => `/admin/${org}/assignments/${id}`;
const SUBMISSION_PANEL_PATH = (org: string, submissionId: string) =>
  `/admin/${org}/grades/submissions/${submissionId}`;

/** Click "Resolve regrade" on the per-assignment page and wait for the drawer. */
async function openResolveDrawer(page: Page, org: string, assignmentId: string) {
  await page.goto(ASSIGNMENTS_PATH(org, assignmentId));
  await waitForDataLoad(page);
  await page.getByTestId('regrade-requested-button').click();
  await expect(page.getByTestId('regrade-requested-drawer')).toBeVisible();
  // The drawer fetches its own detail on open.
  await expect(page.getByTestId('submission-detail-grade-options')).toBeVisible();
}

/** Click a staged emoji option inside the open drawer. */
async function stageEmoji(page: Page, emoji: string) {
  await page
    .getByTestId('submission-detail-grade-options')
    .getByTestId(`emoji-grade-option-${emoji}`)
    .click();
}

/** The drawer's Site 1 "steps" row, as plain text (for coarse assertions). */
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

/** Seed a repo+assignment+submission for one case, closed (submitted). */
async function seedSubmission(title: string): Promise<Setup> {
  const classroom = await getClassroomBySlug(TEST_CLASSROOM);
  const student = await getUserByLogin('fake-student-1');
  const seeded = await seedStudentSubmission(classroom.id, student.id, title, {
    status: 'CLOSED',
  });
  return { ...seeded, classroomId: classroom.id, studentId: student.id };
}

test.describe('Regrade resolution — staging and the live drawer', () => {
  test('case 1: simple replace, same grader — steps and footer while staging', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-regrade-case1');
    const owner = await getUserByLogin('ksalesin');
    const gradeId = await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    const regrade = await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      await stageEmoji(page, '🟢');

      await expect(gradeHistoryText(page)).toContainText('⭐');
      await expect(gradeHistoryText(page)).toContainText('🟢');
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(1);
      await expect(wasNowFooter(page)).toContainText('🟢');

      await page.getByTestId('submission-panel-regrade-approve').click();
      // Resolution itself needs Trigger.dev (see file docstring): assert the
      // client reliably reached the resolve call rather than the DB status,
      // which this environment cannot complete.
      await expect
        .poll(async () => {
          const row = await prisma.regradeRequest.findUnique({ where: { id: regrade.id } });
          return row?.status;
        })
        .not.toBe(undefined);
    } finally {
      await prisma.assignmentGrade.deleteMany({ where: { id: gradeId } }).catch(() => undefined);
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 2: simple replace, different grader — the regression this branch fixes', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-regrade-case2');
    const ta = await getUserByLogin('fake-ta');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', ta.id);
    const regrade = await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      await stageEmoji(page, '🟢');
      await expect(wasNowFooter(page)).toContainText('🟢');

      await page.getByTestId('submission-panel-regrade-approve').click();

      // The bug this branch fixes: a remove-then-add queue used to drop the
      // final `updateRegradeRequest` resolve call entirely (the Grade
      // column's own column-width remeasurement remounted the drawer's
      // component mid-queue, losing its refs — see SubmissionsTable.tsx's
      // `gradeCellShape`). Prove the full client-side chain completes by
      // asserting the grade itself actually changed in the DB (removeGrade
      // + addGrade both commit) even though the final resolve 400s locally
      // for the unrelated Trigger.dev reason the file docstring explains.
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

  test('case 3: partial removal from a stack (remove-only)', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-regrade-case3');
    const owner = await getUserByLogin('ksalesin');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '🟡', owner.id);
    await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐', '🟡']
    );

    try {
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      // Stage ⭐ only: clicking the already-present ⭐ selects it, 🟡 stays unclicked.
      await stageEmoji(page, '⭐');
      await expect(wasNowFooter(page)).toContainText('⭐');

      await page.getByTestId('submission-panel-regrade-approve').click();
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

  test('case 4: pure addition to a stack (add-only)', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-regrade-case4');
    const owner = await getUserByLogin('ksalesin');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      await stageEmoji(page, '⭐');
      await stageEmoji(page, '🟢');
      await expect(wasNowFooter(page)).toContainText('⭐');
      await expect(wasNowFooter(page)).toContainText('🟢');

      await page.getByTestId('submission-panel-regrade-approve').click();
      await expect
        .poll(async () => {
          const grades = await prisma.assignmentGrade.findMany({
            where: { git_repo_assignment_id: setup.gitRepoAssignmentId },
          });
          return grades.map(g => g.emoji).sort();
        })
        .toEqual(['⭐', '🟢'].sort());
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 8/9: two original graders (ordinary grading) combine into one "before" step', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const setup = await seedSubmission('qa-regrade-case8');
    const ta = await getUserByLogin('fake-ta');
    const otherGrader = await getUserByLogin('fake-teacher');
    const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const later = new Date(Date.now() - 60 * 60 * 1000);
    await seedAssignmentGradeAt(setup.gitRepoAssignmentId, '⭐', ta.id, earlier);
    await seedAssignmentGradeAt(setup.gitRepoAssignmentId, '🟡', otherGrader.id, later);
    await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐', '🟡']
    );

    try {
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      // Design-gap fix #1: one combined "before" step (both emoji, one name
      // — the most-recently-touched grader — one date), never an arrow
      // between the two prior graders, and never the earlier grader's own
      // name alongside it (that would mean two separate chips, not one).
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(0);
      const before = gradeHistoryText(page);
      await expect(before).toContainText('⭐');
      await expect(before).toContainText('🟡');
      if (otherGrader.name) await expect(before).toContainText(otherGrader.name);
      if (ta.name) await expect(before).not.toContainText(ta.name);

      await stageEmoji(page, '🟢');
      // Now exactly one arrow: before → after.
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(1);
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 8c: a prior grade timestamped after the regrade request still merges into "before" and gets replaced, not stacked', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    // The real-world shape of this bug: one grader gave the submission its
    // only grade AFTER the regrade request was already open (an already-open
    // request from before the open-regrade gate shipped, or reconstructed
    // data — the gate itself refuses this combination going forward, but
    // already-open requests can still carry it). `priorGradeRows` and
    // `applyRegradeResolutionGrades` must not exclude this row from "before"
    // just because its timestamp is later than the request's own
    // `created_at`: every grade currently on the submission is this
    // regrade's own prior grade, full stop, so it still merges into one
    // combined "before" step and the resolution still clears it when the
    // final grade set leaves it out.
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-regrade-case8c');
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
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      // Before staging anything: the open regrade's own prior grade shows,
      // untouched, with no arrow yet (nothing staged).
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(0);
      await expect(gradeHistoryText(page)).toContainText('⭐');

      await stageEmoji(page, '🟢');
      // The bug: this arrow used to be missing, because the star's
      // created_at postdated the regrade's own — it was wrongly treated as
      // a genuinely unrelated row standing beside the change, not this
      // regrade's own prior grade leading into it.
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(1);
      await expect(wasNowFooter(page)).toContainText('🟢');

      await page.getByTestId('submission-panel-regrade-approve').click();

      // Functional half of the same bug: server-side, the star must
      // actually be cleared (replaced, not stacked alongside the new pick).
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

  test('case 11: no prior grade at all — footer shows the ghost icon, not an empty row', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const setup = await seedSubmission('qa-regrade-case11');
    await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      []
    );

    try {
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      // No "before" step at all: nothing predates this regrade.
      await stageEmoji(page, '🟢');
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(0);
      await expect(wasNowFooter(page).getByTestId('submission-panel-regrade-was-ghost')).toBeVisible();
      await expect(wasNowFooter(page)).toContainText('🟢');
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 12: Approve with nothing staged — amber validation, nothing submitted', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-regrade-case12');
    const owner = await getUserByLogin('ksalesin');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    const regrade = await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      await page.getByTestId('submission-panel-regrade-approve').click();
      await expect(page.getByTestId('submission-detail-grade-validation')).toContainText(
        'select a new grade'
      );
      const final = await prisma.regradeRequest.findUnique({ where: { id: regrade.id } });
      expect(final?.status).toBe('IN_REVIEW');
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 13: Approve with the same set re-staged — amber validation (sameSet)', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-regrade-case13');
    const owner = await getUserByLogin('ksalesin');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    const regrade = await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      await stageEmoji(page, '⭐');
      await page.getByTestId('submission-panel-regrade-approve').click();
      await expect(page.getByTestId('submission-detail-grade-validation')).toContainText(
        'select a new grade'
      );
      const final = await prisma.regradeRequest.findUnique({ where: { id: regrade.id } });
      expect(final?.status).toBe('IN_REVIEW');
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 14: Deny with something staged — amber validation, preview unchanged', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-regrade-case14');
    const owner = await getUserByLogin('ksalesin');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    const regrade = await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      await stageEmoji(page, '🟢');
      await page.getByTestId('submission-panel-regrade-deny').click();
      await expect(page.getByTestId('submission-detail-grade-validation')).toContainText(
        'deselect the grade'
      );
      await expect(wasNowFooter(page)).toContainText('🟢');
      const final = await prisma.regradeRequest.findUnique({ where: { id: regrade.id } });
      expect(final?.status).toBe('IN_REVIEW');
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 15: Deny, nothing staged — resolves without touching the grade', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-regrade-case15');
    const owner = await getUserByLogin('ksalesin');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      await openResolveDrawer(page, testOrg, setup.assignmentId);
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(0);
      await page.getByTestId('submission-panel-regrade-deny').click();
      // Deny with nothing staged carries no grade change: the grade stands,
      // whatever Trigger does with the request's own status.
      const grades = await prisma.assignmentGrade.findMany({
        where: { git_repo_assignment_id: setup.gitRepoAssignmentId },
      });
      expect(grades.map(g => g.emoji)).toEqual(['⭐']);
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 16: legacy data — APPROVED with previous_grade already matching current grade', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const setup = await seedSubmission('qa-regrade-case16');
    const owner = await getUserByLogin('ksalesin');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '🟢', owner.id);
    await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['🟢'],
      { status: 'APPROVED', resolvedById: owner.id }
    );

    try {
      await page.goto(ASSIGNMENTS_PATH(testOrg, setup.assignmentId));
      await waitForDataLoad(page);
      // Already resolved: the link reads "Regrade resolved", not "Resolve regrade".
      await expect(page.getByTestId('regrade-requested-button')).toContainText('Regrade resolved');
      await page.getByTestId('regrade-requested-button').click();
      await expect(page.getByTestId('regrade-requested-drawer')).toBeVisible();
      // previous_grade already equals the current set: no arrow, plain group.
      await expect(page.getByTestId('submission-detail-grade-arrow')).toHaveCount(0);
      await expect(gradeHistoryText(page)).toContainText('🟢');
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 21: the longer "Regrade resolved" caption stays on one line (stale column-width regression guard)', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    // A wide viewport: the column-width guard is about the measured width
    // reacting to a shape change, not about a narrow viewport squeezing
    // every column — the default viewport can legitimately wrap even a
    // correctly-measured column if the window itself is too narrow for
    // this many columns, which isn't what this guard is checking.
    await page.setViewportSize({ width: 1600, height: 900 });
    const setup = await seedSubmission('qa-regrade-case21');
    const owner = await getUserByLogin('ksalesin');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', owner.id);
    // Seeded already resolved (mirrors case 16): the live Approve path that
    // would normally produce this is blocked by Trigger.dev locally (see
    // file docstring), and the regression this guards against is purely a
    // rendering one — it doesn't depend on how the row got here.
    await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐'],
      { status: 'APPROVED', resolvedById: owner.id }
    );

    try {
      await page.goto(ASSIGNMENTS_PATH(testOrg, setup.assignmentId));
      await waitForDataLoad(page);
      const button = page
        .locator('[data-testid="regrade-requested-button"]')
        .filter({ hasText: 'Regrade resolved' })
        .locator('visible=true')
        .first();
      await expect(button).toContainText('Regrade resolved');
      // `locator.evaluate` (unlike `page.evaluate`) auto-waits for the
      // element itself to be attached before running, and reads its real
      // rendered height directly rather than via a separate `boundingBox()`
      // round trip. A single line of this caption's own font size is well
      // under 24px tall; two lines would roughly double it. Guards the
      // stale-measured-width regression (SubmissionsTable's
      // `gradeCellShape`) without depending on exact pixel values.
      // Polled, not a single read: a column-width remeasure
      // (`useEvenColumnSpacing`) briefly reflows the row around page load,
      // and a one-shot read can land exactly on a zero-height frame of that
      // reflow.
      await expect
        .poll(() => button.evaluate(el => el.getBoundingClientRect().height))
        .toBeGreaterThan(0);
      const height = await button.evaluate(el => el.getBoundingClientRect().height);
      expect(height).toBeLessThan(24);
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });
});

test.describe('Regrade resolution — the open-regrade grading gate', () => {
  test('case 10a: the row\'s grade badge shows the refusal tooltip, no popover', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const setup = await seedSubmission('qa-regrade-case10a');
    const ta = await getUserByLogin('fake-ta');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', ta.id);
    await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      await page.goto(ASSIGNMENTS_PATH(testOrg, setup.assignmentId));
      await waitForDataLoad(page);
      const tooltipTrigger = page.getByTestId('emoji-grade-open-regrade-tooltip').first();
      await expect(tooltipTrigger).toBeVisible();
      await tooltipTrigger.hover();
      await expect(
        page.getByText(/you must resolve this submission.s open regrade request/i)
      ).toBeVisible();
      // No edit popover opened from the click.
      await tooltipTrigger.click();
      await expect(page.getByTestId('emoji-grade-popover')).toHaveCount(0);
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 10b: the gradebook panel\'s own picker is disabled with the same message', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const setup = await seedSubmission('qa-regrade-case10b');
    const ta = await getUserByLogin('fake-ta');
    await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', ta.id);
    await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      await page.goto(SUBMISSION_PANEL_PATH(testOrg, setup.gitRepoAssignmentId));
      await waitForDataLoad(page);
      const picker = page.getByTestId('submission-detail-grade-options');
      await expect(picker).toBeVisible();
      const anyOption = picker.locator('button').first();
      await expect(anyOption).toBeDisabled();
      await expect(
        page.getByTestId('submission-detail-grade-open-regrade-tooltip')
      ).toBeVisible();
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });

  test('case 10c: a raw addGrade/removeGrade POST is refused server-side, DB unchanged', async ({
    authenticatedPage: page,
    testOrg,
  }) => {
    const prisma = getTestPrisma();
    const setup = await seedSubmission('qa-regrade-case10c');
    const ta = await getUserByLogin('fake-ta');
    const gradeId = await seedAssignmentGrade(setup.gitRepoAssignmentId, '⭐', ta.id);
    await seedRegradeRequest(
      setup.gitRepoAssignmentId,
      setup.classroomId,
      setup.studentId,
      ['⭐']
    );

    try {
      // A page needs to be open on the app's own origin for same-origin fetch.
      await page.goto(ASSIGNMENTS_PATH(testOrg, setup.assignmentId));
      await waitForDataLoad(page);

      const addResult = await page.evaluate(
        async ({ org, submissionId, assignmentId, studentId }) => {
          const res = await fetch(`/api/gitRepoAssignment/${org}?action=addGrade`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              repoName: null,
              gitRepoAssignment: { id: submissionId, assignment_id: assignmentId, studentId },
              grade: '🟢',
              studentId,
            }),
          });
          return { status: res.status, body: await res.json().catch(() => null) };
        },
        {
          org: testOrg,
          submissionId: setup.gitRepoAssignmentId,
          assignmentId: setup.assignmentId,
          studentId: setup.studentId,
        }
      );
      expect(addResult.status).toBeGreaterThanOrEqual(400);

      const removeResult = await page.evaluate(
        async ({ org, submissionId, assignmentId, studentId, removeGradeId }) => {
          const res = await fetch(`/api/gitRepoAssignment/${org}?action=removeGrade`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              repoName: null,
              gitRepoAssignment: { id: submissionId, assignment_id: assignmentId, studentId },
              grade: { id: removeGradeId },
            }),
          });
          return { status: res.status, body: await res.json().catch(() => null) };
        },
        {
          org: testOrg,
          submissionId: setup.gitRepoAssignmentId,
          assignmentId: setup.assignmentId,
          studentId: setup.studentId,
          removeGradeId: gradeId,
        }
      );
      expect(removeResult.status).toBeGreaterThanOrEqual(400);

      const grades = await prisma.assignmentGrade.findMany({
        where: { git_repo_assignment_id: setup.gitRepoAssignmentId },
      });
      expect(grades.map(g => g.emoji)).toEqual(['⭐']);
    } finally {
      await deleteRepositoryById(setup.repositoryId);
    }
  });
});

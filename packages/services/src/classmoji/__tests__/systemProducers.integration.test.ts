/**
 * The system rows the webhook tasks get from the services that save their
 * changes, against a REAL Postgres: a push setting a REPO-mode submission's
 * first time (`recordPush`), an issue webhook's submission state
 * (`recordIssueSubmissionState`), a deleted issue's submission
 * (`deleteForDeletedIssue`), an accepted invite (`acceptPendingInvite`), and
 * an installation change in every classroom of the organization
 * (`setInstallationIdIfDifferent`, `recordInstallationChange`).
 *
 * For each: the row's exact shape next to the saved state, a redelivery that
 * writes no second row, a change of nothing that writes none, a classroom of
 * another organization that never gets one, and a failed audit write that
 * leaves the change and the answer as they were.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the classrooms cascades their audit rows). Skipped unless
 * DATABASE_URL names a LOCAL, non-shared database.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';

/** Set to make the next system rows' inserts fail (the real retry-then-miss policy). */
const auditDown = vi.hoisted(() => ({ on: false }));
vi.mock('../audit.service.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../audit.service.ts')>();
  return {
    ...real,
    recordSystem: (input: Parameters<typeof real.recordSystem>[0]) =>
      auditDown.on
        ? real.recordSystemWith(async () => {
            throw new Error('audit insert refused');
          }, input)
        : real.recordSystem(input),
  };
});

const gitRepoAssignmentService = await import('../gitRepoAssignment.service.ts');
const classroomMembershipService = await import('../classroomMembership.service.ts');
const gitOrganizationService = await import('../gitOrganization.service.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const HOUR = 3_600_000;

describe.skipIf(!RUN)('system rows of webhook and scheduled changes (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const orgIds: string[] = [];
  const userIds: string[] = [];
  let count = 0;

  const makeOrg = async () => {
    count += 1;
    const providerId = `sysprod-${suite}-${count}`;
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: providerId, login: providerId },
    });
    orgIds.push(org.id);
    return org;
  };

  const makeClassroom = async (orgId: string) => {
    count += 1;
    const tag = `${suite}-${count}`;
    const classroom = await prisma.classroom.create({
      data: {
        slug: `sysprod-${tag}`,
        git_org_id: orgId,
        name: `System producers ${tag}`,
        content_namespace: `sysprod-${tag}`,
        content_repo: `content-sysprod-${tag}`,
      },
    });
    const mod = await prisma.module.create({
      data: { classroom_id: classroom.id, title: `Module ${tag}`, is_published: true },
    });
    const repository = await prisma.repository.create({
      data: {
        classroom_id: classroom.id,
        title: `lab-${tag}`,
        template: 'org/lab',
        type: 'INDIVIDUAL',
      },
    });
    return { classroom, moduleId: mod.id, repositoryId: repository.id };
  };

  const makeStudent = async (classroomId: string, accepted = false) => {
    const user = await prisma.user.create({
      data: { email: `sysprod-${randomUUID().slice(0, 8)}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(user.id);
    const membership = await prisma.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: user.id,
        role: 'STUDENT',
        has_accepted_invite: accepted,
      },
    });
    return { userId: user.id, membershipId: membership.id };
  };

  const makeAssignment = (
    moduleId: string,
    repositoryId: string,
    deadline: Date | null,
    submissionMode: 'REPO' | 'ISSUE' = 'REPO'
  ) =>
    prisma.assignment.create({
      data: {
        module_id: moduleId,
        type: 'REPO',
        repository_id: repositoryId,
        title: `Lab ${randomUUID().slice(0, 6)}`,
        is_published: true,
        submission_mode: submissionMode,
        student_deadline: deadline,
      },
    });

  const makeRepo = (classroomId: string, repositoryId: string, studentId: string) =>
    prisma.gitRepo.create({
      data: {
        provider: 'GITHUB',
        provider_id: `sysprod-${randomUUID()}`,
        name: `lab-${randomUUID().slice(0, 6)}`,
        classroom_id: classroomId,
        repository_id: repositoryId,
        student_id: studentId,
      },
    });

  const makeSubmission = (
    gitRepoId: string,
    assignmentId: string,
    closedAt: Date | null,
    providerId: string | null = null
  ) =>
    prisma.gitRepoAssignment.create({
      data: {
        provider: 'GITHUB',
        provider_id: providerId,
        git_repo_id: gitRepoId,
        assignment_id: assignmentId,
        status: closedAt ? 'CLOSED' : 'OPEN',
        closed_at: closedAt,
      },
    });

  const rowsIn = (classroomId: string) =>
    prisma.auditLog.findMany({
      where: { classroom_id: classroomId },
      orderBy: { timestamp: 'asc' },
    });

  /** Run `fn` with system-row inserts failing; answers its result and the audit_miss lines. */
  const withAuditDown = async <T>(fn: () => Promise<T>) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    auditDown.on = true;
    try {
      return { value: await fn(), misses: logged.mock.calls.filter(c => c[0] === 'audit_miss') };
    } finally {
      auditDown.on = false;
      logged.mockRestore();
    }
  };

  beforeAll(async () => {
    // Nothing to set up beyond the per-test fixtures.
  });

  afterAll(async () => {
    await prisma.classroom.deleteMany({ where: { git_org_id: { in: orgIds } } }).catch(() => {});
    await prisma.gitOrganization.deleteMany({ where: { id: { in: orgIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  describe('recordPush with a system source', () => {
    it('writes one row per submission it set, in the repo classroom only', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const y = await makeClassroom((await makeOrg()).id);
      const { userId } = await makeStudent(x.classroom.id);
      const onTime = await makeAssignment(
        x.moduleId,
        x.repositoryId,
        new Date(Date.now() + 24 * HOUR)
      );
      const late = await makeAssignment(
        x.moduleId,
        x.repositoryId,
        new Date(Date.now() - 24 * HOUR)
      );
      const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
      const subOnTime = await makeSubmission(repo.id, onTime.id, null);
      const subLate = await makeSubmission(repo.id, late.id, null);
      const pushedAt = new Date(Date.now() - HOUR);

      const touched = await gitRepoAssignmentService.recordPush(repo.id, pushedAt, {
        source: 'webhook-git_repo_push_handler',
        sender: 'octo-student',
      });

      expect(touched.map(t => t.id).sort()).toEqual([subOnTime.id, subLate.id].sort());
      const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({
        where: { id: subOnTime.id },
      });
      expect(saved).toMatchObject({ status: 'CLOSED', closed_at: pushedAt });

      const rows = await rowsIn(x.classroom.id);
      expect(rows).toHaveLength(2);
      const byResource = new Map(rows.map(row => [row.resource_id, row]));
      expect(byResource.get(subOnTime.id)).toMatchObject({
        user_id: null,
        role: null,
        action: 'UPDATE',
        resource_type: 'GIT_REPO_ASSIGNMENT',
        data: {
          actor: 'system',
          tool: 'webhook-git_repo_push_handler',
          event: 'push_submission',
          git_repo_id: repo.id,
          assignment_id: onTime.id,
          closed_at: pushedAt.toISOString(),
          late: false,
          sender: 'octo-student',
        },
      });
      expect(byResource.get(subLate.id)?.data).toMatchObject({
        assignment_id: late.id,
        late: true,
      });
      expect(await rowsIn(y.classroom.id)).toEqual([]);
    });

    it('writes nothing for a redelivered push, or one that changes nothing', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { userId } = await makeStudent(x.classroom.id);
      const assignment = await makeAssignment(x.moduleId, x.repositoryId, null);
      const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
      await makeSubmission(repo.id, assignment.id, null);
      const pushedAt = new Date(Date.now() - HOUR);
      const system = { source: 'gitlab-poll-pushes' };

      expect(await gitRepoAssignmentService.recordPush(repo.id, pushedAt, system)).toHaveLength(1);
      // The same push again, and an older one delivered late: nothing moves.
      expect(await gitRepoAssignmentService.recordPush(repo.id, pushedAt, system)).toEqual([]);
      expect(
        await gitRepoAssignmentService.recordPush(repo.id, new Date(Date.now() - 2 * HOUR), system)
      ).toEqual([]);

      const rows = await rowsIn(x.classroom.id);
      expect(rows).toHaveLength(1);
      // No Github sender on a poll: the row carries none.
      expect(rows[0].data).not.toHaveProperty('sender');
      expect(rows[0].data).toMatchObject({ tool: 'gitlab-poll-pushes' });
    });

    it('a push that moves an ungraded submission writes no row; its first time did', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { userId } = await makeStudent(x.classroom.id);
      const assignment = await makeAssignment(x.moduleId, x.repositoryId, null);
      const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
      const sub = await makeSubmission(repo.id, assignment.id, null);
      const system = { source: 'webhook-git_repo_push_handler' };
      const first = new Date(Date.now() - 2 * HOUR);
      const later = new Date(Date.now() - HOUR);

      expect(await gitRepoAssignmentService.recordPush(repo.id, first, system)).toHaveLength(1);
      // The later push moves the time (the submission keeps one time) and is answered.
      expect(await gitRepoAssignmentService.recordPush(repo.id, later, system)).toEqual([
        { id: sub.id },
      ]);
      const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({ where: { id: sub.id } });
      expect(saved.closed_at).toEqual(later);

      const rows = await rowsIn(x.classroom.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].data).toMatchObject({ closed_at: first.toISOString(), late: false });
    });

    it('a failed audit write leaves the submission set and the answer the same', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { userId } = await makeStudent(x.classroom.id);
      const assignment = await makeAssignment(x.moduleId, x.repositoryId, null);
      const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
      const sub = await makeSubmission(repo.id, assignment.id, null);
      const pushedAt = new Date(Date.now() - HOUR);

      const { value, misses } = await withAuditDown(() =>
        gitRepoAssignmentService.recordPush(repo.id, pushedAt, { source: 'gitlab-poll-pushes' })
      );
      expect(value).toEqual([{ id: sub.id }]);
      expect(misses).toHaveLength(1);
      const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({ where: { id: sub.id } });
      expect(saved).toMatchObject({ status: 'CLOSED', closed_at: pushedAt });
      expect(await rowsIn(x.classroom.id)).toEqual([]);
    });

    it('writes nothing without a system source', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { userId } = await makeStudent(x.classroom.id);
      const assignment = await makeAssignment(x.moduleId, x.repositoryId, null);
      const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
      await makeSubmission(repo.id, assignment.id, null);

      expect(
        await gitRepoAssignmentService.recordPush(repo.id, new Date(Date.now() - HOUR))
      ).toHaveLength(1);
      expect(await rowsIn(x.classroom.id)).toEqual([]);
    });
  });

  describe('recordIssueSubmissionState', () => {
    const closed = (sender?: string) => ({
      source: 'webhook-git_repo_assignment_closed_handler',
      event: 'issue_closed' as const,
      ...(sender ? { sender } : {}),
    });
    const reopened = {
      source: 'webhook-git_repo_assignment_reopened_handler',
      event: 'issue_reopened' as const,
    };

    const issueSubmission = async (state: { status: 'OPEN' | 'CLOSED'; closedAt: Date | null }) => {
      const x = await makeClassroom((await makeOrg()).id);
      const { userId } = await makeStudent(x.classroom.id);
      const assignment = await makeAssignment(x.moduleId, x.repositoryId, null, 'ISSUE');
      const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
      const sub = await prisma.gitRepoAssignment.create({
        data: {
          provider: 'GITHUB',
          provider_id: `issue-${randomUUID()}`,
          git_repo_id: repo.id,
          assignment_id: assignment.id,
          status: state.status,
          closed_at: state.closedAt,
        },
      });
      return { x, repo, assignment, sub };
    };

    it('closes an open submission, records the transition, and answers the update', async () => {
      const { x, repo, assignment, sub } = await issueSubmission({
        status: 'OPEN',
        closedAt: null,
      });
      const y = await makeClassroom((await makeOrg()).id);
      const closedAt = '2026-11-20T10:00:00.000Z';

      const updated = await gitRepoAssignmentService.recordIssueSubmissionState(
        sub.id,
        { status: 'CLOSED', closed_at: closedAt },
        closed('octo-student')
      );

      // What `update` answers: the row with its assignment and repo.
      expect(updated).toMatchObject({
        id: sub.id,
        status: 'CLOSED',
        closed_at: new Date(closedAt),
        assignment: { id: assignment.id },
        git_repo: { id: repo.id },
      });
      const rows = await rowsIn(x.classroom.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        user_id: null,
        role: null,
        action: 'UPDATE',
        resource_type: 'GIT_REPO_ASSIGNMENT',
        resource_id: sub.id,
        data: {
          actor: 'system',
          tool: 'webhook-git_repo_assignment_closed_handler',
          event: 'issue_closed',
          git_repo_id: repo.id,
          assignment_id: assignment.id,
          previous_status: 'OPEN',
          status: 'CLOSED',
          previous_closed_at: null,
          closed_at: closedAt,
          sender: 'octo-student',
        },
      });
      expect(await rowsIn(y.classroom.id)).toEqual([]);
    });

    it('a repeated close changes nothing and records nothing', async () => {
      const closedAt = new Date('2026-11-20T10:00:00.000Z');
      const { x, sub } = await issueSubmission({ status: 'CLOSED', closedAt });
      const again = await gitRepoAssignmentService.recordIssueSubmissionState(
        sub.id,
        { status: 'CLOSED', closed_at: closedAt.toISOString() },
        closed()
      );
      expect(again).toMatchObject({ status: 'CLOSED', closed_at: closedAt });
      expect(await rowsIn(x.classroom.id)).toEqual([]);
    });

    it('close, reopen, close: one row each, each from the state it replaced', async () => {
      const { x, sub } = await issueSubmission({ status: 'OPEN', closedAt: null });
      const first = '2026-11-20T10:00:00.000Z';
      const second = '2026-11-21T09:00:00.000Z';
      const run = gitRepoAssignmentService.recordIssueSubmissionState;

      await run(sub.id, { status: 'CLOSED', closed_at: first }, closed());
      await run(sub.id, { status: 'OPEN', closed_at: null }, reopened);
      await run(sub.id, { status: 'CLOSED', closed_at: second }, closed());

      const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({ where: { id: sub.id } });
      expect(saved).toMatchObject({ status: 'CLOSED', closed_at: new Date(second) });
      const rows = await rowsIn(x.classroom.id);
      expect(rows.map(row => row.data)).toMatchObject([
        { event: 'issue_closed', previous_status: 'OPEN', status: 'CLOSED', closed_at: first },
        {
          event: 'issue_reopened',
          previous_status: 'CLOSED',
          status: 'OPEN',
          previous_closed_at: first,
          closed_at: null,
        },
        { event: 'issue_closed', previous_status: 'OPEN', status: 'CLOSED', closed_at: second },
      ]);
    });

    it('a close and a reopen delivered together leave rows that agree with the final state', async () => {
      const { x, sub } = await issueSubmission({ status: 'OPEN', closedAt: null });
      const run = gitRepoAssignmentService.recordIssueSubmissionState;
      await Promise.all([
        run(sub.id, { status: 'CLOSED', closed_at: '2026-11-20T10:00:00.000Z' }, closed()),
        run(sub.id, { status: 'OPEN', closed_at: null }, reopened),
      ]);
      const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({ where: { id: sub.id } });
      const rows = (await rowsIn(x.classroom.id)).map(
        row => row.data as { previous_status: string; status: string }
      );
      // However they interleave: each row starts where the last one ended,
      // and the last one ends at the stored state.
      let state = 'OPEN';
      for (const row of rows) {
        expect(row.previous_status).toBe(state);
        state = row.status;
      }
      expect(state).toBe(saved.status);
    });

    it('CLOSED without a closed_at leaves the time alone and records the status change', async () => {
      const { x, sub } = await issueSubmission({ status: 'OPEN', closedAt: null });
      await gitRepoAssignmentService.recordIssueSubmissionState(
        sub.id,
        { status: 'CLOSED' },
        closed()
      );
      const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({ where: { id: sub.id } });
      expect(saved).toMatchObject({ status: 'CLOSED', closed_at: null });
      const [row] = await rowsIn(x.classroom.id);
      expect(row.data).toMatchObject({
        previous_status: 'OPEN',
        status: 'CLOSED',
        previous_closed_at: null,
        closed_at: null,
      });

      // The same again: nothing changes, nothing more is recorded.
      await gitRepoAssignmentService.recordIssueSubmissionState(
        sub.id,
        { status: 'CLOSED' },
        closed()
      );
      expect(await rowsIn(x.classroom.id)).toHaveLength(1);
    });

    it('a NULL closed_at is not the same as a new close time', async () => {
      const { x, sub } = await issueSubmission({ status: 'CLOSED', closedAt: null });
      await gitRepoAssignmentService.recordIssueSubmissionState(
        sub.id,
        { status: 'CLOSED', closed_at: '2026-11-21T09:00:00.000Z' },
        closed()
      );
      const [row] = await rowsIn(x.classroom.id);
      expect(row.data).toMatchObject({
        previous_status: 'CLOSED',
        status: 'CLOSED',
        previous_closed_at: null,
        closed_at: '2026-11-21T09:00:00.000Z',
      });
    });

    it('an unknown id fails as the update does, and records nothing', async () => {
      await expect(
        gitRepoAssignmentService.recordIssueSubmissionState(
          randomUUID(),
          { status: 'CLOSED', closed_at: null },
          closed()
        )
      ).rejects.toMatchObject({ code: 'P2025' });
    });

    it('a failed audit write leaves the update and its answer as they were', async () => {
      const { x, sub } = await issueSubmission({ status: 'OPEN', closedAt: null });
      const { value, misses } = await withAuditDown(() =>
        gitRepoAssignmentService.recordIssueSubmissionState(
          sub.id,
          { status: 'CLOSED', closed_at: '2026-11-20T10:00:00.000Z' },
          closed()
        )
      );
      expect(value).toMatchObject({ id: sub.id, status: 'CLOSED' });
      expect(misses).toHaveLength(1);
      expect(await rowsIn(x.classroom.id)).toEqual([]);
    });
  });

  describe('deleteForDeletedIssue', () => {
    const system = { source: 'webhook-git_repo_assignment_deleted_handler', sender: 'octo' };

    const gradedSubmission = async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { userId } = await makeStudent(x.classroom.id);
      const grader = await prisma.user.create({
        data: { email: `sysprod-grader-${randomUUID().slice(0, 8)}@example.test` },
        select: { id: true },
      });
      userIds.push(grader.id);
      const assignment = await makeAssignment(x.moduleId, x.repositoryId, null, 'ISSUE');
      const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
      const closedAt = new Date('2026-11-20T10:00:00.000Z');
      const sub = await makeSubmission(repo.id, assignment.id, closedAt, `issue-${randomUUID()}`);
      await prisma.assignmentGrade.create({
        data: { git_repo_assignment_id: sub.id, grader_id: grader.id, emoji: 'score-90' },
      });
      await prisma.gitRepoAssignmentGrader.create({
        data: { git_repo_assignment_id: sub.id, grader_id: grader.id },
      });
      await prisma.regradeRequest.create({
        data: {
          git_repo_assignment_id: sub.id,
          classroom_id: x.classroom.id,
          student_id: userId,
          previous_grade: ['score-90'],
        },
      });
      await prisma.tokenTransaction.createMany({
        data: [-1, 1].map(sign => ({
          classroom_id: x.classroom.id,
          student_id: userId,
          git_repo_assignment_id: sub.id,
          amount: 10 * sign,
          type: sign < 0 ? 'PURCHASE' : 'REFUND',
          hours_purchased: 2 * sign,
          balance_after: 0,
        })),
      });
      return { x, repo, assignment, sub, graderId: grader.id, closedAt };
    };

    it('deletes, then records what went with it in its own classroom', async () => {
      const { x, repo, assignment, sub, graderId, closedAt } = await gradedSubmission();
      const y = await makeClassroom((await makeOrg()).id);

      const deleted = await gitRepoAssignmentService.deleteForDeletedIssue(sub.id, system);

      expect(deleted).toMatchObject({ id: sub.id });
      expect(await prisma.gitRepoAssignment.count({ where: { id: sub.id } })).toBe(0);
      // The counts are what the schema deleted with it.
      const where = { git_repo_assignment_id: sub.id };
      expect(await prisma.regradeRequest.count({ where })).toBe(0);
      expect(await prisma.tokenTransaction.count({ where })).toBe(0);
      expect(await prisma.gitRepoAssignmentGrader.count({ where })).toBe(0);
      const rows = await rowsIn(x.classroom.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        user_id: null,
        role: null,
        action: 'DELETE',
        resource_type: 'GIT_REPO_ASSIGNMENT',
        resource_id: sub.id,
      });
      expect(rows[0].data).toEqual({
        actor: 'system',
        tool: 'webhook-git_repo_assignment_deleted_handler',
        event: 'issue_deleted',
        git_repo_id: repo.id,
        assignment_id: assignment.id,
        status: 'CLOSED',
        closed_at: closedAt.toISOString(),
        grades: [{ emoji: 'score-90', grader_id: graderId }],
        grades_count: 1,
        graders_count: 1,
        regrade_requests_count: 1,
        token_transactions_count: 2,
        analytics_snapshot_count: 0,
        submission_feedback_count: 0,
        sender: 'octo',
      });
      expect(await rowsIn(y.classroom.id)).toEqual([]);
    });

    it('a submission already gone fails as the delete does, and records nothing', async () => {
      const { x, sub } = await gradedSubmission();
      await gitRepoAssignmentService.deleteForDeletedIssue(sub.id, system);
      await expect(
        gitRepoAssignmentService.deleteForDeletedIssue(sub.id, system)
      ).rejects.toMatchObject({ code: 'P2025' });
      expect(await rowsIn(x.classroom.id)).toHaveLength(1);
    });

    it('a failed audit write leaves the delete and its answer as they were', async () => {
      const { x, sub } = await gradedSubmission();
      const { value, misses } = await withAuditDown(() =>
        gitRepoAssignmentService.deleteForDeletedIssue(sub.id, system)
      );
      expect(value).toMatchObject({ id: sub.id });
      expect(misses).toHaveLength(1);
      expect(await prisma.gitRepoAssignment.count({ where: { id: sub.id } })).toBe(0);
      expect(await rowsIn(x.classroom.id)).toEqual([]);
    });
  });

  /**
   * The row locks of the webhook transactions, against another transaction
   * held open on the same submission. A grade insert takes a key-share lock
   * on the submission it references (its foreign key), as every insert of a
   * grade, token transaction, grader or regrade request does: a push and an
   * issue close lock the row FOR NO KEY UPDATE, the strength their UPDATE
   * takes, so they go through while it is held, and two of them on one row
   * still run one after the other. A deleted issue's DELETE (FOR UPDATE)
   * waits for it.
   */
  // Each test may let a held transaction go only after HOLD_BOUND_MS (a lock
  // that waits): long enough to fail on its assertions, not on the timeout.
  describe(
    'webhook row locks against an open transaction on the submission',
    { timeout: 20_000 },
    () => {
      /** Longest a held transaction stays open before it is let go regardless. */
      const HOLD_BOUND_MS = 4_000;

      /** A transaction kept open after `body` ran in it, until `release()`. */
      const holdOpen = async (body: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
        let release!: () => void;
        const released = new Promise<void>(resolve => (release = resolve));
        let ready!: () => void;
        const started = new Promise<void>(resolve => (ready = resolve));
        const done = prisma.$transaction(
          async tx => {
            await body(tx);
            ready();
            await released;
          },
          { maxWait: 10_000, timeout: HOLD_BOUND_MS + 20_000 }
        );
        await Promise.race([started, done]);
        return { release, done };
      };

      /** Hold a grade insert on `submissionId` open (its key-share lock on the row). */
      const holdGradeInsert = (submissionId: string) =>
        holdOpen(tx =>
          tx.assignmentGrade.create({
            data: { git_repo_assignment_id: submissionId, emoji: 'score-100' },
          })
        );

      /**
       * Does a FOR UPDATE on the row fail at once (lock_timeout, 55P03)? The
       * check that the held transaction really holds a lock FOR UPDATE waits
       * behind.
       */
      const forUpdateRefused = async (submissionId: string) => {
        try {
          await prisma.$transaction(async tx => {
            await tx.$executeRaw`SET LOCAL lock_timeout = '300ms'`;
            await tx.$queryRaw`SELECT id FROM git_repo_assignments WHERE id = ${submissionId} FOR UPDATE`;
          });
          return false;
        } catch (error) {
          const text = `${(error as Error)?.message ?? ''} ${JSON.stringify(error)}`;
          return /55P03|lock timeout/.test(text);
        }
      };

      /**
       * Run `call` while `holder` is open; let the holder go once `call` settles,
       * or after HOLD_BOUND_MS. Answers the result, how long it took, and whether
       * it settled while the holder was still open.
       */
      const whileHeld = async <T>(
        holder: { release: () => void; done: Promise<unknown> },
        call: () => Promise<T>
      ) => {
        let letGo = false;
        const bound = setTimeout(() => {
          letGo = true;
          holder.release();
        }, HOLD_BOUND_MS);
        const start = performance.now();
        try {
          const value = await call();
          return { value, ms: performance.now() - start, settledWhileHeld: !letGo };
        } finally {
          clearTimeout(bound);
          holder.release();
          await holder.done;
        }
      };

      const pushSubmission = async (closedAt: Date | null) => {
        const x = await makeClassroom((await makeOrg()).id);
        const { userId } = await makeStudent(x.classroom.id);
        const assignment = await makeAssignment(x.moduleId, x.repositoryId, null);
        const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
        const sub = await makeSubmission(repo.id, assignment.id, closedAt);
        return { x, repo, sub };
      };

      const openIssueSubmission = async () => {
        const x = await makeClassroom((await makeOrg()).id);
        const { userId } = await makeStudent(x.classroom.id);
        const assignment = await makeAssignment(x.moduleId, x.repositoryId, null, 'ISSUE');
        const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
        const sub = await makeSubmission(repo.id, assignment.id, null, `issue-${randomUUID()}`);
        return { x, sub };
      };

      const close = {
        source: 'webhook-git_repo_assignment_closed_handler',
        event: 'issue_closed' as const,
      };

      it('a push sets a submission while a grade insert on it is open, without waiting', async () => {
        const { x, repo, sub } = await pushSubmission(null);
        const pushedAt = new Date(Date.now() - HOUR);
        const holder = await holdGradeInsert(sub.id);
        expect(await forUpdateRefused(sub.id)).toBe(true);

        const { value, ms, settledWhileHeld } = await whileHeld(holder, () =>
          gitRepoAssignmentService.recordPush(repo.id, pushedAt, {
            source: 'webhook-git_repo_push_handler',
          })
        );

        expect(settledWhileHeld).toBe(true);
        expect(ms).toBeLessThan(HOLD_BOUND_MS / 2);
        expect(value).toEqual([{ id: sub.id }]);
        const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({ where: { id: sub.id } });
        expect(saved).toMatchObject({ status: 'CLOSED', closed_at: pushedAt });
        expect((await rowsIn(x.classroom.id)).map(row => row.resource_id)).toEqual([sub.id]);
      });

      it('an issue close goes through while a grade insert on it is open, without waiting', async () => {
        const { x, sub } = await openIssueSubmission();
        const closedAt = '2026-11-20T10:00:00.000Z';
        const holder = await holdGradeInsert(sub.id);
        expect(await forUpdateRefused(sub.id)).toBe(true);

        const { value, ms, settledWhileHeld } = await whileHeld(holder, () =>
          gitRepoAssignmentService.recordIssueSubmissionState(
            sub.id,
            { status: 'CLOSED', closed_at: closedAt },
            close
          )
        );

        expect(settledWhileHeld).toBe(true);
        expect(ms).toBeLessThan(HOLD_BOUND_MS / 2);
        expect(value).toMatchObject({ status: 'CLOSED', closed_at: new Date(closedAt) });
        const rows = await rowsIn(x.classroom.id);
        expect(rows.map(row => row.data)).toMatchObject([
          { event: 'issue_closed', previous_status: 'OPEN', status: 'CLOSED' },
        ]);
      });

      it('two closes of one row still run one after the other: one row for the one transition', async () => {
        const { x, sub } = await openIssueSubmission();
        const closedAt = '2026-11-20T10:00:00.000Z';
        // Another writer of the row holds its lock: both closes queue behind it.
        const holder = await holdOpen(
          tx =>
            tx.$queryRaw`SELECT id FROM git_repo_assignments WHERE id = ${sub.id} FOR NO KEY UPDATE`
        );
        const settled: string[] = [];
        const run = (name: string) =>
          gitRepoAssignmentService
            .recordIssueSubmissionState(sub.id, { status: 'CLOSED', closed_at: closedAt }, close)
            .finally(() => settled.push(name));
        const both = Promise.all([run('a'), run('b')]);
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(settled).toEqual([]);
        holder.release();
        await holder.done;
        await both;

        const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({ where: { id: sub.id } });
        expect(saved).toMatchObject({ status: 'CLOSED', closed_at: new Date(closedAt) });
        const rows = await rowsIn(x.classroom.id);
        expect(rows).toHaveLength(1);
        expect(rows[0].data).toMatchObject({ previous_status: 'OPEN', status: 'CLOSED' });
      });

      it('a later push beside an uncommitted grade: its WHERE decides, as without the lock', async () => {
        // Submitted and ungraded; a grade is being inserted when a later push lands.
        const first = new Date(Date.now() - 2 * HOUR);
        const later = new Date(Date.now() - HOUR);
        const { x, repo, sub } = await pushSubmission(first);
        const holder = await holdGradeInsert(sub.id);

        const { value, settledWhileHeld } = await whileHeld(holder, () =>
          gitRepoAssignmentService.recordPush(repo.id, later, {
            source: 'webhook-git_repo_push_handler',
          })
        );

        // The grade was not committed, so the write's `grades: none` still held:
        // the push moved the time (and, as a moved time, wrote no row).
        expect(settledWhileHeld).toBe(true);
        expect(value).toEqual([{ id: sub.id }]);
        const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({
          where: { id: sub.id },
          include: { _count: { select: { grades: true } } },
        });
        expect(saved.closed_at).toEqual(later);
        expect(saved._count.grades).toBe(1);
        expect(await rowsIn(x.classroom.id)).toEqual([]);
      });

      it('a later push after a committed grade: the graded submission stays frozen', async () => {
        const first = new Date(Date.now() - 2 * HOUR);
        const { x, repo, sub } = await pushSubmission(first);
        await prisma.assignmentGrade.create({
          data: { git_repo_assignment_id: sub.id, emoji: 'score-100' },
        });

        expect(
          await gitRepoAssignmentService.recordPush(repo.id, new Date(Date.now() - HOUR), {
            source: 'webhook-git_repo_push_handler',
          })
        ).toEqual([]);
        const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({ where: { id: sub.id } });
        expect(saved.closed_at).toEqual(first);
        expect(await rowsIn(x.classroom.id)).toEqual([]);
      });

      it("a deleted issue's delete waits for the open grade insert, then counts it", async () => {
        const { x, sub } = await openIssueSubmission();
        const holder = await holdGradeInsert(sub.id);
        let settled = false;
        const deleting = gitRepoAssignmentService
          .deleteForDeletedIssue(sub.id, { source: 'webhook-git_repo_assignment_deleted_handler' })
          .finally(() => {
            settled = true;
          });
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(settled).toBe(false);
        holder.release();
        await holder.done;
        await deleting;

        expect(await prisma.gitRepoAssignment.count({ where: { id: sub.id } })).toBe(0);
        const [row] = await rowsIn(x.classroom.id);
        expect(row).toMatchObject({ action: 'DELETE', resource_id: sub.id });
        expect(row.data).toMatchObject({ grades_count: 1 });
      });
    }
  );

  describe('acceptPendingInvite', () => {
    it('accepts a pending invite once and records it on the person', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const y = await makeClassroom((await makeOrg()).id);
      const { userId, membershipId } = await makeStudent(x.classroom.id);
      const system = { source: 'webhook-member_added_handler', sender: 'org-admin' };

      expect(await classroomMembershipService.acceptPendingInvite(membershipId, system)).toEqual({
        accepted: true,
      });
      expect(await classroomMembershipService.acceptPendingInvite(membershipId, system)).toEqual({
        accepted: false,
      });

      const saved = await prisma.classroomMembership.findUniqueOrThrow({
        where: { id: membershipId },
      });
      expect(saved.has_accepted_invite).toBe(true);
      const rows = await rowsIn(x.classroom.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        user_id: null,
        role: null,
        action: 'UPDATE',
        resource_type: 'CLASSROOM_MEMBERSHIP',
        resource_id: userId,
        data: {
          actor: 'system',
          tool: 'webhook-member_added_handler',
          event: 'invite_accepted',
          membership_id: membershipId,
          role: 'STUDENT',
          sender: 'org-admin',
        },
      });
      expect(await rowsIn(y.classroom.id)).toEqual([]);
    });

    it("records for the run's person instead, when it names one", async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { userId, membershipId } = await makeStudent(x.classroom.id);
      await classroomMembershipService.acceptPendingInvite(membershipId, {
        source: 'activate_membership',
        actor: { userId, role: 'OWNER', tool: 'web:join.accept' },
      });
      const [row] = await rowsIn(x.classroom.id);
      // The person's own membership: their role here, not the one the actor carried.
      expect(row).toMatchObject({ user_id: userId, role: 'STUDENT', resource_id: userId });
      expect(row.data).toMatchObject({ tool: 'web:join.accept', event: 'invite_accepted' });
      expect(row.data).not.toHaveProperty('actor');
    });

    it("records for another person only in their gate's classroom; a system row elsewhere", async () => {
      // One organization, two classrooms: the owner of X starts the run, and
      // the student holds a pending membership in both.
      const org = await makeOrg();
      const x = await makeClassroom(org.id);
      const y = await makeClassroom(org.id);
      const { userId, membershipId: inX } = await makeStudent(x.classroom.id);
      const inY = (
        await prisma.classroomMembership.create({
          data: { classroom_id: y.classroom.id, user_id: userId, role: 'STUDENT' },
        })
      ).id;
      const owner = await prisma.user.create({
        data: { email: `sysprod-owner-${randomUUID().slice(0, 8)}-${suite}@example.test` },
        select: { id: true },
      });
      userIds.push(owner.id);
      const audit = {
        source: 'activate_membership',
        actor: { userId: owner.id, role: 'OWNER' as const, tool: 'web:students.add' },
        actorClassroomId: x.classroom.id,
      };

      expect(await classroomMembershipService.acceptPendingInvite(inX, audit)).toEqual({
        accepted: true,
      });
      expect(await classroomMembershipService.acceptPendingInvite(inY, audit)).toEqual({
        accepted: true,
      });

      const [rowX, ...moreX] = await rowsIn(x.classroom.id);
      expect(moreX).toEqual([]);
      expect(rowX).toMatchObject({ user_id: owner.id, role: 'OWNER', resource_id: userId });
      expect(rowX.data).toMatchObject({ tool: 'web:students.add', membership_id: inX });
      // Y: the owner of X holds no role there, so the row names no one.
      const [rowY, ...moreY] = await rowsIn(y.classroom.id);
      expect(moreY).toEqual([]);
      expect(rowY).toMatchObject({ user_id: null, role: null, resource_id: userId });
      expect(rowY.data).toMatchObject({
        actor: 'system',
        tool: 'activate_membership',
        event: 'invite_accepted',
        membership_id: inY,
      });
    });

    it('records a system row for another person whose gate classroom is unknown', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { membershipId } = await makeStudent(x.classroom.id);
      const owner = await prisma.user.create({
        data: { email: `sysprod-owner-${randomUUID().slice(0, 8)}-${suite}@example.test` },
        select: { id: true },
      });
      userIds.push(owner.id);
      await classroomMembershipService.acceptPendingInvite(membershipId, {
        source: 'activate_membership',
        actor: { userId: owner.id, role: 'OWNER', tool: 'web:students.add' },
      });
      const [row, ...more] = await rowsIn(x.classroom.id);
      expect(more).toEqual([]);
      expect(row).toMatchObject({ user_id: null, role: null });
      expect(row.data).toMatchObject({ actor: 'system', tool: 'activate_membership' });
    });

    it('a failed audit write leaves the invite accepted and the answer the same', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { membershipId } = await makeStudent(x.classroom.id);
      const { value, misses } = await withAuditDown(() =>
        classroomMembershipService.acceptPendingInvite(membershipId, {
          source: 'webhook-member_added_handler',
        })
      );
      expect(value).toEqual({ accepted: true });
      expect(misses).toHaveLength(1);
      const saved = await prisma.classroomMembership.findUniqueOrThrow({
        where: { id: membershipId },
      });
      expect(saved.has_accepted_invite).toBe(true);
    });

    it('records nothing for a membership already accepted', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { membershipId } = await makeStudent(x.classroom.id, true);
      expect(
        await classroomMembershipService.acceptPendingInvite(membershipId, {
          source: 'webhook-member_added_handler',
        })
      ).toEqual({ accepted: false });
      expect(await rowsIn(x.classroom.id)).toEqual([]);
    });
  });

  describe('installation changes', () => {
    it('sets a NULL or different id, and answers 0 once it holds that id', async () => {
      const org = await makeOrg();
      const args = { providerId: org.provider_id, installationId: `inst-${suite}-1` };
      expect(await gitOrganizationService.setInstallationIdIfDifferent(args)).toBe(1);
      expect(await gitOrganizationService.setInstallationIdIfDifferent(args)).toBe(0);
      expect(
        await gitOrganizationService.setInstallationIdIfDifferent({
          ...args,
          installationId: `inst-${suite}-2`,
        })
      ).toBe(1);
      const saved = await prisma.gitOrganization.findUniqueOrThrow({ where: { id: org.id } });
      expect(saved.github_installation_id).toBe(`inst-${suite}-2`);
    });

    it('records one row in each classroom of the organization, none in another', async () => {
      const org = await makeOrg();
      const other = await makeOrg();
      const a = await makeClassroom(org.id);
      const b = await makeClassroom(org.id);
      const y = await makeClassroom(other.id);

      const result = await gitOrganizationService.recordInstallationChange({
        providerId: org.provider_id,
        source: 'webhook-app_uninstalled_handler',
        event: 'installation_deleted',
        installationId: '4242',
        sender: 'org-owner',
      });

      expect(result).toEqual({ written: 2, missed: 0 });
      for (const classroom of [a.classroom, b.classroom]) {
        const rows = await rowsIn(classroom.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          user_id: null,
          role: null,
          action: 'UPDATE',
          resource_type: 'GIT_ORGANIZATION',
          resource_id: org.id,
          data: {
            actor: 'system',
            tool: 'webhook-app_uninstalled_handler',
            event: 'installation_deleted',
            installation_id: '4242',
            sender: 'org-owner',
          },
        });
      }
      expect(await rowsIn(y.classroom.id)).toEqual([]);
    });

    it('by the organization row too; never a row of an installation repair without an id', async () => {
      const org = await makeOrg();
      const a = await makeClassroom(org.id);
      expect(
        await gitOrganizationService.recordInstallationChange({
          orgId: org.id,
          source: 'create_git_repos',
          event: 'installation_repaired',
          installationId: '77',
        })
      ).toEqual({ written: 1, missed: 0 });
      expect((await rowsIn(a.classroom.id))[0].data).toMatchObject({
        tool: 'create_git_repos',
        installation_id: '77',
      });

      // A claim whose follow-up read failed answers no id: no row.
      expect(
        await gitOrganizationService.recordInstallationRepair(
          org.id,
          { status: 'error', message: 'read failed', claimed: true },
          'create_git_repos'
        )
      ).toEqual({ written: 0, missed: 0 });
      expect(await rowsIn(a.classroom.id)).toHaveLength(1);
    });

    it('records the non-archived classrooms first, then the newest, at most 100', async () => {
      const org = await makeOrg();
      const archived = await makeClassroom(org.id);
      await prisma.classroom.update({
        where: { id: archived.classroom.id },
        data: { is_archived: true },
      });
      // Older first, so the cap leaves out the oldest non-archived ones and the archived one.
      const live: string[] = [];
      for (let i = 0; i < gitOrganizationService.INSTALLATION_AUDIT_CLASSROOMS_MAX + 1; i++) {
        const c = await makeClassroom(org.id);
        await prisma.classroom.update({
          where: { id: c.classroom.id },
          data: { created_at: new Date(Date.UTC(2026, 0, 1, 0, i)) },
        });
        live.push(c.classroom.id);
      }
      const result = await gitOrganizationService.recordInstallationChange({
        providerId: org.provider_id,
        source: 'webhook-app_suspended_handler',
        event: 'installation_suspended',
        installationId: '5',
      });
      expect(result).toEqual({ written: 100, missed: 0 });
      expect(await rowsIn(live[0])).toEqual([]);
      expect(await rowsIn(archived.classroom.id)).toEqual([]);
      expect(await rowsIn(live[live.length - 1])).toHaveLength(1);
    });

    it('records nothing for an organization with no classroom', async () => {
      const org = await makeOrg();
      expect(
        await gitOrganizationService.recordInstallationChange({
          providerId: org.provider_id,
          source: 'webhook-new_installation_handler',
          event: 'installation_created',
          installationId: '1',
        })
      ).toEqual({ written: 0, missed: 0 });
    });
  });
});

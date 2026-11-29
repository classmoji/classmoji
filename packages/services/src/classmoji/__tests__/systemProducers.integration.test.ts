/**
 * The system rows the webhook tasks get from the services that save their
 * changes, against a REAL Postgres: a push setting or moving a REPO-mode
 * submission (`recordPush`), an issue webhook's submission state
 * (`recordIssueSubmissionState`), a member-added webhook accepting an invite
 * (`acceptInviteForSystem`), and an installation change in every classroom of
 * the organization (`setInstallationIdIfDifferent`, `recordInstallationChange`).
 *
 * For each: the row's exact shape next to the saved state, a redelivery that
 * writes no second row, a change of nothing that writes none, and a classroom
 * of another organization that never gets one.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the classrooms cascades their audit rows). Skipped unless
 * DATABASE_URL names a LOCAL, non-shared database.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import * as gitRepoAssignmentService from '../gitRepoAssignment.service.ts';
import * as classroomMembershipService from '../classroomMembership.service.ts';
import * as gitOrganizationService from '../gitOrganization.service.ts';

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
    const closedSystem = {
      source: 'webhook-git_repo_assignment_closed_handler',
      event: 'issue_closed' as const,
      sender: 'octo-student',
    };

    it('closes an open submission once and records it; a redelivery records nothing', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const y = await makeClassroom((await makeOrg()).id);
      const { userId } = await makeStudent(x.classroom.id);
      const assignment = await makeAssignment(x.moduleId, x.repositoryId, null, 'ISSUE');
      const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
      const sub = await makeSubmission(repo.id, assignment.id, null, `issue-${randomUUID()}`);
      const closedAt = '2026-11-20T10:00:00.000Z';

      const state = { status: 'CLOSED' as const, closed_at: closedAt };
      expect(
        await gitRepoAssignmentService.recordIssueSubmissionState(sub.id, state, closedSystem)
      ).toEqual({ changed: true });
      expect(
        await gitRepoAssignmentService.recordIssueSubmissionState(sub.id, state, closedSystem)
      ).toEqual({ changed: false });

      const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({ where: { id: sub.id } });
      expect(saved).toMatchObject({ status: 'CLOSED', closed_at: new Date(closedAt) });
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
          status: 'CLOSED',
          closed_at: closedAt,
          sender: 'octo-student',
        },
      });
      expect(await rowsIn(y.classroom.id)).toEqual([]);
    });

    it('reopens a closed submission (closed_at cleared) and records it', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { userId } = await makeStudent(x.classroom.id);
      const assignment = await makeAssignment(x.moduleId, x.repositoryId, null, 'ISSUE');
      const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
      const sub = await makeSubmission(repo.id, assignment.id, new Date(), `issue-${randomUUID()}`);

      const reopened = await gitRepoAssignmentService.recordIssueSubmissionState(
        sub.id,
        { status: 'OPEN', closed_at: null },
        { source: 'webhook-git_repo_assignment_reopened_handler', event: 'issue_reopened' }
      );
      expect(reopened).toEqual({ changed: true });
      const saved = await prisma.gitRepoAssignment.findUniqueOrThrow({ where: { id: sub.id } });
      expect(saved).toMatchObject({ status: 'OPEN', closed_at: null });
      const [row] = await rowsIn(x.classroom.id);
      expect(row.data).toMatchObject({ event: 'issue_reopened', status: 'OPEN', closed_at: null });
      expect(row.data).not.toHaveProperty('sender');
    });

    it('treats a NULL closed_at as different from a new close time', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { userId } = await makeStudent(x.classroom.id);
      const assignment = await makeAssignment(x.moduleId, x.repositoryId, null, 'ISSUE');
      const repo = await makeRepo(x.classroom.id, x.repositoryId, userId);
      // CLOSED with no time: only closed_at differs from the event.
      const sub = await prisma.gitRepoAssignment.create({
        data: {
          provider: 'GITHUB',
          provider_id: `issue-${randomUUID()}`,
          git_repo_id: repo.id,
          assignment_id: assignment.id,
          status: 'CLOSED',
          closed_at: null,
        },
      });

      expect(
        await gitRepoAssignmentService.recordIssueSubmissionState(
          sub.id,
          { status: 'CLOSED', closed_at: '2026-11-21T09:00:00.000Z' },
          closedSystem
        )
      ).toEqual({ changed: true });
      expect(await rowsIn(x.classroom.id)).toHaveLength(1);
    });
  });

  describe('acceptInviteForSystem', () => {
    it('accepts a pending invite once and records it on the person', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const y = await makeClassroom((await makeOrg()).id);
      const { userId, membershipId } = await makeStudent(x.classroom.id);
      const system = { source: 'webhook-member_added_handler', sender: 'org-admin' };

      expect(await classroomMembershipService.acceptInviteForSystem(membershipId, system)).toEqual({
        accepted: true,
      });
      expect(await classroomMembershipService.acceptInviteForSystem(membershipId, system)).toEqual({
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

    it('records nothing for a membership already accepted', async () => {
      const x = await makeClassroom((await makeOrg()).id);
      const { membershipId } = await makeStudent(x.classroom.id, true);
      expect(
        await classroomMembershipService.acceptInviteForSystem(membershipId, {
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

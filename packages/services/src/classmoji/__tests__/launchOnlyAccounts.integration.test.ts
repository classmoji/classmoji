/**
 * Accounts an LMS launch made (`users.lti_created_at`, no address, no Github
 * or Gitlab account), against a REAL Postgres:
 *
 *   - the parked-draft rule (`assignment.findReadyForRelease`) counts such a
 *     learner as a real student: a class whose only student came from a
 *     launch releases its drafts, while a class whose only student is the
 *     LMS test student (`is_test_student`) keeps them parked;
 *   - no path gives such an account an invite: `user.update` refuses an
 *     address before writing, `claimPendingInvites` finds nothing to claim
 *     (it has no address an invite could name), and the class invite link
 *     sends it to registration (`needs_email`) before claiming anything.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * by deleting the git organization (cascading classrooms → modules,
 * assignments, repositories, memberships, invites) and the fixture users.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database, like the
 * other integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import * as assignmentService from '../assignment.service.ts';
import * as moduleService from '../module.service.ts';
import * as userService from '../user.service.ts';
import * as joinLink from '../joinLink.service.ts';
import { claimPendingInvites } from '../classroomInvite.service.ts';
import { LaunchOnlyRefusal } from '../launchOnly.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('launch-only accounts (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  const userIds: string[] = [];

  const makeClassroom = async (label: string) =>
    (
      await prisma.classroom.create({
        data: {
          slug: `launchonly-${label}-${suite}`,
          git_org_id: orgId,
          name: `Launch Only ${label} ${suite}`,
          content_namespace: `launchonly-${label}-${suite}`,
          content_repo: `content-launchonly-${label}-${suite}`,
        },
      })
    ).id;

  /** An account a launch made: a name, the launch mark, nothing else. */
  const makeLaunchUser = async (label: string) => {
    const user = await prisma.user.create({
      data: { name: `Launch ${label} ${suite}`, lti_created_at: new Date() },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        name: `Plain ${label} ${suite}`,
        email: `launchonly-${suite}-${label}@example.test`,
        emailVerified: true,
      },
    });
    userIds.push(user.id);
    return user.id;
  };

  const enrol = (classroomId: string, userId: string, isTestStudent: boolean) =>
    prisma.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: userId,
        role: 'STUDENT',
        has_accepted_invite: true,
        is_test_student: isTestStudent,
      },
    });

  /** A released REPO draft on an unpublished individual repository. */
  const makeParkedDraft = async (classroomId: string) => {
    const repository = await prisma.repository.create({
      data: {
        classroom_id: classroomId,
        title: `labs-${randomUUID().slice(0, 8)}`,
        template: 'org/template',
        type: 'INDIVIDUAL',
        is_published: false,
      },
      select: { id: true },
    });
    const { module } = await moduleService.create(
      classroomId,
      { title: `Week ${randomUUID().slice(0, 8)}` },
      null
    );
    return (
      await prisma.assignment.create({
        data: {
          module_id: module.id,
          type: 'REPO',
          repository_id: repository.id,
          title: `Lab ${randomUUID().slice(0, 8)}`,
          is_published: false,
          release_at: new Date(Date.now() - 60 * 60 * 1000),
        },
        select: { id: true },
      })
    ).id;
  };

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `launchonly-${suite}`,
        login: `launchonly-${suite}`,
      },
    });
    orgId = org.id;
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  describe('the parked-draft rule', () => {
    it('releases the drafts of a class whose only student came from a launch', async () => {
      const classX = await makeClassroom('real-x');
      await enrol(classX, await makeLaunchUser('learner-x'), false);
      const draftX = await makeParkedDraft(classX);

      // Classroom Y: only the LMS test student. Its draft stays parked.
      const classY = await makeClassroom('test-y');
      await enrol(classY, await makeLaunchUser('test-y'), true);
      const draftY = await makeParkedDraft(classY);

      const ready = (await assignmentService.findReadyForRelease()).map(a => a.id);
      expect(ready).toContain(draftX);
      expect(ready).not.toContain(draftY);
    });

    it('keeps the drafts of a class with no student at all parked', async () => {
      const empty = await makeClassroom('empty');
      const draft = await makeParkedDraft(empty);

      const ready = (await assignmentService.findReadyForRelease()).map(a => a.id);
      expect(ready).not.toContain(draft);
    });
  });

  describe('no invite reaches it', () => {
    it('user.update refuses it an address and writes nothing', async () => {
      const learner = await makeLaunchUser('address');

      await expect(
        userService.update(learner, {
          email: `launchonly-${suite}-taken@example.test`,
          emailVerified: true,
        })
      ).rejects.toBeInstanceOf(LaunchOnlyRefusal);

      const row = await prisma.user.findUnique({
        where: { id: learner },
        select: { email: true, emailVerified: true },
      });
      expect(row).toEqual({ email: null, emailVerified: false });
    });

    it('user.update refuses it a school id and writes nothing', async () => {
      const learner = await makeLaunchUser('school');

      await expect(userService.update(learner, { school_id: '12345' })).rejects.toBeInstanceOf(
        LaunchOnlyRefusal
      );
      // Clearing one is no refusal: there is nothing to share.
      await expect(userService.update(learner, { school_id: null })).resolves.toBeTruthy();

      const row = await prisma.user.findUnique({
        where: { id: learner },
        select: { school_id: true },
      });
      expect(row).toEqual({ school_id: null });
    });

    it('user.update still changes its other fields, and another account’s address', async () => {
      const learner = await makeLaunchUser('rename');
      await userService.update(learner, { name: `Renamed ${suite}` });
      expect((await prisma.user.findUnique({ where: { id: learner } }))?.name).toBe(
        `Renamed ${suite}`
      );

      const plain = await makeUser('plain');
      const address = `launchonly-${suite}-plain-new@example.test`;
      await userService.update(plain, { email: address, emailVerified: true });
      expect((await prisma.user.findUnique({ where: { id: plain } }))?.email).toBe(address);
    });

    it('claimPendingInvites finds nothing for it, invites or not', async () => {
      const classX = await makeClassroom('claim-x');
      const learner = await makeLaunchUser('claim');
      await prisma.classroomInvite.create({
        data: {
          classroom_id: classX,
          school_email: `launchonly-${suite}-claim@example.test`,
          student_name: 'Someone',
        },
      });

      expect(await claimPendingInvites(learner, null)).toMatchObject({
        claimed: 0,
        classroomIds: [],
      });
      expect(
        await prisma.classroomMembership.count({
          where: { classroom_id: classX, user_id: learner },
        })
      ).toBe(0);
    });

    it('the class invite link sends it to registration, joining and claiming nothing', async () => {
      const classX = await makeClassroom('join-x');
      const { code } = await joinLink.updateJoinLink(classX, { enabled: true });
      const learner = await makeLaunchUser('join');

      const result = await joinLink.joinByCode({ userId: learner, code: code!, inviteClaim: null });

      expect(result.status).toBe('needs_email');
      expect(await prisma.classroomMembership.count({ where: { user_id: learner } })).toBe(0);
    });
  });
});

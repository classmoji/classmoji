/**
 * The learner-name rule against a REAL Postgres:
 *   - the classroom's mode: full by default, first name and initial with a
 *     Coursera course link (any state; a Canvas link changes nothing), the
 *     owner's setting winning either way, its save audited with old and new
 *     values and refused for anything but a mode;
 *   - who gets which name: a learner sees other learners shortened, their own
 *     name and the teaching team's in full; accepted staff see full names; a
 *     pending staff invite counts as a learner; the test student is "Test
 *     student" to everyone; classroom X's staff are learners in classroom Y;
 *   - page comments (`listThreads`, what the pages API, the class site and the
 *     MCP answer) and roster options as published, per viewer.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms, memberships, course
 * links, pages and comments; then the LTI rows and users). Skipped unless
 * DATABASE_URL names a LOCAL, non-shared database, like the other
 * integration tests here.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Role } from '@classmoji/database/client';

import getPrisma from '@classmoji/database';
import * as learnerName from '../learnerName.ts';
import * as comments from '../pageComments.service.ts';
import * as classroom from '../classroom.service.ts';
import { materializeSourcedOptions } from '../form.service.ts';
import type { FormField } from '../formContract.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('learner names (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  const platformIds: string[] = [];
  let orgId = '';

  const ids = {
    classX: '',
    classY: '',
    owner: '',
    ta: '',
    pendingTa: '',
    ada: '',
    grace: '',
    tester: '',
  };

  const makeUser = async (label: string, name: string | null) => {
    const user = await prisma.user.create({
      data: {
        name,
        email: `learnername-${suite}-${label}@example.test`,
        accounts: {
          create: {
            provider_id: 'github',
            account_id: `learnername-${suite}-${label}`,
            username: `ln-${suite}-${label}`,
          },
        },
      },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const join = (
    classroomId: string,
    userId: string,
    role: Role,
    extra: { has_accepted_invite?: boolean; is_test_student?: boolean } = {}
  ) =>
    prisma.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: userId,
        role,
        has_accepted_invite: extra.has_accepted_invite ?? true,
        is_test_student: extra.is_test_student ?? false,
      },
    });

  const makeClassroom = async (tag: string) => {
    const row = await prisma.classroom.create({
      data: {
        slug: `learnername-${suite}-${tag}`,
        git_org_id: orgId,
        name: `Learner names ${tag} ${suite}`,
        content_namespace: `learnername-${suite}-${tag}`,
        content_repo: `content-learnername-${suite}-${tag}`,
      },
      select: { id: true },
    });
    return row.id;
  };

  /** A course link of `kind` on `classroomId`, unapproved (any state counts). */
  const linkCourse = async (classroomId: string, kind: 'coursera' | 'canvas') => {
    const host = `${kind}-${suite}-${platformIds.length}.lms.example.com`;
    const platform = await prisma.ltiPlatform.create({
      data: {
        name: `LMS ${host}`,
        issuer: `https://${host}`,
        auth_url: `https://${host}/auth`,
        keys_url: `https://${host}/jwks`,
        token_url: `https://${host}/token`,
        api_origin: `https://${host}`,
        kind,
      },
      select: { id: true },
    });
    platformIds.push(platform.id);
    const install = await prisma.ltiInstall.create({
      data: { platform_id: platform.id, client_id: `client-${host}`, deployment_id: 'd1' },
      select: { id: true },
    });
    return prisma.ltiCourseLink.create({
      data: {
        install_id: install.id,
        platform_id: platform.id,
        course_key: `course-${host}`,
        classroom_id: classroomId,
        learner_accounts: 'lms_only',
      },
      select: { id: true },
    });
  };

  const setMode = (classroomId: string, mode: learnerName.LearnerNameMode | null) =>
    prisma.classroomSettings.upsert({
      where: { classroom_id: classroomId },
      create: { classroom_id: classroomId, learner_name_display: mode },
      update: { learner_name_display: mode },
    });

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `learnername-${suite}`, login: `ln-org-${suite}` },
    });
    orgId = org.id;
    ids.classX = await makeClassroom('x');
    ids.classY = await makeClassroom('y');
    ids.owner = await makeUser('owner', 'Owen Teacher');
    ids.ta = await makeUser('ta', 'Tara Assistant');
    ids.pendingTa = await makeUser('pending', 'Pat Pending');
    ids.ada = await makeUser('ada', 'Ada Lovelace');
    ids.grace = await makeUser('grace', 'Grace Brewster Hopper');
    ids.tester = await makeUser('tester', 'Test student');
    await join(ids.classX, ids.owner, 'OWNER');
    await join(ids.classX, ids.ta, 'ASSISTANT');
    await join(ids.classX, ids.pendingTa, 'ASSISTANT', { has_accepted_invite: false });
    await join(ids.classX, ids.ada, 'STUDENT');
    await join(ids.classX, ids.grace, 'STUDENT');
    await join(ids.classX, ids.tester, 'STUDENT', { is_test_student: true });
    // Classroom X's owner is a learner in classroom Y.
    await join(ids.classY, ids.owner, 'STUDENT');
    await join(ids.classY, ids.ada, 'STUDENT');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.ltiCourseLink
      .deleteMany({ where: { platform_id: { in: platformIds } } })
      .catch(() => {});
    await prisma.ltiInstall
      .deleteMany({ where: { platform_id: { in: platformIds } } })
      .catch(() => {});
    await prisma.ltiPlatform.deleteMany({ where: { id: { in: platformIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  describe('the classroom mode', () => {
    it('is full by default, and a Canvas course link changes nothing', async () => {
      expect(await learnerName.learnerNameMode(ids.classY)).toBe('full');
      await linkCourse(ids.classY, 'canvas');
      expect(await learnerName.learnerNameMode(ids.classY)).toBe('full');
    });

    it('is first name and initial with a Coursera course link, unapproved included', async () => {
      await linkCourse(ids.classX, 'coursera');
      expect(await learnerName.learnerNameMode(ids.classX)).toBe('first_initial');
    });

    it("follows the owner's setting either way", async () => {
      await setMode(ids.classX, 'full');
      expect(await learnerName.learnerNameMode(ids.classX)).toBe('full');
      await setMode(ids.classY, 'first_initial');
      expect(await learnerName.learnerNameMode(ids.classY)).toBe('first_initial');
      await setMode(ids.classX, null);
      await setMode(ids.classY, null);
      expect(await learnerName.learnerNameMode(ids.classX)).toBe('first_initial');
      expect(await learnerName.learnerNameMode(ids.classY)).toBe('full');
    });

    it('saves through the settings service, audited with old and new values', async () => {
      await setMode(ids.classY, null);
      const before = await prisma.auditLog.count({ where: { classroom_id: ids.classY } });
      const actor = {
        userId: ids.owner,
        role: 'OWNER' as const,
        tool: 'web:settings.general.learner_names',
        impersonatedBy: null,
      };
      const { audit } = await classroom.updateSettings(
        ids.classY,
        { learner_name_display: 'first_initial' },
        actor
      );
      expect(audit).toEqual({ written: 1, missed: 0 });
      const rows = await prisma.auditLog.findMany({
        where: { classroom_id: ids.classY },
        orderBy: { timestamp: 'asc' },
        select: { action: true, resource_type: true, data: true },
      });
      expect(rows.slice(before)).toEqual([
        {
          action: 'UPDATE',
          resource_type: 'SETTINGS',
          data: {
            tool: 'web:settings.general.learner_names',
            fields: ['learner_name_display'],
            values: { learner_name_display: 'first_initial' },
            previous: { learner_name_display: null },
          },
        },
      ]);
      // The same value again changes nothing and writes no row.
      expect(
        (
          await classroom.updateSettings(
            ids.classY,
            { learner_name_display: 'first_initial' },
            actor
          )
        ).audit
      ).toEqual({ written: 0, missed: 0 });
      await expect(
        classroom.updateSettings(ids.classY, { learner_name_display: 'initials' as never }, actor)
      ).rejects.toBeInstanceOf(classroom.ClassroomSettingsValidationError);
      await setMode(ids.classY, null);
    });
  });

  describe('who gets which name (first name and initial in X)', () => {
    const nameAll = async (viewerId: string, viewerRole?: string | null) => {
      const namer = await learnerName.learnerNamerFor({
        classroomId: ids.classX,
        viewerId,
        ...(viewerRole !== undefined ? { viewerRole } : {}),
      });
      const of = async (id: string) => {
        const user = await prisma.user.findUniqueOrThrow({ where: { id } });
        return namer.name(user);
      };
      return {
        ada: await of(ids.ada),
        grace: await of(ids.grace),
        owner: await of(ids.owner),
        ta: await of(ids.ta),
        tester: await of(ids.tester),
      };
    };

    it('a learner sees other learners shortened, themself and staff in full', async () => {
      expect(await nameAll(ids.ada)).toEqual({
        ada: 'Ada Lovelace',
        grace: 'Grace H.',
        owner: 'Owen Teacher',
        ta: 'Tara Assistant',
        tester: 'Test student',
      });
    });

    it('accepted staff see full names; a pending invite counts as a learner', async () => {
      expect((await nameAll(ids.ta)).grace).toBe('Grace Brewster Hopper');
      expect((await nameAll(ids.owner)).ada).toBe('Ada Lovelace');
      expect((await nameAll(ids.pendingTa)).ada).toBe('Ada L.');
      // A caller's role (an MCP role ceiling) decides over the memberships.
      expect((await nameAll(ids.owner, 'STUDENT')).ada).toBe('Ada L.');
    });

    it("classroom X's staff are learners in Y", async () => {
      await setMode(ids.classY, 'first_initial');
      const namer = await learnerName.learnerNamerFor({
        classroomId: ids.classY,
        viewerId: ids.ada,
      });
      expect(namer.name({ id: ids.owner, name: 'Owen Teacher' })).toBe('Owen T.');
      await setMode(ids.classY, null);
    });
  });

  describe('surfaces', () => {
    it('page comments: a learner gets other learners shortened, staff get full names', async () => {
      const page = await prisma.page.create({
        data: {
          classroom_id: ids.classX,
          title: `Lab ${suite}`,
          content_path: `pages/lab-${suite}`,
          created_by: ids.owner,
          is_draft: false,
        },
        select: {
          id: true,
          classroom_id: true,
          is_draft: true,
          classroom: { select: { status: true } },
        },
      });
      const blocks = [{ id: 'intro', type: 'paragraph', props: {}, content: [], children: [] }];
      const ctx = (userId: string) => comments.loadCommentContext({ userId, page, blocks });
      const { thread } = await comments.createThread(await ctx(ids.grace), { body: 'A question' });
      await comments.reply(await ctx(ids.owner), { threadId: thread!.id, body: 'An answer' });

      const authors = async (userId: string) =>
        (await comments.listThreads(await ctx(userId)))![0].comments.map(c => c.author?.name);
      expect(await authors(ids.ada)).toEqual(['Grace H.', 'Owen Teacher']);
      expect(await authors(ids.grace)).toEqual(['Grace Brewster Hopper', 'Owen Teacher']);
      expect(await authors(ids.ta)).toEqual(['Grace Brewster Hopper', 'Owen Teacher']);
    });

    it('roster options as published: shortened for a learner, as stored for staff', async () => {
      const fields = [
        {
          id: 'partner',
          type: 'roster_select',
          label: 'Partner',
          optionSource: 'roster',
          options: [],
        },
      ] as unknown as FormField[];
      const published = await prisma.$transaction(tx =>
        materializeSourcedOptions(tx, ids.classX, fields)
      );
      const labels = async (viewerId: string) => {
        const namer = await learnerName.learnerNamerFor({ classroomId: ids.classX, viewerId });
        const [field] = await learnerName.nameRosterOptions(published, namer);
        return Object.fromEntries(
          (field.options as Array<{ id: string; label: string }>).map(o => [o.id, o.label])
        );
      };
      const ada = await labels(ids.ada);
      expect(ada[ids.grace]).toBe('Grace H.');
      expect(ada[ids.ada]).toBe(`Ada Lovelace (ln-${suite}-ada)`);
      // The test student is no one's roster option.
      expect(ada[ids.tester]).toBeUndefined();
      const ta = await labels(ids.ta);
      expect(ta[ids.grace]).toBe(`Grace Brewster Hopper (ln-${suite}-grace)`);
    });
  });
});

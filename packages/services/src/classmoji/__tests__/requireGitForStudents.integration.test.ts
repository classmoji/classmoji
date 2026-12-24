/**
 * Turning a class whose students need no git account into one that needs it
 * (`requireGitForStudents`), on a real database: accepted students go back to
 * pending; a class linked to an LMS course, whatever the link's state, is
 * refused and nothing changes; another class's link does not count.
 *
 * Runs only against a local database that is not the shared dev one. Every
 * row carries the suite's suffix and is deleted in afterAll.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import getPrisma from '@classmoji/database';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('requireGitForStudents (real database)', async () => {
  const { requireGitForStudents } = await import('../classroom.service.ts');
  const db = getPrisma();
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let orgId = '';
  let platformId = '';
  let installId = '';
  let owner = '';

  const user = async (tag: string) => {
    const row = await db.user.create({ data: { name: `${tag} ${suite}` } });
    userIds.push(row.id);
    return row.id;
  };

  /** A class whose students need no git account, with one accepted student. */
  const classroom = async (tag: string) => {
    const slug = `rg-${tag}-${suite}`;
    const { id } = await db.classroom.create({
      data: {
        slug,
        name: slug,
        git_org_id: orgId,
        students_use_git: false,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
    });
    const student = await user(`student-${tag}`);
    await db.classroomMembership.create({
      data: { classroom_id: id, user_id: student, role: 'STUDENT', has_accepted_invite: true },
    });
    return { id, student };
  };

  const link = (classroomId: string, state: { approved_at?: Date; disabled_at?: Date }) =>
    db.ltiCourseLink.create({
      data: {
        install_id: installId,
        platform_id: platformId,
        course_key: `course-${classroomId}`,
        classroom_id: classroomId,
        learner_accounts: 'lms_only',
        ...state,
      },
    });

  const stateOf = async (c: { id: string; student: string }) => {
    const [row, membership, audits] = await Promise.all([
      db.classroom.findUniqueOrThrow({
        where: { id: c.id },
        select: { students_use_git: true },
      }),
      db.classroomMembership.findFirstOrThrow({
        where: { classroom_id: c.id, user_id: c.student },
        select: { has_accepted_invite: true },
      }),
      db.auditLog.count({ where: { classroom_id: c.id } }),
    ]);
    return { git: row.students_use_git, accepted: membership.has_accepted_invite, audits };
  };

  const actor = () => ({
    userId: owner,
    role: 'OWNER' as const,
    tool: 'web:settings.general.student_git',
    impersonatedBy: null,
  });

  beforeAll(async () => {
    owner = await user('owner');
    const org = await db.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `rg:${suite}`, login: `rg-${suite}` },
    });
    orgId = org.id;
    const platform = await db.ltiPlatform.create({
      data: {
        name: `LMS ${suite}`,
        issuer: `https://lms-${suite}.example.test`,
        auth_url: `https://lms-${suite}.example.test/auth`,
        keys_url: `https://lms-${suite}.example.test/jwks`,
        token_url: `https://lms-${suite}.example.test/token`,
        api_origin: `https://lms-${suite}.example.test`,
        kind: 'canvas',
      },
    });
    platformId = platform.id;
    const install = await db.ltiInstall.create({
      data: {
        platform_id: platformId,
        client_id: `client-${suite}`,
        deployment_id: `dep-${suite}`,
        registered_by: owner,
      },
    });
    installId = install.id;
  });

  afterAll(async () => {
    await db.classroom.deleteMany({ where: { git_org_id: orgId } });
    await db.gitOrganization.deleteMany({ where: { id: orgId } });
    await db.ltiInstall.deleteMany({ where: { id: installId } });
    await db.ltiPlatform.deleteMany({ where: { id: platformId } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it.each([
    ['waiting for approval', {}],
    ['approved', { approved_at: new Date() }],
    ['turned off', { approved_at: new Date(), disabled_at: new Date() }],
  ])('refuses a class with a course link %s, and changes nothing', async (name, state) => {
    const c = await classroom(name.replaceAll(' ', '-'));
    await link(c.id, state);

    expect(await requireGitForStudents(c.id, actor())).toEqual({
      changed: false,
      refused: 'lms_linked',
      studentsReset: 0,
      audit: null,
    });
    expect(await stateOf(c)).toEqual({ git: false, accepted: true, audits: 0 });
  });

  it('refuses, once its course is unlinked, while a student has only an LMS account', async () => {
    const c = await classroom('unlinked');
    const learner = await user('launch-only');
    await db.user.update({ where: { id: learner }, data: { lti_created_at: new Date() } });
    await db.classroomMembership.create({
      data: { classroom_id: c.id, user_id: learner, role: 'STUDENT', has_accepted_invite: true },
    });

    expect(await requireGitForStudents(c.id, actor())).toMatchObject({
      changed: false,
      refused: 'launch_only_students',
    });
    expect(await stateOf(c)).toEqual({ git: false, accepted: true, audits: 0 });

    // A Student View test student is on no roster an owner could remove it from.
    await db.classroomMembership.updateMany({
      where: { user_id: learner },
      data: { is_test_student: true },
    });
    expect(await requireGitForStudents(c.id, actor())).toMatchObject({ changed: true });
  });

  it('changes a class with no course link of its own, once', async () => {
    const other = await classroom('other');
    await link(other.id, { approved_at: new Date() });
    const c = await classroom('plain');

    expect(await requireGitForStudents(c.id, actor())).toMatchObject({
      changed: true,
      refused: null,
      studentsReset: 1,
    });
    expect(await stateOf(c)).toEqual({ git: true, accepted: false, audits: 1 });

    // A class that already needs git accounts says so, linked or not.
    await link(c.id, { approved_at: new Date() });
    expect(await requireGitForStudents(c.id, actor())).toMatchObject({
      changed: false,
      refused: null,
    });
    expect(await stateOf(c)).toEqual({ git: true, accepted: false, audits: 1 });
  });
});

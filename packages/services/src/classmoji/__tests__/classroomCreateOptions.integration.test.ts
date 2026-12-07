/**
 * One import source and its repositories (`classroomCreateOptions`), against
 * a REAL Postgres: answered only for a classroom where the caller is an
 * accepted OWNER or TEACHER, by the caller's user id, never by the classroom
 * id alone.
 *
 *   - user A (OWNER of X) gets X's repositories and nothing of Y; user B (OWNER
 *     of Y) the other way round;
 *   - an accepted TEACHER of X gets X's; a pending OWNER, an ASSISTANT and a
 *     STUDENT of X get nothing;
 *   - the list for a user names only the classrooms they may import from.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('one import source, scoped by the caller', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;
  let options: typeof import('../classroomCreateOptions.service.ts');

  let userA: string;
  let userB: string;
  let teacher: string;
  let pendingOwner: string;
  let assistant: string;
  let student: string;
  let X: string;
  let Y: string;
  let repoX: string;
  let repoY: string;

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: { email: `createopts-svc-${label}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const makeClassroom = async (label: string) => {
    const slug = `createopts-svc-${label}-${suite}`;
    const { id } = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: `Create options ${label} ${suite}`,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
      select: { id: true },
    });
    return id;
  };

  const makeRepository = async (classroomId: string, label: string) => {
    const { id } = await prisma.repository.create({
      data: {
        classroom_id: classroomId,
        title: `${label}-${suite}`,
        slug: `${label}-${suite}`,
        template: `org/${label}`,
        type: 'GROUP',
      },
      select: { id: true },
    });
    return id;
  };

  const join = (
    classroomId: string,
    userId: string,
    role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT',
    accepted = true
  ) =>
    prisma.classroomMembership.create({
      data: { classroom_id: classroomId, user_id: userId, role, has_accepted_invite: accepted },
    });

  beforeAll(async () => {
    options = await import('../classroomCreateOptions.service.ts');
    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `createopts-svc-${suite}`,
          login: `createopts-svc-${suite}`,
        },
      })
    ).id;
    userA = await makeUser('a');
    userB = await makeUser('b');
    teacher = await makeUser('teacher');
    pendingOwner = await makeUser('pending-owner');
    assistant = await makeUser('assistant');
    student = await makeUser('student');
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
    repoX = await makeRepository(X, 'hw-x');
    repoY = await makeRepository(Y, 'hw-y');
    const moduleId = (
      await prisma.module.create({
        data: { classroom_id: X, title: `Week ${suite}`, slug: `week-${suite}` },
        select: { id: true },
      })
    ).id;
    await prisma.assignment.create({
      data: { module_id: moduleId, repository_id: repoX, type: 'REPO', title: `HW ${suite}` },
    });
    await prisma.quiz.create({
      data: {
        classroom_id: X,
        repository_id: repoX,
        name: `Quiz ${suite}`,
        rubric_prompt: 'Grade it.',
        status: 'PUBLISHED',
      },
    });
    await join(X, userA, 'OWNER');
    await join(Y, userB, 'OWNER');
    await join(X, teacher, 'TEACHER');
    await join(X, pendingOwner, 'OWNER', false);
    await join(X, assistant, 'ASSISTANT');
    await join(X, student, 'STUDENT');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  const X_REPOSITORIES = () => [
    {
      id: repoX,
      title: `hw-x-${suite}`,
      type: 'GROUP',
      template: 'org/hw-x',
      assignments: 1,
      quizzes: 1,
    },
  ];

  it("gives user A classroom X's repositories, and nothing of classroom Y", async () => {
    expect(await options.importSourceRepositories(userA, X)).toEqual(X_REPOSITORIES());
    expect(await options.importSourceRepositories(userA, Y)).toBeNull();
  });

  it("gives user B classroom Y's repositories, and nothing of classroom X", async () => {
    expect(await options.importSourceRepositories(userB, Y)).toEqual([
      {
        id: repoY,
        title: `hw-y-${suite}`,
        type: 'GROUP',
        template: 'org/hw-y',
        assignments: 0,
        quizzes: 0,
      },
    ]);
    expect(await options.importSourceRepositories(userB, X)).toBeNull();
  });

  it('gives an accepted TEACHER of X its repositories, as a teacher', async () => {
    expect(await options.importSourceRepositories(teacher, X)).toEqual(X_REPOSITORIES());
    expect(await options.loadImportSource(teacher, X)).toMatchObject({ id: X, is_owner: false });
  });

  it('gives a pending OWNER, an ASSISTANT and a STUDENT of X nothing', async () => {
    for (const userId of [pendingOwner, assistant, student]) {
      expect(await options.importSourceRepositories(userId, X)).toBeNull();
      expect(await options.loadImportSource(userId, X)).toBeNull();
    }
  });

  it('lists for each user only the classrooms they may import from', async () => {
    const ids = async (userId: string) =>
      (await options.loadImportableClassrooms(userId)).map(c => c.id);
    expect(await ids(userA)).toEqual([X]);
    expect(await ids(userB)).toEqual([Y]);
    expect(await ids(pendingOwner)).toEqual([]);
    expect(await ids(assistant)).toEqual([]);
  });
});

/**
 * Import sources are classrooms where you are an accepted owner or teacher:
 * `classroomImport.prepare`, the check before the create, against a REAL
 * Postgres (the picker's and the background run's reads of the same rule are
 * tested beside them, in apps/webapp `_user.create-classroom` and
 * packages/tasks `classroomImport`).
 *
 *   - user A, accepted OWNER of classroom X, may import from X and not from Y;
 *     user B, accepted OWNER of Y, the other way round;
 *   - a pending OWNER and a pending TEACHER of X are refused;
 *   - an accepted TEACHER who also holds a pending OWNER invite imports as a
 *     teacher: the API keys are left out.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and memberships).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const REFUSED = { error: 'You must own or teach the source classroom to import from it' };

describe.skipIf(!RUN)('import sources are accepted owners and teachers (prepare)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  let orgId: string;
  let classroomImport: typeof import('../classroomImport.service.ts');

  let userA: string;
  let userB: string;
  let pendingOwner: string;
  let pendingTeacher: string;
  let studentPendingOwner: string;
  let assistantPendingTeacher: string;
  let teacherWithPendingOwner: string;
  let X: string;
  let Y: string;

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: { email: `srcrule-${label}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const makeClassroom = async (label: string) => {
    const slug = `srcrule-${label}-${suite}`;
    const { id } = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: `Source rule ${label} ${suite}`,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
      select: { id: true },
    });
    return id;
  };

  const join = (classroomId: string, userId: string, role: string, accepted: boolean) =>
    prisma.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: userId,
        role: role as 'OWNER',
        has_accepted_invite: accepted,
      },
    });

  /** Settings and the API keys: pure database, no Github pre-flight. */
  const importFrom = (sourceClassroomId: string) => ({
    sourceClassroomId,
    repositories: [],
    config: { grading: true, apiKeys: true },
    content: {},
  });

  beforeAll(async () => {
    classroomImport = await import('../classroomImport.service.ts');
    orgId = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: `srcrule-${suite}`, login: `srcrule-${suite}` },
      })
    ).id;
    userA = await makeUser('a');
    userB = await makeUser('b');
    pendingOwner = await makeUser('pending-owner');
    pendingTeacher = await makeUser('pending-teacher');
    teacherWithPendingOwner = await makeUser('teacher-pending-owner');
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
    await join(X, userA, 'OWNER', true);
    await join(Y, userB, 'OWNER', true);
    await join(X, pendingOwner, 'OWNER', false);
    await join(X, pendingTeacher, 'TEACHER', false);
    studentPendingOwner = await makeUser('student-pending-owner');
    assistantPendingTeacher = await makeUser('assistant-pending-teacher');
    // One user, two memberships of X: an accepted role that is not a source
    // role, and a source role whose invite is pending.
    await join(X, studentPendingOwner, 'STUDENT', true);
    await join(X, studentPendingOwner, 'OWNER', false);
    await join(X, assistantPendingTeacher, 'ASSISTANT', true);
    await join(X, assistantPendingTeacher, 'TEACHER', false);
    await join(X, teacherWithPendingOwner, 'TEACHER', true);
    await join(X, teacherWithPendingOwner, 'OWNER', false);
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('lets user A import from classroom X, which A owns', async () => {
    await expect(classroomImport.prepare(userA, importFrom(X))).resolves.toMatchObject({
      state: { preparedFor: userA, sourceClassroomId: X, importRequested: true },
    });
  });

  it('refuses user A classroom Y, and user B classroom X', async () => {
    await expect(classroomImport.prepare(userA, importFrom(Y))).resolves.toEqual(REFUSED);
    await expect(classroomImport.prepare(userB, importFrom(X))).resolves.toEqual(REFUSED);
  });

  it('refuses an OWNER of X whose invite is not accepted', async () => {
    await expect(classroomImport.prepare(pendingOwner, importFrom(X))).resolves.toEqual(REFUSED);
  });

  it('refuses a TEACHER of X whose invite is not accepted', async () => {
    await expect(classroomImport.prepare(pendingTeacher, importFrom(X))).resolves.toEqual(REFUSED);
  });

  it('reads an accepted TEACHER with a pending OWNER invite as a teacher: no API keys', async () => {
    const prepared = await classroomImport.prepare(teacherWithPendingOwner, importFrom(X));
    if ('error' in prepared) throw new Error(prepared.error);
    expect(prepared.state.configSelections).toEqual({ grading: true, apiKeys: false });
  });

  it('refuses one user who holds an accepted STUDENT or ASSISTANT role and a pending OWNER or TEACHER invite', async () => {
    await expect(classroomImport.prepare(studentPendingOwner, importFrom(X))).resolves.toEqual(
      REFUSED
    );
    await expect(classroomImport.prepare(assistantPendingTeacher, importFrom(X))).resolves.toEqual(
      REFUSED
    );
  });
});

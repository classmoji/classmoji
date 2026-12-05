/**
 * Import sources are classrooms where you are an accepted owner or teacher:
 * the create wizard's picker (`loadImportableClassrooms`), against a REAL
 * Postgres, reading the same rule as the check before the create and the
 * background run.
 *
 *   - user A sees classroom X (owner) and not Y; user B the other way round;
 *   - a pending OWNER and a pending TEACHER of X are offered nothing;
 *   - an accepted TEACHER who also holds a pending OWNER invite is offered X
 *     as a teacher (`is_owner: false`).
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and memberships).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('import sources are accepted owners and teachers (picker)', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let loadImportableClassrooms: (typeof import('../importSources.server.ts'))['loadImportableClassrooms'];
  let orgId: string;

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
      data: { email: `srcrule-web-${label}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const makeClassroom = async (label: string) => {
    const slug = `srcrule-web-${label}-${suite}`;
    const { id } = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: `Source rule web ${label} ${suite}`,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
      select: { id: true },
    });
    return id;
  };

  const join = (
    classroomId: string,
    userId: string,
    role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT',
    accepted: boolean
  ) =>
    prisma.classroomMembership.create({
      data: { classroom_id: classroomId, user_id: userId, role, has_accepted_invite: accepted },
    });

  const offered = async (userId: string) =>
    (await loadImportableClassrooms(userId)).map(c => ({ id: c.id, is_owner: c.is_owner }));

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    ({ loadImportableClassrooms } = await import('../importSources.server.ts'));
    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `srcrule-web-${suite}`,
          login: `srcrule-web-${suite}`,
        },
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

  it('offers user A classroom X only, and user B classroom Y only', async () => {
    expect(await offered(userA)).toEqual([{ id: X, is_owner: true }]);
    expect(await offered(userB)).toEqual([{ id: Y, is_owner: true }]);
  });

  it('offers a pending OWNER and a pending TEACHER nothing', async () => {
    expect(await offered(pendingOwner)).toEqual([]);
    expect(await offered(pendingTeacher)).toEqual([]);
  });

  it('offers an accepted TEACHER with a pending OWNER invite the class as a teacher', async () => {
    expect(await offered(teacherWithPendingOwner)).toEqual([{ id: X, is_owner: false }]);
  });

  it('offers one user who holds an accepted STUDENT or ASSISTANT role and a pending OWNER or TEACHER invite nothing', async () => {
    expect(await offered(studentPendingOwner)).toEqual([]);
    expect(await offered(assistantPendingTeacher)).toEqual([]);
  });
});

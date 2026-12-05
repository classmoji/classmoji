/**
 * Import sources are classrooms where you are an accepted owner or teacher:
 * the background run's own check (`assertSourceAccess`), against a REAL
 * Postgres, reading the same rule as the picker and the check before the
 * create.
 *
 *   - the requester, accepted OWNER or TEACHER of the source, passes;
 *   - user A's job naming classroom Y (B's) is refused, and B's naming X;
 *   - a pending OWNER and a pending TEACHER are refused.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and memberships).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@trigger.dev/sdk', () => ({
  AbortTaskRunError: class extends Error {},
  task: (config: object) => config,
  schedules: { task: (config: object) => config },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  tasks: { trigger: vi.fn() },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const REFUSED = 'Requester no longer has access to the source classroom — import refused';

describe.skipIf(!RUN)('import sources are accepted owners and teachers (background run)', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let assertSourceAccess: (typeof import('../classroomImport.ts'))['assertSourceAccess'];
  let orgId: string;

  let userA: string;
  let userB: string;
  let teacher: string;
  let pendingOwner: string;
  let pendingTeacher: string;
  let studentPendingOwner: string;
  let assistantPendingTeacher: string;
  let X: string;
  let Y: string;

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: { email: `srcrule-task-${label}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const makeClassroom = async (label: string) => {
    const slug = `srcrule-task-${label}-${suite}`;
    const { id } = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: `Source rule task ${label} ${suite}`,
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

  /** The job fields the check reads. */
  const jobOf = (source: string, requester: string) =>
    ({ id: `job-${suite}`, source_classroom_id: source, requested_by: requester }) as never;

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    ({ assertSourceAccess } = await import('../classroomImport.ts'));
    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `srcrule-task-${suite}`,
          login: `srcrule-task-${suite}`,
        },
      })
    ).id;
    userA = await makeUser('a');
    userB = await makeUser('b');
    teacher = await makeUser('teacher');
    pendingOwner = await makeUser('pending-owner');
    pendingTeacher = await makeUser('pending-teacher');
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
    await join(X, userA, 'OWNER', true);
    await join(Y, userB, 'OWNER', true);
    await join(X, teacher, 'TEACHER', true);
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
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('passes an accepted OWNER and an accepted TEACHER of the source', async () => {
    await expect(assertSourceAccess(prisma as never, jobOf(X, userA))).resolves.toBeUndefined();
    await expect(assertSourceAccess(prisma as never, jobOf(X, teacher))).resolves.toBeUndefined();
  });

  it("refuses user A's job naming classroom Y, and user B's naming X", async () => {
    await expect(assertSourceAccess(prisma as never, jobOf(Y, userA))).rejects.toThrow(REFUSED);
    await expect(assertSourceAccess(prisma as never, jobOf(X, userB))).rejects.toThrow(REFUSED);
  });

  it('refuses an OWNER and a TEACHER whose invites are not accepted', async () => {
    await expect(assertSourceAccess(prisma as never, jobOf(X, pendingOwner))).rejects.toThrow(
      REFUSED
    );
    await expect(assertSourceAccess(prisma as never, jobOf(X, pendingTeacher))).rejects.toThrow(
      REFUSED
    );
  });

  it('refuses one user who holds an accepted STUDENT or ASSISTANT role and a pending OWNER or TEACHER invite', async () => {
    await expect(
      assertSourceAccess(prisma as never, jobOf(X, studentPendingOwner))
    ).rejects.toThrow(REFUSED);
    await expect(
      assertSourceAccess(prisma as never, jobOf(X, assistantPendingTeacher))
    ).rejects.toThrow(REFUSED);
  });
});

/**
 * `saveFeedback` against a REAL Postgres, through the real submission
 * feedback service: classroom X's teacher naming classroom Y's submission
 * gets the 404 `addGrade` answers, and nothing is stored or recorded on Y's
 * submission; the same teacher's save in X is stored and recorded once, by
 * the service, for the actor the route built, without the text.
 *
 * Only the gate is stood in for (it hands back the classroom the teacher is
 * authorized in, as the real one does), so the classroom the service scopes
 * by is the gate's.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms, submissions, feedback
 * and audit rows). Skipped unless DATABASE_URL names a LOCAL, non-shared
 * database, like the services' integration tests.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: async () => gate.current,
  assertClassroomMutationAllowed: () => {},
  addClassroomAuditLog: vi.fn(),
}));
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: async () => null,
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMutationRefusal: async () => {},
  recordRefusal: async () => {},
}));
vi.mock('@trigger.dev/sdk', () => ({
  auth: { createPublicToken: async () => 'token' },
  tasks: { trigger: vi.fn() },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('saveFeedback (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let orgId: string | null = null;
  let prisma: Awaited<ReturnType<typeof loadPrisma>>;
  let route: typeof import('../route.ts');

  const loadPrisma = async () => (await import('@classmoji/database')).default();

  interface Side {
    classroomId: string;
    teacherId: string;
    submissionId: string;
  }
  let X: Side;
  let Y: Side;

  const makeSide = async (label: string): Promise<Side> => {
    const classroom = await prisma.classroom.create({
      data: {
        slug: `svfb-${label}-${suite}`,
        git_org_id: orgId!,
        name: `Save feedback ${label} ${suite}`,
        content_namespace: `svfb-${label}-${suite}`,
        content_repo: `content-svfb-${label}-${suite}`,
      },
      select: { id: true },
    });
    const teacher = await prisma.user.create({
      data: { email: `svfb-t-${label}-${suite}@example.test`, name: `Teacher ${label}` },
      select: { id: true },
    });
    const student = await prisma.user.create({
      data: { email: `svfb-s-${label}-${suite}@example.test`, name: `Student ${label}` },
      select: { id: true },
    });
    userIds.push(teacher.id, student.id);
    await prisma.classroomMembership.createMany({
      data: [
        { classroom_id: classroom.id, user_id: teacher.id, role: 'TEACHER' },
        { classroom_id: classroom.id, user_id: student.id, role: 'STUDENT' },
      ],
    });
    const module = await prisma.module.create({
      data: { classroom_id: classroom.id, title: `Module ${label}` },
      select: { id: true },
    });
    const repository = await prisma.repository.create({
      data: {
        classroom_id: classroom.id,
        title: `lab-${label}-${suite}`,
        template: 'org/template',
        type: 'INDIVIDUAL',
      },
      select: { id: true },
    });
    const assignment = await prisma.assignment.create({
      data: {
        module_id: module.id,
        type: 'REPO',
        submission_mode: 'REPO',
        feedback_place: 'IN_APP',
        repository_id: repository.id,
        title: `Lab ${label}`,
      },
      select: { id: true },
    });
    const gitRepo = await prisma.gitRepo.create({
      data: {
        provider: 'GITHUB',
        provider_id: `svfb-${label}-${suite}`,
        name: `lab-${label}-${suite}`,
        classroom_id: classroom.id,
        repository_id: repository.id,
        student_id: student.id,
      },
      select: { id: true },
    });
    const submission = await prisma.gitRepoAssignment.create({
      data: { provider: 'GITHUB', git_repo_id: gitRepo.id, assignment_id: assignment.id },
      select: { id: true },
    });
    return { classroomId: classroom.id, teacherId: teacher.id, submissionId: submission.id };
  };

  /** The gate as the real one answers for `side`'s teacher. */
  const signInAs = (side: Side) => {
    gate.current = {
      userId: side.teacherId,
      classroom: { id: side.classroomId, slug: 'cs52', status: 'ACTIVE' },
      membership: { id: 'm', role: 'TEACHER' },
      impersonatedBy: null,
    };
  };

  const post = (body: unknown) =>
    route.action({
      params: { class: 'cs52' },
      request: new Request('http://localhost/api/gitRepoAssignment/cs52?action=saveFeedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    } as unknown as Parameters<typeof route.action>[0]);

  const unwrap = (result: unknown) => {
    const r = result as { type?: string; data?: unknown; init?: { status?: number } };
    return r?.type === 'DataWithResponseInit'
      ? { body: r.data as Record<string, unknown>, status: r.init?.status ?? 200 }
      : { body: result as Record<string, unknown>, status: 200 };
  };

  beforeAll(async () => {
    prisma = await loadPrisma();
    route = await import('../route.ts');
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `svfb-${suite}`, login: `svfb-${suite}` },
    });
    orgId = org.id;
    X = await makeSide('x');
    Y = await makeSide('y');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it("classroom X's teacher naming classroom Y's submission: 404, nothing stored or recorded", async () => {
    signInAs(X);
    const { body, status } = unwrap(
      await post({ gitRepoAssignmentId: Y.submissionId, feedback: 'Not yours to write.' })
    );
    expect(status).toBe(404);
    expect(body.error).toBe('Submission not found for this classroom.');
    expect(
      await prisma.submissionFeedback.findUnique({
        where: { git_repo_assignment_id: Y.submissionId },
      })
    ).toBeNull();
    expect(await prisma.auditLog.count({ where: { resource_id: Y.submissionId } })).toBe(0);
  });

  it("and the other way round: Y's teacher cannot write on X's submission", async () => {
    signInAs(Y);
    const { status } = unwrap(await post({ gitRepoAssignmentId: X.submissionId, feedback: 'x' }));
    expect(status).toBe(404);
    expect(
      await prisma.submissionFeedback.findUnique({
        where: { git_repo_assignment_id: X.submissionId },
      })
    ).toBeNull();
  });

  it("X's teacher writes on X's submission: stored, and one row by the service, without the text", async () => {
    signInAs(X);
    const { body, status } = unwrap(
      await post({ gitRepoAssignmentId: X.submissionId, feedback: '  Clear tests.  ' })
    );
    expect(status).toBe(200);
    expect(body).toMatchObject({
      success: 'Feedback saved',
      changed: true,
      feedback: { text: 'Clear tests.', authorName: 'Teacher x' },
    });
    const stored = await prisma.submissionFeedback.findUnique({
      where: { git_repo_assignment_id: X.submissionId },
    });
    expect(stored).toMatchObject({ body: 'Clear tests.', author_id: X.teacherId });
    const rows = await prisma.auditLog.findMany({
      where: { resource_id: X.submissionId },
      select: { user_id: true, classroom_id: true, role: true, action: true, data: true },
    });
    expect(rows).toEqual([
      {
        user_id: X.teacherId,
        classroom_id: X.classroomId,
        role: 'TEACHER',
        action: 'UPDATE',
        data: expect.objectContaining({
          tool: 'web:submission_feedback.save',
          field: 'feedback',
          length: 12,
        }),
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain('Clear tests.');
  });
});

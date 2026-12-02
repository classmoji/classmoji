/**
 * `saveFeedback` on api.gitRepoAssignment.$class: the teaching team's one
 * feedback text on a submission.
 *
 *   - The gate is the grading one (OWNER, TEACHER, ASSISTANT): a STUDENT
 *     never reaches the service.
 *   - The classroom is the gated one, never a body's: user A in classroom X
 *     and user B in classroom Y each write in their own, and a submission the
 *     service does not find in it answers as `addGrade` answers one of
 *     another classroom (404, "Submission not found for this classroom.").
 *     (That the service changes nothing for such an id is pinned against a
 *     real database in saveFeedback.integration.test.ts and the service's own
 *     integration test.)
 *   - Refused, and recorded as ACCESS_DENIED with the web refusal recorder:
 *     a LOCKED classroom for a non-owner (`classroom_locked`), viewing as
 *     someone (`impersonating`), the caller's own submission (`self`).
 *   - A wrong place and an over-long text are a 400 with a plain sentence;
 *     a body that is not text is refused rather than read as a clear.
 *   - The service records the change, for the actor `auditActor` builds
 *     (tool `web:submission_feedback.save`); the route writes no row itself.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { canMutateClassroom, type ClassroomStatusInput } from '@classmoji/auth/predicates';

const mocks = vi.hoisted(() => ({
  role: 'TEACHER' as string,
  status: 'ACTIVE' as string,
  userId: 'ta-a' as string,
  classroomId: 'class-x' as string,
  impersonatedBy: null as string | null,
  gate: vi.fn(),
  setForSubmission: vi.fn(),
  serviceAuditRecord: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  refusalRecord: vi.fn(),
  requestImpersonator: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.gate(...a),
  // The real rule: a LOCKED or UNPUBLISHED classroom is read-only for all but its owner.
  assertClassroomMutationAllowed: (args: ClassroomStatusInput) => {
    if (!canMutateClassroom(args)) throw new Response('Classroom locked', { status: 403 });
  },
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));
// The refusal recorder is the real one; the row it writes lands here.
vi.mock('@classmoji/services/audit', () => ({
  record: (...a: unknown[]) => mocks.refusalRecord(...a),
  recordNonMemberRefusal: vi.fn(),
  withImpersonator: (data: object, by: string | null | undefined) =>
    by ? { ...data, impersonated_by: by } : data,
}));
vi.mock('@trigger.dev/sdk', () => ({
  auth: { createPublicToken: async () => 'token' },
  tasks: { trigger: vi.fn() },
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    audit: { record: (...a: unknown[]) => mocks.serviceAuditRecord(...a) },
    submissionFeedback: {
      setForSubmission: (...a: unknown[]) => mocks.setForSubmission(...a),
    },
  },
  HelperService: {},
}));

const route = await import('../route.ts');

const post = (body: unknown, slug = 'cs52') =>
  route.action({
    params: { class: slug },
    request: new Request(`http://localhost/api/gitRepoAssignment/${slug}?action=saveFeedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as unknown as Parameters<typeof route.action>[0]);

/** A react-router `data()` result: its payload and status. */
const unwrap = (result: unknown) => {
  const r = result as { type?: string; data?: unknown; init?: { status?: number } };
  return r?.type === 'DataWithResponseInit'
    ? { body: r.data as Record<string, unknown>, status: r.init?.status ?? 200 }
    : { body: result as Record<string, unknown>, status: 200 };
};

const STORED = {
  gitRepoAssignmentId: 'gra-1',
  body: 'Nice work.',
  author: { id: 'ta-a', name: 'Ada TA' },
  createdAt: new Date('2026-12-01T10:00:00Z'),
  updatedAt: new Date('2026-12-02T15:30:00Z'),
};

beforeEach(() => {
  for (const m of Object.values(mocks)) if (typeof m === 'function') m.mockReset();
  mocks.role = 'TEACHER';
  mocks.status = 'ACTIVE';
  mocks.userId = 'ta-a';
  mocks.classroomId = 'class-x';
  mocks.impersonatedBy = null;
  // The gate as the real one behaves: the caller's role must be allowed.
  mocks.gate.mockImplementation(async ({ allowedRoles }: { allowedRoles: string[] }) => {
    if (!allowedRoles.includes(mocks.role)) throw new Response('Forbidden', { status: 403 });
    return {
      userId: mocks.userId,
      classroom: { id: mocks.classroomId, slug: 'cs52', status: mocks.status },
      membership: { id: 'm-1', role: mocks.role },
      impersonatedBy: mocks.impersonatedBy,
    };
  });
  mocks.requestImpersonator.mockImplementation(async () => mocks.impersonatedBy);
  mocks.setForSubmission.mockResolvedValue({
    ok: true,
    changed: true,
    cleared: false,
    feedback: STORED,
    audit: { written: true, missed: false },
  });
});

describe('saveFeedback — the gate', () => {
  it('is the grading gate: OWNER, TEACHER and ASSISTANT, with its own action name', async () => {
    await post({ gitRepoAssignmentId: 'gra-1', feedback: 'Nice work.' });
    expect(mocks.gate).toHaveBeenCalledWith(
      expect.objectContaining({
        classroomSlug: 'cs52',
        allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
        resourceType: 'GIT_REPO_ASSIGNMENT',
        attemptedAction: 'save_feedback',
      })
    );
  });

  it.each(['OWNER', 'TEACHER', 'ASSISTANT'])('lets %s write', async role => {
    mocks.role = role;
    const { status } = unwrap(await post({ gitRepoAssignmentId: 'gra-1', feedback: 'x' }));
    expect(status).toBe(200);
    expect(mocks.setForSubmission).toHaveBeenCalledTimes(1);
  });

  it('refuses a STUDENT at the gate: the service is never asked', async () => {
    mocks.role = 'STUDENT';
    await expect(post({ gitRepoAssignmentId: 'gra-1', feedback: 'x' })).rejects.toMatchObject({
      status: 403,
    });
    expect(mocks.setForSubmission).not.toHaveBeenCalled();
  });
});

describe('saveFeedback — users and classrooms', () => {
  it("writes user A's text in classroom X, as user A", async () => {
    await post({ gitRepoAssignmentId: 'gra-x', feedback: 'From A' });
    expect(mocks.setForSubmission).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'class-x',
      gitRepoAssignmentId: 'gra-x',
      body: 'From A',
      actor: {
        userId: 'ta-a',
        role: 'TEACHER',
        tool: 'web:submission_feedback.save',
        impersonatedBy: null,
      },
    });
  });

  it("writes user B's in classroom Y, as user B", async () => {
    mocks.userId = 'ta-b';
    mocks.classroomId = 'class-y';
    mocks.role = 'ASSISTANT';
    await post({ gitRepoAssignmentId: 'gra-y', feedback: 'From B' });
    expect(mocks.setForSubmission).toHaveBeenCalledWith(
      expect.objectContaining({
        classroomId: 'class-y',
        gitRepoAssignmentId: 'gra-y',
        actor: expect.objectContaining({ userId: 'ta-b', role: 'ASSISTANT' }),
      })
    );
  });

  it('never takes the classroom or the author from the body', async () => {
    await post({
      gitRepoAssignmentId: 'gra-x',
      feedback: 'x',
      classroomId: 'class-y',
      classroom_id: 'class-y',
      userId: 'someone-else',
      author_id: 'someone-else',
    });
    const call = mocks.setForSubmission.mock.calls[0][0];
    expect(call.classroomId).toBe('class-x');
    expect(call.actor.userId).toBe('ta-a');
    expect(Object.keys(call).sort()).toEqual(
      ['actor', 'body', 'classroomId', 'gitRepoAssignmentId'].sort()
    );
  });

  it('answers a submission of another classroom as addGrade does: 404, and nothing written', async () => {
    mocks.setForSubmission.mockResolvedValue({
      ok: false,
      reason: 'not_found',
      audit: { written: false, missed: false },
    });
    const { body, status } = unwrap(
      await post({ gitRepoAssignmentId: 'gra-of-class-y', feedback: 'x' })
    );
    expect(status).toBe(404);
    expect(body).toEqual({
      action: 'save-submission-feedback',
      error: 'Submission not found for this classroom.',
    });
    expect(mocks.refusalRecord).not.toHaveBeenCalled();
  });

  it('answers a missing id the same way, without asking the service', async () => {
    const { body, status } = unwrap(await post({ feedback: 'x' }));
    expect(status).toBe(404);
    expect(body.error).toBe('Submission not found for this classroom.');
    expect(mocks.setForSubmission).not.toHaveBeenCalled();
  });
});

describe('saveFeedback — refusals, recorded', () => {
  const refusalRow = (reason: string, extra: Record<string, unknown> = {}) => ({
    user_id: mocks.userId,
    classroom_id: mocks.classroomId,
    role: mocks.role,
    resource_type: 'CLASSROOM',
    resource_id: mocks.classroomId,
    action: 'ACCESS_DENIED',
    data: { tool: 'web:api.gitRepoAssignment', reason, ...extra },
  });

  it('refuses a non-owner in a LOCKED classroom, and records it', async () => {
    mocks.status = 'LOCKED';
    await expect(post({ gitRepoAssignmentId: 'gra-1', feedback: 'x' })).rejects.toMatchObject({
      status: 403,
    });
    expect(mocks.setForSubmission).not.toHaveBeenCalled();
    expect(mocks.refusalRecord).toHaveBeenCalledExactlyOnceWith(refusalRow('classroom_locked'));
  });

  it('lets the owner write in a LOCKED classroom', async () => {
    mocks.status = 'LOCKED';
    mocks.role = 'OWNER';
    const { status } = unwrap(await post({ gitRepoAssignmentId: 'gra-1', feedback: 'x' }));
    expect(status).toBe(200);
    expect(mocks.refusalRecord).not.toHaveBeenCalled();
  });

  it('refuses while a platform admin is viewing as the caller, and records it', async () => {
    mocks.impersonatedBy = 'admin-7';
    const { body, status } = unwrap(await post({ gitRepoAssignmentId: 'gra-1', feedback: 'x' }));
    expect(status).toBe(403);
    expect(body).toEqual({
      action: 'save-submission-feedback',
      error: "Writing feedback isn't available while viewing as another user.",
    });
    expect(mocks.setForSubmission).not.toHaveBeenCalled();
    expect(mocks.refusalRecord).toHaveBeenCalledExactlyOnceWith(
      refusalRow('impersonating', { impersonated_by: 'admin-7' })
    );
  });

  it("refuses the caller's own submission, and records it", async () => {
    mocks.setForSubmission.mockResolvedValue({
      ok: false,
      reason: 'self',
      audit: { written: false, missed: false },
    });
    const { body, status } = unwrap(await post({ gitRepoAssignmentId: 'gra-1', feedback: 'x' }));
    expect(status).toBe(403);
    expect(body).toEqual({
      action: 'save-submission-feedback',
      error: "You can't write feedback on your own submission.",
    });
    expect(mocks.refusalRecord).toHaveBeenCalledExactlyOnceWith(refusalRow('self'));
  });
});

describe('saveFeedback — what it refuses as invalid', () => {
  it('a place other than In Classmoji: 400', async () => {
    mocks.setForSubmission.mockResolvedValue({
      ok: false,
      reason: 'wrong_place',
      place: 'ISSUE',
      audit: { written: false, missed: false },
    });
    const { body, status } = unwrap(await post({ gitRepoAssignmentId: 'gra-1', feedback: 'x' }));
    expect(status).toBe(400);
    expect(body.error).toBe("This assignment's feedback isn't written in Classmoji.");
  });

  it('a text over the cap: 400', async () => {
    mocks.setForSubmission.mockResolvedValue({
      ok: false,
      reason: 'too_long',
      audit: { written: false, missed: false },
    });
    const { body, status } = unwrap(await post({ gitRepoAssignmentId: 'gra-1', feedback: 'x' }));
    expect(status).toBe(400);
    expect(body.error).toBe('Feedback can be at most 10,000 characters.');
  });

  it.each([[undefined], [null], [42], [{ text: 'x' }]])(
    'a feedback that is not text (%o) is refused, never read as a clear',
    async feedback => {
      const { status } = unwrap(await post({ gitRepoAssignmentId: 'gra-1', feedback }));
      expect(status).toBe(400);
      expect(mocks.setForSubmission).not.toHaveBeenCalled();
    }
  );

  it('an empty text is a clear, passed on as sent', async () => {
    mocks.setForSubmission.mockResolvedValue({
      ok: true,
      changed: true,
      cleared: true,
      feedback: null,
      audit: { written: true, missed: false },
    });
    const { body } = unwrap(await post({ gitRepoAssignmentId: 'gra-1', feedback: '' }));
    expect(mocks.setForSubmission.mock.calls[0][0].body).toBe('');
    expect(body).toEqual({
      action: 'save-submission-feedback',
      success: 'Feedback removed',
      changed: true,
      cleared: true,
      feedback: null,
    });
  });
});

describe('saveFeedback — the answer and the audit', () => {
  it('answers the stored text, its author and time', async () => {
    const { body, status } = unwrap(
      await post({ gitRepoAssignmentId: 'gra-1', feedback: '  Nice work.  ' })
    );
    expect(status).toBe(200);
    expect(body).toEqual({
      action: 'save-submission-feedback',
      success: 'Feedback saved',
      changed: true,
      cleared: false,
      feedback: {
        text: 'Nice work.',
        authorName: 'Ada TA',
        updatedAt: '2026-12-02T15:30:00.000Z',
      },
    });
  });

  it('says so when nothing changed', async () => {
    mocks.setForSubmission.mockResolvedValue({
      ok: true,
      changed: false,
      cleared: false,
      feedback: STORED,
      audit: { written: false, missed: false },
    });
    const { body } = unwrap(await post({ gitRepoAssignmentId: 'gra-1', feedback: 'Nice work.' }));
    expect(body.success).toBe('Feedback unchanged');
    expect(body.changed).toBe(false);
  });

  it('writes no audit row of its own, whatever the outcome', async () => {
    await post({ gitRepoAssignmentId: 'gra-1', feedback: 'x' });
    mocks.setForSubmission.mockResolvedValue({
      ok: false,
      reason: 'not_found',
      audit: { written: false, missed: false },
    });
    await post({ gitRepoAssignmentId: 'gra-2', feedback: 'x' });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
    expect(mocks.serviceAuditRecord).not.toHaveBeenCalled();
    expect(mocks.refusalRecord).not.toHaveBeenCalled();
  });
});

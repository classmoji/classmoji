import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Refusals api.quiz makes after its gate write one ACCESS_DENIED row each
 * (`@classmoji/auth/refusal-audit`), in the classroom the gate authorized, for
 * the caller and the role it enforced: a member acting on someone else's
 * attempt (`not_owner`), a classroom whose quizzes are hidden
 * (`feature_off`), a LOCKED classroom (`classroom_locked`). The answer is the
 * one the caller always got, and a failed write does not change it. The
 * attempt's id, which came with the request, is not in the row.
 */

const mocks = vi.hoisted(() => ({
  quizFindById: vi.fn(),
  attemptFindById: vi.fn(),
  findWithMessages: vi.fn(),
  updateDurations: vi.fn(),
  gate: vi.fn(),
  visible: vi.fn(),
  record: vi.fn(),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    entitlement: { isQuizRuntimeConfigured: () => true },
    quiz: { findById: (...a: unknown[]) => mocks.quizFindById(...a) },
    quizAttempt: {
      findById: (...a: unknown[]) => mocks.attemptFindById(...a),
      findWithMessages: (...a: unknown[]) => mocks.findWithMessages(...a),
      updateDurations: (...a: unknown[]) => mocks.updateDurations(...a),
      createNew: vi.fn(),
    },
    quizSourceMaterial: { countStartable: vi.fn() },
  },
  QuizAttemptNotFoundError: class QuizAttemptNotFoundError extends Error {},
}));
vi.mock('@classmoji/services/audit', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/audit')>()),
  record: (...a: unknown[]) => mocks.record(...a),
}));
vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.gate(...a),
  addClassroomAuditLog: vi.fn(),
}));
vi.mock('~/utils/classroomProFlag.server', () => ({
  quizzesVisibleOrThrow: (...a: unknown[]) => mocks.visible(...a),
}));
// The platform rule: non-owners are refused in a LOCKED classroom.
vi.mock('~/utils/routeAuth.server', () => ({
  assertClassroomMutationAllowed: ({ status, role }: { status: string; role: string }) => {
    if (status === 'LOCKED' && role !== 'OWNER') {
      throw new Response(JSON.stringify({ error: 'CLASSROOM_LOCKED' }), { status: 403 });
    }
  },
}));
vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: vi.fn(async () => ({ userId: 'student-1', session: {} })),
}));
vi.mock('../previewRepoAccess.server', () => ({ previewRepoAccess: async () => 'readable' }));

const { action } = await import('../route.ts');

const post = (body: Record<string, unknown>) =>
  action({
    request: new Request('http://localhost/api/quiz', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as unknown as Parameters<typeof action>[0]) as Promise<Response>;

const attempt = (id: string, userId: string, classroomId = 'class-x') => ({
  id,
  quiz_id: 'quiz-1',
  user_id: userId,
  completed_at: null,
  agent_runtime: 'trigger_chat',
  quiz: { id: 'quiz-1', classroom_id: classroomId },
});

let status = 'ACTIVE';

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  status = 'ACTIVE';
  mocks.quizFindById.mockImplementation(async (id: string) => ({
    id,
    classroom_id: id === 'quiz-y' ? 'class-y' : 'class-x',
  }));
  mocks.gate.mockImplementation(async ({ classroomId }: { classroomId: string }) => ({
    userId: 'student-1',
    classroom: { id: classroomId, status, git_organization: { login: 'org' } },
    membership: { role: 'STUDENT' },
  }));
  mocks.visible.mockResolvedValue(true);
  mocks.record.mockResolvedValue({ written: true });
  // Someone else's attempt.
  mocks.attemptFindById.mockResolvedValue(attempt('attempt-of-b', 'student-2'));
  mocks.findWithMessages.mockResolvedValue({ attempt: attempt('attempt-of-b', 'student-2') });
});

const refusal = (reason: string, classroomId = 'class-x') => ({
  user_id: 'student-1',
  classroom_id: classroomId,
  role: 'STUDENT',
  resource_type: 'CLASSROOM',
  resource_id: classroomId,
  action: 'ACCESS_DENIED',
  data: { tool: 'web:api.quiz', reason },
});

describe('api.quiz refusal rows', () => {
  it("timing on someone else's attempt: the same 403, one not_owner row", async () => {
    const res = await post({ _action: 'updateMetrics', attemptId: 'attempt-of-b', durations: {} });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'Forbidden' });
    expect(mocks.updateDurations).not.toHaveBeenCalled();
    expect(mocks.record.mock.calls.map(c => c[0])).toEqual([refusal('not_owner')]);
    expect(JSON.stringify(mocks.record.mock.calls)).not.toContain('attempt-of-b');
  });

  it("resuming someone else's attempt: the same 403, one not_owner row", async () => {
    const res = await post({ _action: 'startQuiz', quizId: 'quiz-1', attemptId: 'attempt-of-b' });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mocks.record.mock.calls.map(c => c[0])).toEqual([refusal('not_owner')]);
  });

  it('in the classroom the gate authorized (classroom X vs Y)', async () => {
    mocks.attemptFindById.mockResolvedValue(attempt('attempt-of-b', 'student-2', 'class-y'));
    await post({ _action: 'updateMetrics', attemptId: 'attempt-of-b', durations: {} });
    expect(mocks.gate).toHaveBeenCalledWith(expect.objectContaining({ classroomId: 'class-y' }));
    expect(mocks.record.mock.calls.map(c => c[0])).toEqual([refusal('not_owner', 'class-y')]);
  });

  it('quizzes hidden in the classroom: the same refusal, one feature_off row', async () => {
    mocks.visible.mockResolvedValue(false);
    const res = await post({ _action: 'startQuiz', quizId: 'quiz-1' });
    expect(res.status).toBe(403);
    expect(mocks.record.mock.calls.map(c => c[0])).toEqual([refusal('feature_off')]);
  });

  it('a LOCKED classroom: the gate refuses as before, one classroom_locked row', async () => {
    status = 'LOCKED';
    const res = await post({ _action: 'startQuiz', quizId: 'quiz-1' });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'CLASSROOM_LOCKED' });
    expect(mocks.record.mock.calls.map(c => c[0])).toEqual([refusal('classroom_locked')]);
  });

  it("the caller's own attempt writes no refusal row", async () => {
    mocks.attemptFindById.mockResolvedValue(attempt('attempt-mine', 'student-1'));
    mocks.updateDurations.mockResolvedValue({});
    await post({ _action: 'updateMetrics', attemptId: 'attempt-mine', durations: {} });
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('a failed write leaves the refusal exactly as it was', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.record.mockRejectedValue(new Error('database away'));
    const res = await post({ _action: 'updateMetrics', attemptId: 'attempt-of-b', durations: {} });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'Forbidden' });
    quiet.mockRestore();
  });

  it('a repeated refusal is the identical row', async () => {
    await post({ _action: 'updateMetrics', attemptId: 'attempt-of-b', durations: {} });
    await post({ _action: 'updateMetrics', attemptId: 'attempt-of-b', durations: {} });
    expect(mocks.record.mock.calls[1][0]).toEqual(mocks.record.mock.calls[0][0]);
  });
});

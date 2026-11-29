import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A quiz attempt api.quiz makes for its caller (startQuiz without an attempt
 * id, restartQuiz) writes one audit row once it exists: QUIZ_ATTEMPT / CREATE
 * on the new attempt, in the classroom the gate authorized (the quiz's own),
 * for the caller and the role the gate enforced. Resuming an attempt, a
 * refused start and the timing actions write none.
 */

const mocks = vi.hoisted(() => ({
  quizFindById: vi.fn(),
  attemptFindById: vi.fn(),
  findWithMessages: vi.fn(),
  createNew: vi.fn(),
  updateAgentConfig: vi.fn(),
  updateDurations: vi.fn(),
  recordModalClosed: vi.fn(),
  modalGap: vi.fn(),
  gate: vi.fn(),
  addClassroomAuditLog: vi.fn(),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    entitlement: { isQuizRuntimeConfigured: () => true },
    quiz: { findById: (...a: unknown[]) => mocks.quizFindById(...a) },
    quizAttempt: {
      findById: (...a: unknown[]) => mocks.attemptFindById(...a),
      findWithMessages: (...a: unknown[]) => mocks.findWithMessages(...a),
      createNew: (...a: unknown[]) => mocks.createNew(...a),
      updateAgentConfig: (...a: unknown[]) => mocks.updateAgentConfig(...a),
      updateDurations: (...a: unknown[]) => mocks.updateDurations(...a),
      recordModalClosed: (...a: unknown[]) => mocks.recordModalClosed(...a),
      calculateAndApplyModalGap: (...a: unknown[]) => mocks.modalGap(...a),
    },
    quizSourceMaterial: { countStartable: vi.fn() },
  },
  QuizAttemptNotFoundError: class QuizAttemptNotFoundError extends Error {},
}));
vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.gate(...a),
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('~/utils/classroomProFlag.server', () => ({ quizzesVisibleOrThrow: async () => true }));
vi.mock('~/utils/routeAuth.server', () => ({ assertClassroomMutationAllowed: () => undefined }));
vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: vi.fn(async () => ({ token: 'gh', userLogin: 'teacher', session: {} })),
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

/** An attempt row of `quizId`, owned by `userId`, on the chat runtime. */
const attempt = (id: string, userId = 'student-1', quizId = 'quiz-1') => ({
  id,
  quiz_id: quizId,
  user_id: userId,
  completed_at: null,
  agent_runtime: 'trigger_chat',
  quiz: { id: quizId, classroom_id: 'class-x' },
});

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  // Quiz X belongs to classroom X, quiz Y to classroom Y.
  mocks.quizFindById.mockImplementation(async (id: string) => ({
    id,
    classroom_id: id === 'quiz-y' ? 'class-y' : 'class-x',
  }));
  mocks.gate.mockImplementation(async ({ classroomId }: { classroomId: string }) => ({
    userId: 'student-1',
    classroom: { id: classroomId, status: 'ACTIVE', git_organization: { login: 'org' } },
    membership: { role: 'STUDENT' },
  }));
  mocks.createNew.mockResolvedValue({
    success: true,
    attemptId: 'attempt-new',
    attemptCount: 2,
    newAttempt: true,
  });
  mocks.findWithMessages.mockImplementation(async (id: string) => ({ attempt: attempt(id) }));
  mocks.attemptFindById.mockResolvedValue(attempt('attempt-1'));
  mocks.updateDurations.mockResolvedValue({});
  mocks.recordModalClosed.mockResolvedValue({});
  mocks.modalGap.mockResolvedValue({ gapApplied: false, gapMs: 0 });
});

const row = () => mocks.addClassroomAuditLog.mock.calls[0][0];

describe('api.quiz attempt audit', () => {
  it('startQuiz records the attempt it creates, once it exists', async () => {
    const order: string[] = [];
    mocks.createNew.mockImplementation(async () => {
      order.push('create');
      return { success: true, attemptId: 'attempt-new', attemptCount: 2 };
    });
    mocks.addClassroomAuditLog.mockImplementation(async () => {
      order.push('audit');
    });

    const res = await post({ _action: 'startQuiz', quizId: 'quiz-1' });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ attemptId: 'attempt-new' });
    expect(order).toEqual(['create', 'audit']);
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    expect(row()).toEqual({
      request: expect.any(Request),
      classroomId: 'class-x',
      userId: 'student-1',
      role: 'STUDENT',
      action: 'CREATE',
      resourceType: 'QUIZ_ATTEMPT',
      resourceId: 'attempt-new',
      metadata: { tool: 'web:quiz.start', quiz_id: 'quiz-1', attempt_number: 2 },
    });
  });

  it("restartQuiz records it too, in the quiz's own classroom", async () => {
    await post({ _action: 'restartQuiz', quizId: 'quiz-y' });
    expect(mocks.gate).toHaveBeenCalledWith(expect.objectContaining({ classroomId: 'class-y' }));
    expect(row()).toMatchObject({
      classroomId: 'class-y',
      resourceId: 'attempt-new',
      metadata: { tool: 'web:quiz.restart', quiz_id: 'quiz-y', attempt_number: 2 },
    });
  });

  it("a staff preview's restart says a repository was set, never which", async () => {
    mocks.gate.mockResolvedValue({
      userId: 'teacher-1',
      classroom: { id: 'class-x', status: 'ACTIVE', git_organization: { login: 'org' } },
      membership: { role: 'TEACHER' },
    });
    await post({ _action: 'restartQuiz', quizId: 'quiz-1', repoName: 'lab-1-ann' });
    expect(mocks.updateAgentConfig).toHaveBeenCalled();
    expect(row()).toMatchObject({
      userId: 'teacher-1',
      role: 'TEACHER',
      metadata: { tool: 'web:quiz.restart', preview_repo_set: true },
    });
    expect(JSON.stringify(row().metadata)).not.toContain('lab-1-ann');
  });

  it("restartQuiz records the attempt before saving the preview's repository", async () => {
    mocks.gate.mockResolvedValue({
      userId: 'teacher-1',
      classroom: { id: 'class-x', status: 'ACTIVE', git_organization: { login: 'org' } },
      membership: { role: 'TEACHER' },
    });
    const order: string[] = [];
    mocks.createNew.mockImplementation(async () => {
      order.push('create');
      return { success: true, attemptId: 'attempt-new', attemptCount: 1 };
    });
    mocks.addClassroomAuditLog.mockImplementation(async () => {
      order.push('audit');
    });
    mocks.updateAgentConfig.mockImplementation(async () => {
      order.push('config');
      throw new Error('database away');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await post({ _action: 'restartQuiz', quizId: 'quiz-1', repoName: 'lab-1-ann' });

    // The save failing answers as before; the attempt it made is recorded.
    expect(res.status).toBe(500);
    expect(order).toEqual(['create', 'audit', 'config']);
    expect(row()).toMatchObject({
      resourceId: 'attempt-new',
      metadata: { tool: 'web:quiz.restart', preview_repo_set: true },
    });
  });

  it('resuming an attempt by id records nothing', async () => {
    const res = await post({ _action: 'startQuiz', quizId: 'quiz-1', attemptId: 'attempt-1' });
    expect(res.status).toBe(200);
    expect(mocks.createNew).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('a refused start records nothing', async () => {
    mocks.createNew.mockResolvedValue({ success: false, reason: 'max_attempts_reached' });
    expect((await post({ _action: 'startQuiz', quizId: 'quiz-1' })).status).toBe(403);
    mocks.gate.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    expect((await post({ _action: 'restartQuiz', quizId: 'quiz-1' })).status).toBe(403);
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('the timing actions record nothing', async () => {
    await post({ _action: 'updateMetrics', attemptId: 'attempt-1', totalDurationMs: 1000 });
    await post({ _action: 'recordModalClose', attemptId: 'attempt-1' });
    await post({ _action: 'recordModalOpen', attemptId: 'attempt-1' });
    expect(mocks.updateDurations).toHaveBeenCalled();
    expect(mocks.recordModalClosed).toHaveBeenCalled();
    expect(mocks.modalGap).toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });
});

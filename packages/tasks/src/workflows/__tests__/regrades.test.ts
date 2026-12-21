/**
 * Regrade workflows and quiz requests.
 *
 * Held here:
 *   - `quiz_regrade_resolved` emails the student of a resolved QUIZ request,
 *     from the database (only the request id travels): it names the quiz and
 *     the attempt, says "Score adjusted X → Y" or "Score kept X" with emoji
 *     (a `score-N` badge as its number, never a percentage), carries the
 *     staff reply escaped, and sends nothing for a repo request, an open one,
 *     or a student with no email.
 *   - `update_regrade_request` resolves a repo request through
 *     `regradeRequest.resolveRepo` (which refuses a quiz request: resolveQuiz
 *     owns its status and adjustment), passing who resolved it, and emails
 *     the student even without a submission title; the caller's surface
 *     (`tool`) travels beside `data` for the audit row.
 *   - The quiz email reads the resolution's snapshot (`resolved_emoji`), and
 *     the attempt's grade now only for a request resolved before it.
 *   - `request_regrade` creates the repo request through
 *     `regradeRequest.create` with the actor its payload names (read field by
 *     field; none for a payload queued without one), and returns the
 *     request's own fields with the service's `audit` beside them.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  create: vi.fn(),
  resolveRepo: vi.fn(),
  classroomFindById: vi.fn(),
  findScaleByClassroomId: vi.fn(),
  sendEmail: vi.fn(),
  sendBatch: vi.fn(),
  userFindById: vi.fn(),
}));

// `task()` normally returns a trigger handle; return the config so the test
// can call `run` / `onSuccess` directly.
vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@classmoji/services', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/services')>('@classmoji/services')),
  ClassmojiService: {
    regradeRequest: {
      findMany: (...a: unknown[]) => mocks.findMany(...a),
      create: (...a: unknown[]) => mocks.create(...a),
      resolveRepo: (...a: unknown[]) => mocks.resolveRepo(...a),
    },
    classroom: { findById: (...a: unknown[]) => mocks.classroomFindById(...a) },
    user: {
      findById: (...a: unknown[]) => mocks.userFindById(...a),
      findProviderUsernames: async () => new Map(),
    },
    emojiMapping: {
      findScaleByClassroomId: (...a: unknown[]) => mocks.findScaleByClassroomId(...a),
    },
  },
}));

vi.mock('../email.ts', () => ({
  sendEmailTask: { trigger: (...a: unknown[]) => mocks.sendEmail(...a) },
  sendBatchEmailTask: { trigger: (...a: unknown[]) => mocks.sendBatch(...a) },
}));

const {
  quizRegradeResolvedTask,
  updateRegradeRequestTask,
  requestRegradeTask,
  renderQuizRegradeResolvedEmail,
} = await import('../regrades.ts');
const { regradeTaskSubmission } =
  await import('../../../../services/src/classmoji/regradeTaskPayload.ts');

type Runnable<P> = { run: (payload: P) => Promise<unknown> };
const quizTask = quizRegradeResolvedTask as unknown as Runnable<{ request_id: string }>;
const updateTask = updateRegradeRequestTask as unknown as Runnable<unknown> & {
  onSuccess: (args: { payload: unknown; output?: unknown }) => Promise<void>;
};

const SCALE = { rocket: 100, '+1': 90, eyes: 80, '-1': 60, sob: 0 };

const quizRequest = (over: Record<string, unknown> = {}) => ({
  id: 'rr-1',
  classroom_id: 'class-1',
  status: 'APPROVED',
  quiz_attempt_id: 'att-2',
  previous_grade: ['-1'],
  grader_comment: 'Fair <point>, adjusted.',
  student: { id: 'stu-1', name: 'Ada', email: 'ada@school.edu' },
  quiz_attempt: {
    id: 'att-2',
    attempt_number: 2,
    partial_credit_percentage: 62,
    adjusted_emoji: 'rocket',
    quiz: { id: 'quiz-1', name: 'Quiz 1', assignment: { id: 'asg-1', title: 'Week 3 quiz' } },
  },
  git_repo_assignment: null,
  resolved_emoji: 'rocket',
  ...over,
});

type SentEmail = {
  to: string;
  template: { id: string; variables: Record<string, string> };
};
const sent = () => mocks.sendEmail.mock.calls[0][0] as SentEmail;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.classroomFindById.mockResolvedValue({ id: 'class-1', name: 'CS 52' });
  mocks.findScaleByClassroomId.mockResolvedValue(SCALE);
  mocks.sendEmail.mockResolvedValue({ id: 'run-email' });
});

describe('quiz_regrade_resolved', () => {
  it('emails "Score adjusted X → Y", the quiz, the attempt and the escaped reply', async () => {
    mocks.findMany.mockResolvedValue([quizRequest()]);

    await expect(quizTask.run({ request_id: 'rr-1' })).resolves.toEqual({ sent: true });

    expect(mocks.findMany).toHaveBeenCalledWith({ id: 'rr-1' });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const email = sent();
    expect(email.to).toBe('ada@school.edu');
    expect(email.template.id).toBe('notification');
    const v = email.template.variables;
    expect(v.SUBJECT).toBe('[Classmoji] CS 52 - Regrade request resolved');
    expect(v.MESSAGE_TEXT).toContain('Week 3 quiz (attempt 2) in CS 52');
    expect(v.MESSAGE_TEXT).toContain('Score adjusted 👎 → 🚀');
    expect(v.MESSAGE_TEXT).toContain('Fair <point>, adjusted.');
    // The HTML carries the reply escaped, never as markup.
    expect(v.MESSAGE_HTML).toContain('Fair &lt;point&gt;, adjusted.');
    expect(v.MESSAGE_HTML).not.toContain('<point>');
    // No percentage anywhere.
    expect(JSON.stringify(v)).not.toMatch(/\d+(\.\d+)?\s?%/);
  });

  it('says "Score kept" for a denied request', async () => {
    mocks.findMany.mockResolvedValue([
      quizRequest({
        status: 'DENIED',
        grader_comment: 'The rubric holds.',
        resolved_emoji: '-1',
        quiz_attempt: { ...quizRequest().quiz_attempt, adjusted_emoji: null },
      }),
    ]);

    await quizTask.run({ request_id: 'rr-1' });

    expect(sent().template.variables.MESSAGE_TEXT).toContain('Score kept 👎');
    expect(sent().template.variables.MESSAGE_TEXT).not.toContain('Score adjusted');
  });

  it('says what the resolution set, not what the attempt reads now', async () => {
    // Adjusted to 👀 at resolution, adjusted again to 🚀 directly afterwards.
    mocks.findMany.mockResolvedValue([quizRequest({ resolved_emoji: 'eyes' })]);
    await quizTask.run({ request_id: 'rr-1' });
    expect(sent().template.variables.MESSAGE_TEXT).toContain('Score adjusted 👎 → 👀');
  });

  it('reads the attempt for a request resolved before the snapshot existed', async () => {
    mocks.findMany.mockResolvedValue([quizRequest({ resolved_emoji: null })]);
    await quizTask.run({ request_id: 'rr-1' });
    expect(sent().template.variables.MESSAGE_TEXT).toContain('Score adjusted 👎 → 🚀');
  });

  it('sends nothing for a repo request, an open one, or a student with no email', async () => {
    for (const request of [
      quizRequest({ quiz_attempt_id: null, quiz_attempt: null }),
      quizRequest({ status: 'IN_REVIEW' }),
      quizRequest({ student: { id: 'stu-1', name: 'Ada', email: null } }),
    ]) {
      mocks.findMany.mockResolvedValue([request]);
      await expect(quizTask.run({ request_id: 'rr-1' })).resolves.toEqual({ sent: false });
    }
    mocks.findMany.mockResolvedValue([]);
    await expect(quizTask.run({ request_id: 'rr-gone' })).resolves.toEqual({ sent: false });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('renders a score-N badge as its number, never as a percentage', () => {
    const template = renderQuizRegradeResolvedEmail({
      classroomName: null,
      studentName: null,
      quizName: 'Quiz 1',
      attemptNumber: null,
      status: 'APPROVED',
      previousEmoji: 'score-60',
      currentEmoji: 'score-90',
      reply: null,
    });
    expect(template.variables.MESSAGE_TEXT).toBe(
      'Your regrade request for Quiz 1 in your classroom has been reviewed.\n\nScore adjusted 60 → 90'
    );
    expect(template.variables.SUBJECT).toBe('[Classmoji] - Regrade request resolved');
  });
});

describe('request_regrade', () => {
  const requestTask = requestRegradeTask as unknown as {
    run: (payload: unknown) => Promise<unknown>;
    onSuccess: (args: { payload: unknown }) => Promise<void>;
  };

  const PAYLOAD = {
    classroom_id: 'class-1',
    gitRepoAssignment: { id: 'gra-1', provider_issue_number: null, git_repo: { name: 'r' } },
    student_id: 'stu-1',
    student_comment: 'please',
    previous_grade: ['+1'],
  };
  const REQUEST = { id: 'rr-1', status: 'IN_REVIEW', previous_grade: ['+1'] };
  const ACTOR = {
    userId: 'stu-1',
    role: 'STUDENT',
    tool: 'regrade_create',
    impersonatedBy: 'admin-1',
    clientId: 'client-1',
    via: 'mcp',
  };

  it('creates the request for the actor the payload names, field by field', async () => {
    mocks.create.mockResolvedValue({ request: REQUEST, audit: { written: 1, missed: 0 } });

    const output = await requestTask.run({
      ...PAYLOAD,
      auditActor: { ...ACTOR, extra: 'not an actor field' },
    });

    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledWith({
      classroom_id: 'class-1',
      git_repo_assignment_id: 'gra-1',
      student_id: 'stu-1',
      student_comment: 'please',
      previous_grade: ['+1'],
      actor: ACTOR,
    });
    // The request's own fields, as before, and what became of its row.
    expect(output).toEqual({ ...REQUEST, audit: { written: 1, missed: 0 } });
  });

  it('records nothing for a payload queued without an actor, or with a malformed one', async () => {
    mocks.create.mockResolvedValue({ request: REQUEST, audit: { written: 0, missed: 0 } });

    await requestTask.run(PAYLOAD);
    await requestTask.run({ ...PAYLOAD, auditActor: { userId: 'stu-1', role: 'NOBODY' } });

    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(mocks.create.mock.calls[0][0].actor).toBeNull();
    expect(mocks.create.mock.calls[1][0].actor).toBeNull();
  });

  it('emails every assigned grader with an address, from the payload the callers build', async () => {
    mocks.classroomFindById.mockResolvedValue({
      id: 'class-1',
      git_namespace: null,
      git_organization: { login: 'org', provider: 'GITHUB' },
    });
    mocks.userFindById.mockResolvedValue({ id: 'stu-1', name: 'Ada', login: 'ada' });
    const gitRepoAssignment = regradeTaskSubmission({
      id: 'gra-1',
      provider_issue_number: null,
      git_repo: { name: 'hw1-ada' },
      assignment: { title: 'HW 1' },
      graders: [
        { grader: { name: 'Ta One', email: 'ta1@example.com' } },
        { grader: { name: 'Ta Two', email: 'ta2@example.com' } },
        { grader: { name: 'No Address', email: null } },
      ],
    });

    await requestTask.onSuccess({
      payload: {
        classroom_id: 'class-1',
        gitRepoAssignment,
        student_id: 'stu-1',
        student_comment: 'please',
        previous_grade: ['+1'],
      },
    });

    expect(mocks.sendBatch).toHaveBeenCalledTimes(1);
    const { emails } = mocks.sendBatch.mock.calls[0][0] as {
      emails: Array<{ to: string; template: { variables: Record<string, string> } }>;
    };
    expect(emails.map(e => e.to)).toEqual(['ta1@example.com', 'ta2@example.com']);
    expect(emails[0].template.variables).toMatchObject({
      ASSIGNMENT_TITLE: 'HW 1',
      STUDENT_NAME: 'Ada',
      ISSUE_URL: 'https://github.com/org/hw1-ada',
    });
  });
});

describe('update_regrade_request', () => {
  it('resolves through resolveRepo with the reply and who resolved it', async () => {
    mocks.resolveRepo.mockResolvedValue({
      request: { id: 'rr-1', status: 'DENIED' },
      alreadyResolved: false,
    });
    await updateTask.run({
      request: { id: 'rr-1', student: { email: 'ada@school.edu' } },
      data: { status: 'DENIED', grader_comment: 'See the rubric.' },
      resolved_by_id: 'ta-1',
      tool: 'web:api.updateRegradeRequest',
      impersonated_by: 'admin-1',
    });
    expect(mocks.resolveRepo).toHaveBeenCalledWith({
      id: 'rr-1',
      status: 'DENIED',
      graderComment: 'See the rubric.',
      resolvedById: 'ta-1',
      tool: 'web:api.updateRegradeRequest',
      impersonatedBy: 'admin-1',
    });
  });

  it('passes final_grades through to resolveRepo as finalGrades, string entries only', async () => {
    mocks.resolveRepo.mockResolvedValue({
      request: { id: 'rr-1', status: 'APPROVED' },
      alreadyResolved: false,
    });
    await updateTask.run({
      request: { id: 'rr-1', student: { email: 'ada@school.edu' } },
      data: { status: 'APPROVED', final_grades: ['✅', 42, '⭐'] },
      resolved_by_id: 'ta-1',
      tool: 'web:api.updateRegradeRequest',
      impersonated_by: null,
    });
    expect(mocks.resolveRepo).toHaveBeenCalledWith(
      expect.objectContaining({ finalGrades: ['✅', '⭐'] })
    );
  });

  it('omits finalGrades (undefined) when the payload carries none', async () => {
    mocks.resolveRepo.mockResolvedValue({
      request: { id: 'rr-1', status: 'APPROVED' },
      alreadyResolved: false,
    });
    await updateTask.run({
      request: { id: 'rr-1', student: { email: 'ada@school.edu' } },
      data: { status: 'APPROVED' },
    });
    expect(mocks.resolveRepo).toHaveBeenCalledWith(
      expect.objectContaining({ finalGrades: undefined })
    );
  });

  it('still resolves a payload queued without a resolver (null, no name shown)', async () => {
    mocks.resolveRepo.mockResolvedValue({
      request: { id: 'rr-1', status: 'APPROVED' },
      alreadyResolved: false,
    });
    await updateTask.run({
      request: { id: 'rr-1', student: { email: 'ada@school.edu' } },
      data: { status: 'APPROVED' },
    });
    expect(mocks.resolveRepo).toHaveBeenCalledWith({
      id: 'rr-1',
      status: 'APPROVED',
      graderComment: null,
      resolvedById: null,
      tool: null,
      impersonatedBy: null,
    });
  });

  it('refuses a status other than APPROVED or DENIED, writing nothing', async () => {
    await expect(
      updateTask.run({
        request: { id: 'rr-1', student: { email: 'ada@school.edu' } },
        data: { status: 'IN_REVIEW' },
      })
    ).rejects.toThrow(/APPROVED or DENIED/);
    expect(mocks.resolveRepo).not.toHaveBeenCalled();
  });

  it('surfaces resolveRepo refusing a quiz request', async () => {
    mocks.resolveRepo.mockRejectedValue(
      new Error('A quiz regrade request is resolved with resolveQuiz')
    );
    await expect(
      updateTask.run({
        request: { id: 'rr-1', student: { email: 'ada@school.edu' } },
        data: { status: 'APPROVED' },
      })
    ).rejects.toThrow(/resolveQuiz/);
  });

  it('emails a repo resolution even without a submission title', async () => {
    await updateTask.onSuccess({
      payload: { request: { id: 'rr-1', student: { email: 'ada@school.edu' } }, data: {} },
    });
    expect(sent().template.id).toBe('regrade-resolved');
    expect(sent().template.variables.ASSIGNMENT_TITLE).toBe('your assignment');
  });

  it('sends no second email when the request was already resolved', async () => {
    await updateTask.onSuccess({
      payload: { request: { id: 'rr-1', student: { email: 'ada@school.edu' } }, data: {} },
      output: { request: { id: 'rr-1', status: 'APPROVED' }, alreadyResolved: true },
    });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});

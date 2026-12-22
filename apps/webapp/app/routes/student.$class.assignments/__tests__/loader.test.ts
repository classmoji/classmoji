import { describe, it, expect, vi, beforeEach } from 'vitest';

// The student Assignments loader. Its rows come from
// studentCoursework.listForStudent (one per assignment the student can see,
// every type; the row shapes, statuses and REPO fields are pinned in
// packages/services studentCoursework.service.test.ts). What is pinned here is
// what the loader adds: the classroom's quiz answer goes in, a failed read
// degrades to an empty list instead of crashing the deferred render, and the
// progress counts cover every row.
const listForStudentMock = vi.fn();
const listPublishedAssignmentsMock = vi.fn();
const getBalanceMock = vi.fn();
const assertAccessMock = vi.fn();
const loadQuizzesVisibleMock = vi.fn();
const upNextMock = vi.fn();
const isLaunchOnlyMock = vi.fn();

vi.mock('@classmoji/services/launch-only', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => isLaunchOnlyMock(...a),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    studentCoursework: {
      listForStudent: (...a: unknown[]) => listForStudentMock(...a),
      listPublishedAssignments: (...a: unknown[]) => listPublishedAssignmentsMock(...a),
      upNext: (...a: unknown[]) => upNextMock(...a),
    },
    token: { getBalance: (...a: unknown[]) => getBalanceMock(...a) },
  },
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => assertAccessMock(...a),
}));

vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: (...a: unknown[]) => loadQuizzesVisibleMock(...a),
}));

// The loader doesn't use the child components, but importing route.tsx pulls
// them in (and their `~/` UI imports). Stub them so the suite tests the loader
// in isolation.
vi.mock('../ProgressStatsRow', () => ({ default: () => null }));
vi.mock('~/components/features/assignments/AssignmentsTabsCard', () => ({ default: () => null }));

const { loader } = await import('../route.tsx');

const loaderArgs = () =>
  ({
    params: { class: 'test-class' },
    request: new Request('http://localhost/student/test-class/assignments'),
  }) as unknown as Parameters<typeof loader>[0];

const row = (
  assignmentId: string,
  type: string,
  done: boolean,
  status: string | null = 'X',
  tracked = true,
  deadline: string | null = null
) => ({
  assignmentId,
  type,
  title: assignmentId,
  done,
  status,
  tracked,
  deadline,
});

beforeEach(() => {
  listForStudentMock.mockReset();
  listPublishedAssignmentsMock.mockReset();
  listPublishedAssignmentsMock.mockResolvedValue([{ id: 'listed' }]);
  getBalanceMock.mockReset();
  assertAccessMock.mockReset();
  loadQuizzesVisibleMock.mockReset();
  getBalanceMock.mockResolvedValue(50);
  loadQuizzesVisibleMock.mockResolvedValue(true);
  assertAccessMock.mockResolvedValue({
    userId: 'student-1',
    classroom: { id: 'class-1', name: 'Test Class', git_organization: { login: 'test-org' } },
  });
  upNextMock.mockReset().mockReturnValue([]);
  isLaunchOnlyMock.mockReset().mockResolvedValue(false);
});

describe('student assignments loader', () => {
  it("asks for the student's rows with the classroom's quiz answer", async () => {
    loadQuizzesVisibleMock.mockResolvedValue(false);
    listForStudentMock.mockResolvedValue([]);

    await (
      await loader(loaderArgs())
    ).data;

    expect(loadQuizzesVisibleMock).toHaveBeenCalledWith('class-1');
    // The listing is read alongside the quiz answer and handed over.
    expect(listPublishedAssignmentsMock).toHaveBeenCalledWith('class-1');
    expect(listForStudentMock).toHaveBeenCalledWith({
      classroomId: 'class-1',
      classroomSlug: 'test-class',
      userId: 'student-1',
      quizzesVisible: false,
      gitOrgLogin: 'test-org',
      git: expect.objectContaining({ login: 'test-org' }),
      assignments: [{ id: 'listed' }],
      // Scheduled and still-being-set-up work is listed too.
      includeUnopened: true,
    });
  });

  it("sends a quiz row's emoji, never its percentage (E1)", async () => {
    listForStudentMock.mockResolvedValue([
      { ...row('quiz-done', 'QUIZ', true), score: 73.37, scoreEmoji: 'eyes' },
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.rows[0]).toMatchObject({ assignmentId: 'quiz-done', scoreEmoji: 'eyes' });
    expect('score' in data.rows[0]).toBe(false);
    expect(JSON.stringify(data)).not.toContain('73.37');
  });

  it('counts every type in the progress, done rows as completed', async () => {
    listForStudentMock.mockResolvedValue([
      row('repo-open', 'REPO', false),
      row('repo-done', 'REPO', true),
      row('quiz-done', 'QUIZ', true),
      row('quiz-closed', 'QUIZ', true),
      row('form-open', 'FORM', false),
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.rows.map(r => r.assignmentId)).toEqual([
      'repo-open',
      'repo-done',
      'quiz-done',
      'quiz-closed',
      'form-open',
    ]);
    expect(data.counts).toEqual({ completed: 3, current: 2, total: 5, dueThisWeek: 0 });
    // The student's token balance is surfaced for the extend flow.
    expect(data.balance).toBe(50);
  });

  it('leaves public forms, open or closed, out of the progress', async () => {
    listForStudentMock.mockResolvedValue([
      row('quiz-done', 'QUIZ', true, 'SUBMITTED'),
      row('form-open', 'FORM', false, 'NOT_SUBMITTED'),
      row('form-public-open', 'FORM', false, null, false),
      row('form-public-closed', 'FORM', true, 'CLOSED', false),
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.rows).toHaveLength(4);
    expect(data.counts).toEqual({ completed: 1, current: 1, total: 2, dueThisWeek: 0 });
  });

  it('counts only still-owed rows due within the next 7 days as "due this week"', async () => {
    listForStudentMock.mockResolvedValue([
      row(
        'due-soon',
        'REPO',
        false,
        'X',
        true,
        new Date(Date.now() + 3 * 86_400_000).toISOString()
      ),
      row(
        'due-later',
        'REPO',
        false,
        'X',
        true,
        new Date(Date.now() + 10 * 86_400_000).toISOString()
      ),
      row('no-deadline', 'REPO', false, 'X', true, null),
      // Already done: not "owed" any more, even with a deadline this week.
      row(
        'done-soon',
        'REPO',
        true,
        'X',
        true,
        new Date(Date.now() + 1 * 86_400_000).toISOString()
      ),
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.counts.dueThisWeek).toBe(1);
  });

  it('resolves to an empty, non-error state when the read rejects, and logs it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    listForStudentMock.mockRejectedValue(new Error('connection timeout'));

    // The deferred promise must resolve (not reject) so <Await> renders content.
    const data = await (await loader(loaderArgs())).data;

    expect(data.rows).toEqual([]);
    expect(data.counts).toEqual({ completed: 0, current: 0, total: 0, dueThisWeek: 0 });
    expect(logged).toHaveBeenCalledWith(
      '[student assignments] coursework read failed',
      { classroomId: 'class-1', userId: 'student-1' },
      expect.any(Error)
    );
    logged.mockRestore();
  });

  it('shows a zero balance when the balance read fails', async () => {
    listForStudentMock.mockResolvedValue([]);
    getBalanceMock.mockRejectedValue(new Error('down'));

    const data = await (await loader(loaderArgs())).data;

    expect(data.balance).toBe(0);
  });
});

describe('student assignments loader — next due', () => {
  it('asks upNext for the soonest-due row, before a quiz score is stripped', async () => {
    const rows = [row('repo-open', 'REPO', false), row('quiz-done', 'QUIZ', true)];
    listForStudentMock.mockResolvedValue(rows);
    upNextMock.mockReturnValue([]);

    await (
      await loader(loaderArgs())
    ).data;

    expect(upNextMock).toHaveBeenCalledWith(rows, 1);
  });

  it("names upNext's own pick as nextDue, trimmed to what the tile shows", async () => {
    listForStudentMock.mockResolvedValue([row('repo-open', 'REPO', false)]);
    upNextMock.mockReturnValue([
      {
        assignmentId: 'repo-open',
        title: 'Lab 1',
        href: '/student/test-class/assignments/repo-open',
        deadline: '2026-12-10T20:00:00.000Z',
        score: 99,
      },
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.nextDue).toEqual({
      title: 'Lab 1',
      deadline: '2026-12-10T20:00:00.000Z',
    });
  });

  it('is null when nothing is due (all caught up, or nothing tracked)', async () => {
    listForStudentMock.mockResolvedValue([row('form-public-open', 'FORM', false, null, false)]);
    upNextMock.mockReturnValue([]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.nextDue).toBeNull();
  });
});

describe('student assignments loader — a learner with no git account', () => {
  // A REPO row as the service builds it for a student whose repo exists.
  const repoRow = () => ({
    ...row('repo-open', 'REPO', false, 'NOT_SUBMITTED'),
    href: '/student/test-class/assignments/repo-open',
    external: false,
    action: { kind: 'OPEN', href: '/student/test-class/assignments/repo-open' },
    extend: { kind: 'REPO', gitRepoAssignmentId: 'gra-1' },
    teamHref: '/student/test-class/repos/lab/team',
    repo: {
      repoUrl: 'https://github.com/test-org/lab-ada',
      issueUrl: 'https://github.com/test-org/lab-ada/issues/1',
    },
  });
  const quizRow = () => ({
    ...row('quiz-open', 'QUIZ', false, 'NOT_STARTED'),
    href: '/student/test-class/quizzes/q-1',
    external: false,
    action: { kind: 'START_QUIZ', quizId: 'q-1' },
    extend: null,
  });

  it('asks about the gate’s user', async () => {
    listForStudentMock.mockResolvedValue([]);
    await (
      await loader(loaderArgs())
    ).data;
    expect(isLaunchOnlyMock).toHaveBeenCalledWith('student-1');
  });

  it('marks each REPO row and strips its repository, issue, team and extension links', async () => {
    isLaunchOnlyMock.mockResolvedValue(true);
    listForStudentMock.mockResolvedValue([repoRow(), quizRow()]);
    // upNext's own rule: a row with no action is never next.
    upNextMock.mockImplementation((rows: Array<{ done: boolean; action: unknown }>) =>
      rows.filter(r => !r.done && r.action !== null)
    );

    const data = await (await loader(loaderArgs())).data;

    const [repo, quiz] = data.rows;
    // The quiz is the one they can do.
    expect(data.nextDue?.title).toBe('quiz-open');
    expect(repo).toMatchObject({
      assignmentId: 'repo-open',
      needsGitAccount: true,
      href: null,
      action: null,
      extend: null,
      teamHref: null,
    });
    expect(repo.repo).toBeUndefined();
    const sent = JSON.stringify(data);
    expect(sent).not.toContain('github.com');
    expect(sent).not.toContain('/team');
    // A quiz row is the learner's to take as usual.
    expect(quiz).toMatchObject({ href: '/student/test-class/quizzes/q-1' });
    expect(quiz.needsGitAccount).toBeUndefined();
  });

  it('names work still waiting for a git account as next due, saying so', async () => {
    isLaunchOnlyMock.mockResolvedValue(true);
    // As listForStudent builds a released row with no repo yet: no action, so
    // upNext never picks it.
    const waiting = {
      ...row('repo-wait', 'REPO', false, 'PREPARING', true, '2026-12-22T23:59:00.000Z'),
      action: null,
      extend: null,
      teamHref: null,
    };
    listForStudentMock.mockResolvedValue([waiting]);
    const data = await (await loader(loaderArgs())).data;
    expect(data.nextDue).toEqual({
      title: 'repo-wait',
      deadline: '2026-12-22T23:59:00.000Z',
      needsGitAccount: true,
    });
  });

  describe('with work they can do beside work that waits for an account', () => {
    const waiting = (id: string, deadline: string) => ({
      ...row(id, 'REPO', false, 'PREPARING', true, deadline),
      action: null,
      extend: null,
      teamHref: null,
    });
    const nextDue = async (rows: unknown[]) => {
      isLaunchOnlyMock.mockResolvedValue(true);
      upNextMock.mockImplementation((given: Array<{ done: boolean; action: unknown }>) =>
        given.filter(r => !r.done && r.action !== null).slice(0, 1)
      );
      listForStudentMock.mockResolvedValue(rows);
      return (await (await loader(loaderArgs())).data).nextDue;
    };

    it('names the work they can do, whichever is due sooner', async () => {
      const quiz = { ...quizRow(), deadline: '2099-01-10T00:00:00.000Z' };
      for (const deadline of ['2020-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z']) {
        expect(await nextDue([waiting('lab', deadline), quiz])).toEqual({
          title: 'quiz-open',
          deadline: '2099-01-10T00:00:00.000Z',
        });
      }
      // A repository assignment that already has its repo is no exception.
      expect((await nextDue([{ ...repoRow(), deadline: '2020-01-01' }, quiz]))?.title).toBe(
        'quiz-open'
      );
    });

    it('names a waiting one still ahead before one already past', async () => {
      const rows = [
        waiting('old', '2020-01-01T00:00:00.000Z'),
        waiting('later', '2099-02-01T00:00:00.000Z'),
        waiting('soon', '2099-01-01T00:00:00.000Z'),
      ];
      expect(await nextDue(rows)).toMatchObject({ title: 'soon', needsGitAccount: true });
      expect(await nextDue(rows.slice(0, 1))).toMatchObject({ title: 'old' });
    });
  });

  it('names nothing as next due that is scheduled or has no date', async () => {
    isLaunchOnlyMock.mockResolvedValue(true);
    listForStudentMock.mockResolvedValue([
      {
        ...row('later', 'REPO', false, 'SCHEDULED', true, '2026-12-22T23:59:00.000Z'),
        action: null,
      },
      { ...row('undated', 'REPO', false, 'PREPARING'), action: null },
    ]);
    expect((await (await loader(loaderArgs())).data).nextDue).toBeNull();
  });

  it('leaves every row untouched for a learner with a git account', async () => {
    listForStudentMock.mockResolvedValue([repoRow()]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.rows[0]).toMatchObject({
      href: '/student/test-class/assignments/repo-open',
      teamHref: '/student/test-class/repos/lab/team',
      repo: { repoUrl: 'https://github.com/test-org/lab-ada' },
    });
    expect(data.rows[0].needsGitAccount).toBeUndefined();
  });

  it('reads a failed lookup as a learner with a git account', async () => {
    isLaunchOnlyMock.mockRejectedValue(new Error('down'));
    listForStudentMock.mockResolvedValue([repoRow()]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.rows[0].needsGitAccount).toBeUndefined();
  });
});

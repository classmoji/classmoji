import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const selfFormedMock = vi.fn();
const findForStudentMock = vi.fn();
const calendarMock = vi.fn();
const findAllAssignmentsMock = vi.fn();
const regradeRequestsMock = vi.fn();
const assertAccessMock = vi.fn();
const loadQuizzesVisibleMock = vi.fn();
const listForStudentMock = vi.fn();
const listPublishedAssignmentsMock = vi.fn();
const recentlyViewedMock = vi.fn().mockResolvedValue([]);
const recordViewMock = vi.fn();
const isLaunchOnlyMock = vi.fn();

vi.mock('@classmoji/services/launch-only', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => isLaunchOnlyMock(...a),
}));

vi.mock('~/utils/viewAudit.server', () => ({
  recordView: (...a: unknown[]) => recordViewMock(...a),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    resourceView: {
      getRecentlyViewedByUser: (...a: unknown[]) => recentlyViewedMock(...a),
      resourceViewFlags: (
        settings:
          | { recent_viewers_enabled?: boolean | null; recently_viewed_enabled?: boolean | null }
          | null
          | undefined
      ) => ({
        recentViewers: settings?.recent_viewers_enabled ?? true,
        recentlyViewed: settings?.recently_viewed_enabled ?? true,
      }),
    },
    calendar: {
      getClassroomCalendar: (...a: unknown[]) => calendarMock(...a),
    },
    helper: {
      findAllAssignmentsForStudent: (...a: unknown[]) => findAllAssignmentsMock(...a),
    },
    regradeRequest: {
      findMany: (...a: unknown[]) => regradeRequestsMock(...a),
    },
    organizationTag: {
      findByClassroomIdAndName: vi.fn(),
    },
    team: {
      findSelfFormedForStudent: (...a: unknown[]) => selfFormedMock(...a),
    },
    gitRepo: {
      findForStudent: (...a: unknown[]) => findForStudentMock(...a),
    },
    token: {
      updateExtension: vi.fn(),
    },
    studentCoursework: {
      listForStudent: (...a: unknown[]) => listForStudentMock(...a),
      listPublishedAssignments: (...a: unknown[]) => listPublishedAssignmentsMock(...a),
    },
  },
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => assertAccessMock(...a),
  assertClassroomMutationAllowed: vi.fn(),
}));

vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: (...a: unknown[]) => loadQuizzesVisibleMock(...a),
}));

vi.mock('../WeeklyCalendarCard', () => ({ default: () => null }));
vi.mock('../WeekSummaryCard', () => ({ default: () => null }));
vi.mock('../DaybookSpine', () => ({ default: () => null }));
vi.mock('../FeedbackResubmitCard', () => ({ default: () => null }));
vi.mock('../ReposTeamCard', () => ({
  default: () => null,
  teamHref: (classSlug: string, moduleSlug: string | null) =>
    moduleSlug ? `/student/${classSlug}/repos/${moduleSlug}/team` : `/student/${classSlug}/modules`,
}));

const { loader } = await import('../route.tsx');

const loaderArgs = () =>
  ({
    params: { class: 'test-class' },
    request: new Request('http://localhost/student/test-class/dashboard'),
  }) as unknown as Parameters<typeof loader>[0];

/** A coursework row as studentCoursework.listForStudent returns it (fields the loader reads). */
const courseworkRow = (over: Record<string, unknown>) => ({
  assignmentId: 'a-1',
  type: 'REPO',
  title: 'Row',
  done: false,
  status: null,
  score: null,
  scoredAt: null,
  href: null,
  extensionHours: 0,
  ...over,
});

const grant = (role = 'STUDENT') =>
  assertAccessMock.mockResolvedValue({
    userId: 'student-1',
    classroom: {
      id: 'class-1',
      name: 'Test Class',
      git_organization: { login: 'test-org' },
      settings: null,
    },
    membership: { role, letter_grade: null },
  });

beforeEach(() => {
  vi.clearAllMocks();
  grant();
  calendarMock.mockResolvedValue([]);
  selfFormedMock.mockResolvedValue([]);
  findForStudentMock.mockResolvedValue([]);
  regradeRequestsMock.mockResolvedValue([]);
  findAllAssignmentsMock.mockResolvedValue([]);
  loadQuizzesVisibleMock.mockResolvedValue(true);
  listForStudentMock.mockResolvedValue([]);
  listPublishedAssignmentsMock.mockResolvedValue([{ id: 'listed' }]);
  isLaunchOnlyMock.mockReset().mockResolvedValue(false);
  // The pages and slides apps' addresses, pinned: the test script loads .env.
  vi.stubEnv('PAGES_URL', 'https://pages.test');
  vi.stubEnv('SLIDES_URL', 'https://slides.test');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('student dashboard loader — assignment lookup guard', () => {
  it('resolves dashboard data when the student assignment lookup rejects', async () => {
    findAllAssignmentsMock.mockRejectedValue(new Error('git_repo relation missing'));

    const result = await loader(loaderArgs());
    const data = await result.data;

    expect(data.feedback).toEqual([]);
    expect(data.needsTeamRows).toEqual([]);
    expect(data.resubmits).toEqual([]);
    expect(data.coursework).toEqual([]);
  });

  it('still resolves when the coursework read rejects, and logs it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    listForStudentMock.mockRejectedValue(new Error('connection timeout'));

    const data = await (await loader(loaderArgs())).data;

    expect(data.coursework).toEqual([]);
    expect(data.feedback).toEqual([]);
    expect(logged).toHaveBeenCalledWith(
      '[student dashboard] coursework read failed',
      { classroomId: 'class-1', userId: 'student-1' },
      expect.any(Error)
    );
    logged.mockRestore();
  });

  it('still resolves when the assignment listing rejects, and logs it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    listPublishedAssignmentsMock.mockRejectedValue(new Error('connection timeout'));

    const data = await (await loader(loaderArgs())).data;

    expect(data.coursework).toEqual([]);
    expect(listForStudentMock).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(
      '[student dashboard] assignment listing failed',
      { classroomId: 'class-1', userId: 'student-1' },
      expect.any(Error)
    );
    logged.mockRestore();
  });

  it('sends the server today as a plain date and fetches events beyond the current week on both sides', async () => {
    const data = await (await loader(loaderArgs())).data;

    expect(data.serverToday).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const [, from, to] = calendarMock.mock.calls[0] as [string, Date, Date];
    const today = new Date(`${data.serverToday}T00:00:00`).getTime();
    expect(from.getTime()).toBeLessThan(today);
    expect(to.getTime()).toBeGreaterThan(today + 7 * 86_400_000);
  });

  it('reads the calendar once when no coursework date lies past the first window', async () => {
    await (
      await loader(loaderArgs())
    ).data;

    expect(calendarMock).toHaveBeenCalledTimes(1);
  });

  it("reads the calendar a second time, past the first window, for a far deadline's daybook row", async () => {
    const farDeadline = new Date(Date.now() + 60 * 86_400_000);
    listForStudentMock.mockResolvedValue([
      { assignmentId: 'far', title: 'Final', deadline: farDeadline },
    ]);
    const lecture = {
      id: 'lec-far',
      title: 'Review session',
      start_time: farDeadline,
      end_time: null,
      event_type: 'LECTURE',
    };
    calendarMock.mockResolvedValueOnce([]).mockResolvedValueOnce([lecture]);

    const data = await (await loader(loaderArgs())).data;

    expect(calendarMock).toHaveBeenCalledTimes(2);
    const [, , firstTo] = calendarMock.mock.calls[0] as [string, Date, Date];
    const [, laterFrom, laterTo, laterUser] = calendarMock.mock.calls[1] as [
      string,
      Date,
      Date,
      string,
    ];
    expect(laterFrom.getTime()).toBe(firstTo.getTime() + 1);
    expect(laterTo.getTime()).toBeGreaterThan(farDeadline.getTime());
    expect(laterUser).toBe('student-1');
    // The daybook gets it; the week strip and summary keep this week's read.
    expect(data.daybookEvents.map(e => e.id)).toEqual(['lec-far']);
    expect(data.weekEvents).toEqual([]);
  });

  it('sends a Sunday-start weekStart for the week strip folded into the summary panel', async () => {
    const data = await (await loader(loaderArgs())).data;

    expect(data.weekStart).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(`${data.weekStart}T00:00:00`).getDay()).toBe(0);
  });
});

describe('student dashboard loader — regrade/resubmit requests', () => {
  const requests = [
    {
      id: 'rr-quiz',
      status: 'IN_REVIEW',
      created_at: '2026-09-20T12:00:00.000Z',
      quiz_attempt_id: 'att-1',
      quiz_attempt: { attempt_number: 2, quiz: { name: 'Recursion check-in' } },
      git_repo_assignment: null,
    },
    {
      id: 'rr-repo',
      status: 'IN_REVIEW',
      created_at: '2026-09-19T12:00:00.000Z',
      quiz_attempt_id: null,
      quiz_attempt: null,
      git_repo_assignment: { assignment: { title: 'Lab 1' } },
    },
  ];

  it('lists quiz requests where the classroom shows quizzes', async () => {
    regradeRequestsMock.mockResolvedValue(requests);
    const data = await (await loader(loaderArgs())).data;
    expect(data.resubmits.map((r: { id: string }) => r.id)).toEqual(['rr-quiz', 'rr-repo']);
  });

  it('leaves quiz requests out where it does not', async () => {
    regradeRequestsMock.mockResolvedValue(requests);
    loadQuizzesVisibleMock.mockResolvedValue(false);
    const data = await (await loader(loaderArgs())).data;
    expect(data.resubmits.map((r: { id: string }) => r.id)).toEqual(['rr-repo']);
  });
});

describe('student dashboard loader — coursework', () => {
  it("reads the student's coursework with the quiz answer and the submissions already read", async () => {
    const submissions = [{ id: 'ra-1', assignment_id: 'a-1' }];
    findAllAssignmentsMock.mockResolvedValue(submissions);
    loadQuizzesVisibleMock.mockResolvedValue(false);

    await (
      await loader(loaderArgs())
    ).data;

    expect(listPublishedAssignmentsMock).toHaveBeenCalledWith('class-1');
    expect(listForStudentMock).toHaveBeenCalledWith({
      classroomId: 'class-1',
      classroomSlug: 'test-class',
      userId: 'student-1',
      quizzesVisible: false,
      gitOrgLogin: 'test-org',
      git: expect.objectContaining({ login: 'test-org' }),
      repoSubmissions: submissions,
      assignments: [{ id: 'listed' }],
      // Also what opens later and what is still being set up, for the
      // daybook's "out" cards and the weekly summary's "opens" clause.
      includeUnopened: true,
    });
    // One read of the submissions, shared with the coursework rows.
    expect(findAllAssignmentsMock).toHaveBeenCalledTimes(1);
  });

  it('sends every row, retagged for the dashboard, not just what is left to do', async () => {
    const open = courseworkRow({ assignmentId: 'open', type: 'QUIZ' });
    const done = courseworkRow({ assignmentId: 'done', done: true });
    listForStudentMock.mockResolvedValue([open, done]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.coursework.map(r => r.assignmentId)).toEqual(['open', 'done']);
  });

  it('retags a row’s href back to the dashboard instead of the Assignments tab', async () => {
    listForStudentMock.mockResolvedValue([
      courseworkRow({
        assignmentId: 'q-1',
        type: 'QUIZ',
        href: '/student/test-class/quizzes/q-1?from=assignments',
      }),
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.coursework[0].href).toBe('/student/test-class/quizzes/q-1?from=dashboard');
  });
});

describe('student dashboard loader — recent grades', () => {
  /** A REPO coursework row with a released grade. */
  const gradedRepo = (over: Record<string, unknown> = {}) =>
    courseworkRow({
      assignmentId: 'a-lab',
      title: 'Lab 1',
      done: true,
      href: '/student/test-class/assignments?assignment=a-lab&from=assignments',
      repo: {
        gitRepoAssignmentId: 'ra-old',
        closedAt: '2026-09-01T12:00:00.000Z',
        graders: [{ id: 'g-1', name: 'Grace' }],
        grades: [{ id: 'grade-1', emoji: 'heart' }],
        gradesReleased: true,
        issueUrl: null,
        repoUrl: 'https://github.com/test-org/lab-1-ada',
      },
      ...over,
    });

  it('sends no quiz percentage anywhere (E1)', async () => {
    const open = courseworkRow({ assignmentId: 'open', type: 'QUIZ', score: 73.37 });
    const done = courseworkRow({
      assignmentId: 'done',
      type: 'QUIZ',
      done: true,
      score: 41.5,
      scoreEmoji: 'eyes',
      scoredAt: '2026-09-20T12:00:00.000Z',
    });
    listForStudentMock.mockResolvedValue([open, done]);

    const data = await (await loader(loaderArgs())).data;

    const text = JSON.stringify(data);
    expect(text).not.toContain('73.37');
    expect(text).not.toContain('41.5');
  });

  it('adds quiz grades (emoji, never the number) beside released repo grades, newest first', async () => {
    listForStudentMock.mockResolvedValue([
      gradedRepo(),
      courseworkRow({
        assignmentId: 'a-quiz',
        type: 'QUIZ',
        title: 'Recursion',
        done: true,
        score: 0,
        scoreEmoji: 'score-0',
        originalScoreEmoji: 'score-0',
        adjusted: false,
        numLateHours: 0,
        scoredAt: '2026-09-20T12:00:00.000Z',
        href: '/student/test-class/quizzes/q-1?from=assignments',
      }),
      // A quiz with no counting score yet is no grade.
      courseworkRow({ assignmentId: 'a-unscored', type: 'QUIZ', score: null }),
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.feedback).toEqual([
      {
        id: 'quiz-a-quiz',
        kind: 'QUIZ',
        assignmentTitle: 'Recursion',
        closedAt: '2026-09-20T12:00:00.000Z',
        graders: [],
        grades: [],
        issueUrl: null,
        scoreEmoji: 'score-0',
        originalScoreEmoji: 'score-0',
        adjusted: false,
        countedScoreEmoji: null,
        lateHours: 0,
        // Retagged for the dashboard: the service built this row's href for
        // the Assignments tab (`from=assignments`), reused here.
        href: '/student/test-class/quizzes/q-1?from=dashboard',
      },
      {
        id: 'ra-old',
        assignmentTitle: 'Lab 1',
        closedAt: '2026-09-01T12:00:00.000Z',
        graders: [{ id: 'g-1', name: 'Grace' }],
        grades: [{ id: 'grade-1', emoji: 'heart' }],
        // The in-app instructions screen, retagged for the dashboard —
        // preferred over the git host for "View" (shows the grade itself).
        href: '/student/test-class/assignments?assignment=a-lab&from=dashboard',
        issueUrl: 'https://github.com/test-org/lab-1-ada',
      },
    ]);
    expect(data.recentlyGraded.map(g => g.assignmentId)).toEqual(['a-quiz', 'a-lab']);
  });

  it('shows a repo grade only for an assignment the Assignments page shows', async () => {
    // A released grade on a submission whose assignment the student cannot
    // see (its repository unpublished, say): listForStudent gives it no row.
    findAllAssignmentsMock.mockResolvedValue([
      {
        id: 'ra-hidden',
        assignment_id: 'a-hidden',
        closed_at: new Date('2026-09-10T12:00:00Z'),
        provider_issue_number: 3,
        assignment: { title: 'Hidden lab', grades_released: true },
        git_repo: { name: 'hidden-lab-ada' },
        graders: [],
        grades: [{ id: 'g-9', emoji: 'tada' }],
      },
    ]);
    listForStudentMock.mockResolvedValue([gradedRepo()]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.feedback.map(f => f.id)).toEqual(['ra-old']);
    expect(JSON.stringify(data.feedback)).not.toContain('Hidden lab');
  });

  it('adds a released file upload grade by when it was graded, and none before release', async () => {
    listForStudentMock.mockResolvedValue([
      gradedRepo(),
      courseworkRow({
        assignmentId: 'a-essay',
        type: 'SUBMISSION',
        title: 'Essay',
        done: true,
        scoreEmoji: 'star',
        scoredAt: '2026-09-21T12:00:00.000Z',
        href: '/student/test-class/handins/a-essay?from=assignments',
      }),
      // Submitted, its grade not released: the row carries none.
      courseworkRow({ assignmentId: 'a-held', type: 'SUBMISSION', done: true, scoreEmoji: null }),
    ]);

    const data = await (await loader(loaderArgs())).data;

    const href = '/student/test-class/handins/a-essay?from=dashboard';
    expect(data.feedback.map(f => f.id)).toEqual(['handin-a-essay', 'ra-old']);
    expect(data.feedback[0]).toMatchObject({
      kind: 'SUBMISSION',
      assignmentTitle: 'Essay',
      closedAt: '2026-09-21T12:00:00.000Z',
      scoreEmoji: 'star',
      href,
    });
    // The weekly summary's "Grades for … were just released".
    expect(data.recentlyGraded[0]).toEqual({
      assignmentId: 'a-essay',
      title: 'Essay',
      gradedAt: '2026-09-21T12:00:00.000Z',
      href,
    });
    expect(data.recentlyGraded).toHaveLength(2);
  });

  it('shows no repo grade before it is released', async () => {
    listForStudentMock.mockResolvedValue([
      gradedRepo({
        repo: {
          gitRepoAssignmentId: 'ra-old',
          closedAt: null,
          graders: [],
          grades: [],
          gradesReleased: false,
          issueUrl: null,
          repoUrl: null,
        },
      }),
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.feedback).toEqual([]);
    expect(data.recentlyGraded).toEqual([]);
  });
});

describe('student dashboard loader — team card', () => {
  /** A row as team.findSelfFormedForStudent returns it. */
  const selfFormed = (slug: string, team: string | null, over: Record<string, unknown> = {}) => ({
    repository: {
      id: `r-${slug}`,
      slug,
      title: slug,
      team_formation_deadline: null,
      created_at: new Date('2026-09-01'),
    },
    team: team
      ? {
          name: team,
          memberships: [{ user: { id: 'student-1', name: 'Ada', login: 'ada', image: null } }],
        }
      : null,
    gitRepoName: team ? `${slug}-${team}` : null,
    formationOpen: true,
    ...over,
  });

  it('reads the self-formed repositories for this student and classroom', async () => {
    await (
      await loader(loaderArgs())
    ).data;

    expect(selfFormedMock).toHaveBeenCalledWith('class-1', 'student-1');
  });

  it('lists a team for an earlier repository alongside a prompt for a later one — neither is dropped', async () => {
    selfFormedMock.mockResolvedValue([selfFormed('hw1', 'pair'), selfFormed('hw3', null)]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.needsTeamRows).toEqual([{ moduleTitle: 'hw3', moduleSlug: 'hw3' }]);
  });

  it('does not prompt for a repository that already has a team', async () => {
    selfFormedMock.mockResolvedValue([selfFormed('hw1', 'solo'), selfFormed('hw3', 'pair')]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.needsTeamRows).toEqual([]);
  });

  it('does not prompt once team formation has closed', async () => {
    selfFormedMock.mockResolvedValue([selfFormed('hw3', null, { formationOpen: false })]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.needsTeamRows).toEqual([]);
  });
});

describe('student dashboard loader — repositories (Repos tab + repo-only daybook row)', () => {
  const owned = (title: string, name: string, created: string) => ({
    id: `g-${name}`,
    name,
    last_push_at: null,
    repository: { id: `r-${title}`, title, type: 'INDIVIDUAL', created_at: new Date(created) },
  });

  it('lists the student’s repositories and teams to join, newest repository first', async () => {
    findForStudentMock.mockResolvedValue([
      owned('hw0', 'hw0-ada', '2026-08-24'),
      owned('hw2', 'hw2-pair', '2026-09-23'),
    ]);
    selfFormedMock.mockResolvedValue([
      {
        repository: { id: 'r-hw3', slug: 'hw3', title: 'hw3', created_at: new Date('2026-10-07') },
        team: null,
        gitRepoName: null,
        formationOpen: true,
      },
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.repositories.map(r => r.title)).toEqual(['hw3', 'hw2', 'hw0']);
    expect(data.repositories[0].joinHref).toBe('/student/test-class/repos/hw3/team');
    expect(data.repositories[1].url).toContain('hw2-pair');
    expect(findForStudentMock).toHaveBeenCalledWith('class-1', 'student-1');
  });

  it('reads repositories even when the class has published assignments, for the general Repos tab', async () => {
    findForStudentMock.mockResolvedValue([owned('hw0', 'hw0-ada', '2026-08-24')]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.repositories).toHaveLength(1);
    expect(data.isRepoOnly).toBe(false);
  });

  it('flags a class with no published assignment as repo-only, for the daybook', async () => {
    listPublishedAssignmentsMock.mockResolvedValue([]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.isRepoOnly).toBe(true);
  });

  it('does not flag repo-only when the assignment listing failed (fails open)', async () => {
    listPublishedAssignmentsMock.mockRejectedValue(new Error('down'));

    const data = await (await loader(loaderArgs())).data;

    expect(data.isRepoOnly).toBe(false);
  });
});

describe('student dashboard loader — View as audit for Recently Viewed', () => {
  it('writes no VIEW row for the signed-in student’s own history', async () => {
    recentlyViewedMock.mockResolvedValue([{ kind: 'page', id: 'p1', title: 'Intro' }]);

    await (
      await loader(loaderArgs())
    ).data;

    expect(recordViewMock).not.toHaveBeenCalled();
  });

  it('under View as, records a DASHBOARD VIEW row naming the viewed-as count', async () => {
    const { rememberSessionImpersonator } = await import('@classmoji/auth/request-impersonator');
    recentlyViewedMock.mockResolvedValue([
      { kind: 'page', id: 'p1', title: 'Intro' },
      { kind: 'assignment', id: 'a1', title: 'PS1' },
    ]);
    const request = new Request('http://localhost/student/test-class/dashboard');
    rememberSessionImpersonator(request, {
      userId: 'student-1',
      session: { session: { impersonatedBy: 'admin-1' } },
    });

    await (
      await loader({ params: { class: 'test-class' }, request } as unknown as Parameters<
        typeof loader
      >[0])
    ).data;

    expect(recordViewMock).toHaveBeenCalledWith(
      request,
      {
        userId: 'student-1',
        classroom: expect.objectContaining({ id: 'class-1' }),
        membership: { role: 'STUDENT', letter_grade: null },
      },
      { resourceType: 'DASHBOARD', tool: 'web:dashboard.recently_viewed', data: { count: 2 } }
    );
  });
});

describe('student dashboard loader — a learner with no git account', () => {
  const repoRow = (over: Record<string, unknown> = {}) =>
    courseworkRow({
      assignmentId: 'repo-open',
      status: 'NOT_SUBMITTED',
      tracked: true,
      href: '/student/test-class/assignments/repo-open',
      external: false,
      action: { kind: 'OPEN', href: '/student/test-class/assignments/repo-open' },
      extend: { kind: 'REPO', gitRepoAssignmentId: 'gra-1' },
      module: { id: 'm-1', title: 'Week 1' },
      repo: {
        gitRepoAssignmentId: 'gra-1',
        repoUrl: 'https://github.com/test-org/lab-ada',
        issueUrl: 'https://github.com/test-org/lab-ada/issues/1',
        gradesReleased: true,
        grades: [{ id: 'g-1', emoji: 'tada' }],
        graders: [],
        closedAt: null,
      },
      ...over,
    });
  const selfFormedOpen = {
    repository: { id: 'r-hw3', slug: 'hw3', title: 'hw3', created_at: new Date('2026-10-07') },
    team: null,
    gitRepoName: null,
    formationOpen: true,
  };

  it('asks about the gate’s user', async () => {
    await (
      await loader(loaderArgs())
    ).data;
    expect(isLaunchOnlyMock).toHaveBeenCalledWith('student-1');
  });

  it('marks REPO rows as needing a git account, with no link or team step', async () => {
    isLaunchOnlyMock.mockResolvedValue(true);
    findAllAssignmentsMock.mockResolvedValue([
      {
        assignment_id: 'repo-open',
        provider_issue_number: 1,
        git_repo: { name: 'lab-ada' },
      },
    ]);
    listForStudentMock.mockResolvedValue([
      repoRow(),
      repoRow({
        assignmentId: 'repo-prep',
        status: 'PREPARING',
        // As listForStudent builds a PREPARING row: no action, no extension.
        action: null,
        extend: null,
        repo: undefined,
        teamHref: '/student/test-class/repos/hw3/team',
      }),
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.coursework.map(r => r.assignmentId)).toEqual(['repo-open', 'repo-prep']);
    for (const row of data.coursework) {
      expect(row).toMatchObject({
        needsGitAccount: true,
        href: null,
        action: null,
        extend: null,
        teamHref: null,
      });
    }
    // No repository grade or link reaches Recent grades, the weekly summary
    // or a calendar event's linked assignment either.
    expect(data.feedback).toEqual([]);
    expect(data.recentlyGraded).toEqual([]);
    expect(data.resourceContext.repoAssignmentsByAssignmentId).toEqual({});
    const sent = JSON.stringify(data);
    expect(sent).not.toContain('github.com');
    expect(sent).not.toContain('lab-ada');
    expect(sent).not.toContain('/team');
  });

  it('offers no team to join, and no link to a repository it is listed on', async () => {
    isLaunchOnlyMock.mockResolvedValue(true);
    listPublishedAssignmentsMock.mockResolvedValue([]);
    selfFormedMock.mockResolvedValue([selfFormedOpen]);
    findForStudentMock.mockResolvedValue([
      {
        id: 'g-1',
        name: 'hw1-pair',
        last_push_at: null,
        repository: { id: 'r-hw1', title: 'hw1', created_at: new Date('2026-08-24') },
      },
    ]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.needsTeam).toEqual([]);
    expect(data.needsTeamRows).toEqual([]);
    expect(data.repositories).toEqual([
      { id: 'g-1', title: 'hw1', url: null, lastPushAt: null, joinHref: null },
    ]);
  });

  it('leaves a learner with a git account their links', async () => {
    listForStudentMock.mockResolvedValue([repoRow()]);
    selfFormedMock.mockResolvedValue([selfFormedOpen]);

    const data = await (await loader(loaderArgs())).data;

    expect(data.coursework[0]).toMatchObject({
      href: '/student/test-class/assignments/repo-open?from=dashboard',
    });
    expect(data.coursework[0].needsGitAccount).toBeUndefined();
    expect(data.needsTeamRows).toEqual([{ moduleTitle: 'hw3', moduleSlug: 'hw3' }]);
  });
});

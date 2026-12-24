/**
 * The one-student report lists every published assignment with its state.
 * Where quizzes are hidden (not Pro, or switched off) quiz assignments are no
 * row at all and the student's quiz attempts are never looked up, so no quiz
 * pill or quiz link can render. Served under /admin and /teacher.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomStaff: vi.fn(),
  findStudentByLoginInClassroom: vi.fn(),
  listForClassroom: vi.fn(),
  findAllAssignmentsForStudent: vi.fn(),
  findForUserByQuizIds: vi.fn(),
  findGradingStrategies: vi.fn(),
  responseStatusForUserByFormIds: vi.fn(),
  quizzesVisibleOrThrow: vi.fn(),
  loadQuizGradeItems: vi.fn(),
  waivedAssignmentIdsForStudent: vi.fn(),
  // No settings row unless a test sets one.
  getClassroomSettingsForServer: vi.fn(),
  findTeamsForStudentInClassroom: vi.fn(),
  addAuditLog: vi.fn(),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomStaff: (...a: unknown[]) => mocks.requireClassroomStaff(...a),
  assertClassroomMutationAllowed: vi.fn(),
}));
vi.mock('~/utils/helpers', () => ({
  addAuditLog: (...a: unknown[]) => mocks.addAuditLog(...a),
  addClassroomAuditLog: vi.fn(),
}));
vi.mock('~/components', () => ({
  LateOverrideButton: () => null,
  QuizLateWaiverButton: () => null,
}));
vi.mock('~/components/features/grading/GradeBadges', () => ({ default: () => null }));
vi.mock('~/components/features/assignments/AssignmentsTable', () => ({
  ASSIGNMENT_TYPE_META: {},
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomMembership: {
      findStudentByLoginInClassroom: (...a: unknown[]) => mocks.findStudentByLoginInClassroom(...a),
    },
    assignment: { listForClassroom: (...a: unknown[]) => mocks.listForClassroom(...a) },
    helper: {
      findAllAssignmentsForStudent: (...a: unknown[]) => mocks.findAllAssignmentsForStudent(...a),
    },
    // The numeric scale: a grade reads as its score-N badge.
    emojiMapping: {
      findScaleByClassroomId: vi
        .fn()
        .mockResolvedValue(
          Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`score-${i * 10}`, i * 10]))
        ),
    },
    classroom: {
      getClassroomSettingsForServer: (...a: unknown[]) => mocks.getClassroomSettingsForServer(...a),
    },
    letterGradeMapping: { findByClassroomId: vi.fn().mockResolvedValue([]) },
    token: { getBalance: vi.fn().mockResolvedValue(0) },
    quizAttempt: {
      findForUserByQuizIds: (...a: unknown[]) => mocks.findForUserByQuizIds(...a),
    },
    quiz: {
      findGradingStrategies: (...a: unknown[]) => mocks.findGradingStrategies(...a),
    },
    formResponse: {
      responseStatusForUserByFormIds: (...a: unknown[]) =>
        mocks.responseStatusForUserByFormIds(...a),
    },
    entitlement: {
      quizzesVisibleOrThrow: (...a: unknown[]) => mocks.quizzesVisibleOrThrow(...a),
    },
    // Quiz and hand-in items load together (`loadGradeItems`); the mock stands for both.
    assignmentSubmission: {
      loadGradeItems: (...a: unknown[]) => mocks.loadQuizGradeItems(...a),
      submittedForGradebook: async () => ({}),
      ownStatesForStudent: async () => new Map(),
    },
    quizGradeItems: {
      loadQuizGradeItems: (...a: unknown[]) => mocks.loadQuizGradeItems(...a),
    },
    quizLateWaiver: {
      waivedAssignmentIdsForStudent: (...a: unknown[]) => mocks.waivedAssignmentIdsForStudent(...a),
    },
    team: {
      findTeamsForStudentInClassroom: (...a: unknown[]) =>
        mocks.findTeamsForStudentInClassroom(...a),
    },
  },
}));

const { loader } = await import('../route');
const { expectAwaitsWrite } = await import('../../../__tests__/support/awaitedWrite.ts');

const load = () =>
  loader({
    request: new Request('http://x/admin/cs101/students/alice'),
    params: { class: 'cs101', login: 'alice' },
    context: {},
  } as never);

const ASSIGNMENTS = [
  { id: 'a-repo', title: 'Lab 1', type: 'REPO', repository: { id: 'r-1' } },
  { id: 'a-quiz', title: 'Recursion', type: 'QUIZ', quiz: { id: 'quiz-1' } },
  { id: 'a-form', title: 'Survey', type: 'FORM', form: { id: 'form-1' } },
];

describe('student report loader — quiz visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'staff-1',
      classroom: { id: 'c-1', slug: 'cs101', status: 'ACTIVE', git_organization: null },
      membership: { role: 'TEACHER' },
    });
    mocks.findStudentByLoginInClassroom.mockResolvedValue({
      id: 'm-1',
      comment: null,
      letter_grade: null,
      user: { id: 'u-1', name: 'Alice', login: 'alice', school_id: null, image: null },
    });
    mocks.listForClassroom.mockResolvedValue(ASSIGNMENTS);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([]);
    mocks.findGradingStrategies.mockResolvedValue({ 'quiz-1': 'HIGHEST' });
    // Newest first, as the service orders them; `score` is never written.
    mocks.findForUserByQuizIds.mockResolvedValue([
      {
        id: 'retake',
        quiz_id: 'quiz-1',
        started_at: new Date('2026-09-03T10:00:00Z'),
        completed_at: null,
        agent_runtime: 'trigger_chat',
        partial_credit_percentage: null,
      },
      {
        id: 'first',
        quiz_id: 'quiz-1',
        started_at: new Date('2026-09-01T10:00:00Z'),
        completed_at: new Date('2026-09-01T10:30:00Z'),
        agent_runtime: 'trigger_chat',
        partial_credit_percentage: 80,
      },
    ]);
    mocks.responseStatusForUserByFormIds.mockResolvedValue(new Map());
    mocks.quizzesVisibleOrThrow.mockResolvedValue(true);
    mocks.loadQuizGradeItems.mockResolvedValue(new Map());
    mocks.waivedAssignmentIdsForStudent.mockResolvedValue(new Set());
    mocks.findTeamsForStudentInClassroom.mockResolvedValue([]);
  });

  it('sends the note and override, except on the viewer’s own report', async () => {
    mocks.findStudentByLoginInClassroom.mockResolvedValue({
      id: 'm-1',
      comment: 'about them',
      letter_grade: 'B',
      user: { id: 'u-1', name: 'Alice', login: 'alice', school_id: null, image: null },
    });
    const other = (await load()) as unknown as { membership: Record<string, unknown> };
    expect(other.membership).toMatchObject({
      comment: 'about them',
      letter_grade: 'B',
      isViewer: false,
    });

    // A teacher who is also enrolled, opening their own report.
    mocks.findStudentByLoginInClassroom.mockResolvedValue({
      id: 'm-1',
      comment: 'about them',
      letter_grade: 'B',
      user: { id: 'staff-1', name: 'Sam', login: 'alice', school_id: null, image: null },
    });
    const own = (await load()) as unknown as { membership: Record<string, unknown> };
    expect(own.membership).toEqual({
      id: 'm-1',
      comment: null,
      letter_grade: null,
      isViewer: true,
    });
    expect(JSON.stringify(own)).not.toContain('about them');
  });

  it('says a student has no git account only where the class needs one', async () => {
    const missing = async () =>
      ((await load()) as unknown as { student: { missingGitAccount: boolean } }).student
        .missingGitAccount;
    expect(await missing()).toBe(false);
    mocks.findStudentByLoginInClassroom.mockResolvedValue({
      id: 'm-1',
      comment: null,
      letter_grade: null,
      user: { id: 'u-1', name: 'Alice', login: null, school_id: null, image: null },
    });
    expect(await missing()).toBe(true);
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'staff-1',
      classroom: {
        id: 'c-1',
        slug: 'cs101',
        status: 'ACTIVE',
        git_organization: null,
        students_use_git: false,
      },
      membership: { role: 'TEACHER' },
    });
    expect(await missing()).toBe(false);
  });

  it('waits for its VIEW row before answering', async () => {
    await expectAwaitsWrite(mocks.addAuditLog, load);
    expect(mocks.addAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'VIEW', resourceType: 'STUDENT_GRADES_SCREEN' })
    );
  });

  describe('by user id (a learner an LMS launch enrolled has no login)', () => {
    const loadById = async (routeModule: string, userId: string) => {
      const { loader: idLoader } = (await import(routeModule)) as typeof import('../route');
      return idLoader({
        request: new Request(`http://x/admin/cs101/students/${userId}`),
        params: { class: 'cs101', login: userId },
        context: {},
      } as never);
    };
    const learner = {
      id: 'm-2',
      comment: null,
      letter_grade: null,
      user: {
        id: 'u-2',
        name: 'Lee',
        login: null,
        school_id: null,
        image: null,
        launch_only: true,
      },
    };

    it.each([
      ['../../admin.$class.students_.$login/route'],
      ['../../teacher.$class_.students_.$login/route'],
    ])('%s loads the student of the gated classroom, with its VIEW row', async routeModule => {
      mocks.findStudentByLoginInClassroom.mockResolvedValue(learner);
      const data = (await loadById(routeModule, 'u-2')) as unknown as {
        student: Record<string, unknown>;
      };
      expect(mocks.findStudentByLoginInClassroom).toHaveBeenCalledWith('c-1', 'u-2');
      expect(data.student).toMatchObject({ id: 'u-2', login: null, launchOnly: true });
      expect(mocks.addAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'VIEW',
          resourceType: 'STUDENT_GRADES_SCREEN',
          resourceId: 'u-2',
        })
      );
    });

    it('404s for an id that is not a student of this classroom, and records no view', async () => {
      mocks.findStudentByLoginInClassroom.mockResolvedValue(null);
      await expect(
        loadById('../../admin.$class.students_.$login/route', 'u-elsewhere')
      ).rejects.toMatchObject({ status: 404 });
      expect(mocks.addAuditLog).not.toHaveBeenCalled();
      expect(mocks.findAllAssignmentsForStudent).not.toHaveBeenCalled();
    });
  });

  it('lists the quiz assignment with its attempt when quizzes are visible', async () => {
    const data = await load();

    expect(data.assignments.map(a => a.id)).toEqual(['a-repo', 'a-quiz', 'a-form']);
    // The counting attempt's grade as the classroom's emoji (no number), not
    // whichever attempt came back first: the running retake does not hide
    // the finished one.
    expect(data.quizStatus).toEqual({
      'a-quiz': {
        attempted: true,
        completed: true,
        inProgress: true,
        scored: true,
        emoji: 'score-80',
        adjusted: false,
        orphaned: false,
      },
    });
    expect(mocks.findForUserByQuizIds).toHaveBeenCalledWith('u-1', ['quiz-1']);
    expect(mocks.findGradingStrategies).toHaveBeenCalledWith(['quiz-1']);
    expect(mocks.quizzesVisibleOrThrow).toHaveBeenCalledWith('c-1');
  });

  it('reports an attempted quiz with no completed attempt as not completed', async () => {
    mocks.findForUserByQuizIds.mockResolvedValue([
      {
        id: 'running',
        quiz_id: 'quiz-1',
        started_at: new Date('2026-09-03T10:00:00Z'),
        completed_at: null,
        agent_runtime: 'trigger_chat',
        partial_credit_percentage: null,
      },
    ]);

    const data = await load();

    expect(data.quizStatus).toEqual({
      'a-quiz': {
        attempted: true,
        completed: false,
        inProgress: true,
        scored: false,
        emoji: null,
        adjusted: false,
        orphaned: false,
      },
    });
  });

  it('reports an unfinished attempt from the retired ai-agent runtime as not in progress', async () => {
    mocks.findForUserByQuizIds.mockResolvedValue([
      {
        id: 'legacy',
        quiz_id: 'quiz-1',
        started_at: new Date('2026-09-03T10:00:00Z'),
        completed_at: null,
        agent_runtime: 'ai_agent',
        partial_credit_percentage: null,
      },
    ]);

    const data = await load();

    expect(data.quizStatus['a-quiz']).toMatchObject({
      attempted: true,
      completed: false,
      inProgress: false,
    });
  });

  it('leaves the quiz assignment out and never reads the attempt when quizzes are hidden', async () => {
    mocks.quizzesVisibleOrThrow.mockResolvedValue(false);

    const data = await load();

    expect(data.assignments.map(a => a.id)).toEqual(['a-repo', 'a-form']);
    expect(data.quizStatus).toEqual({});
    expect(mocks.findForUserByQuizIds).not.toHaveBeenCalled();
    expect(mocks.findGradingStrategies).not.toHaveBeenCalled();
    expect(mocks.loadQuizGradeItems).not.toHaveBeenCalled();
    expect(data.quizItems).toEqual([]);
    // Form state is unaffected.
    expect(mocks.responseStatusForUserByFormIds).toHaveBeenCalledWith('u-1', ['form-1']);
  });

  // A form that takes several responses per person can hold responses and a
  // draft for the next one at once.
  it('reads a form as responded when any response is submitted, draft or not', async () => {
    mocks.responseStatusForUserByFormIds.mockResolvedValue(
      new Map([['form-1', { submitted: true, draft: true }]])
    );
    expect((await load()).formStatus['a-form']).toEqual({ responded: true, draft: false });
  });

  it('reads a form as a draft only when nothing is submitted', async () => {
    mocks.responseStatusForUserByFormIds.mockResolvedValue(
      new Map([['form-1', { submitted: false, draft: true }]])
    );
    expect((await load()).formStatus['a-form']).toEqual({ responded: false, draft: true });

    mocks.responseStatusForUserByFormIds.mockResolvedValue(new Map());
    expect((await load()).formStatus['a-form']).toEqual({ responded: false, draft: false });
  });
});

describe('student report loader — quiz grade items', () => {
  const ITEM = {
    assignment_id: 'a-quiz',
    module_id: 'mod-1',
    weight: 10,
    is_extra_credit: false,
    grade: 0,
    raw_grade: 0,
    counts_as_zero: true,
    late_hours: 0,
    counting_raw_percentage: null,
    counting_adjusted: false,
    counting_adjusted_emoji: null,
    counting_orphaned: false,
    late_waived: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'staff-1',
      classroom: { id: 'c-1', slug: 'cs101', status: 'ACTIVE', git_organization: null },
      membership: { role: 'TEACHER' },
    });
    mocks.findStudentByLoginInClassroom.mockResolvedValue({
      id: 'm-1',
      comment: null,
      letter_grade: null,
      user: { id: 'u-1', name: 'Alice', login: 'alice', school_id: null, image: null },
    });
    mocks.listForClassroom.mockResolvedValue(ASSIGNMENTS);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([]);
    mocks.findGradingStrategies.mockResolvedValue({ 'quiz-1': 'HIGHEST' });
    mocks.findForUserByQuizIds.mockResolvedValue([]);
    mocks.responseStatusForUserByFormIds.mockResolvedValue(new Map());
    mocks.quizzesVisibleOrThrow.mockResolvedValue(true);
    mocks.loadQuizGradeItems.mockResolvedValue(new Map());
    mocks.waivedAssignmentIdsForStudent.mockResolvedValue(new Set());
  });

  it("loads this student's items only, with the classroom's quiz visibility", async () => {
    mocks.loadQuizGradeItems.mockResolvedValue(new Map([['u-1', [ITEM]]]));

    const data = await load();

    expect(mocks.loadQuizGradeItems).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'c-1',
      quizzesVisible: true,
      userIds: ['u-1'],
      releasedHandInsOnly: false,
      viewerId: 'staff-1',
    });
    // A counted zero reaches the page as an item, so the total and the row show it.
    expect(data.quizItems).toEqual([ITEM]);
  });

  it('projects each item to the item fields', async () => {
    mocks.loadQuizGradeItems.mockResolvedValue(
      new Map([['u-1', [{ ...ITEM, attempt_id: 'x', user_id: 'u-1' }]]])
    );

    const data = await load();

    expect(Object.keys(data.quizItems[0]).sort()).toEqual(Object.keys(ITEM).sort());
  });

  it('names the quizzes that have not opened yet, so they are not counted as gradable', async () => {
    mocks.listForClassroom.mockResolvedValue([
      ...ASSIGNMENTS,
      {
        id: 'a-later',
        title: 'Later',
        type: 'QUIZ',
        quiz: { id: 'quiz-2' },
        release_at: new Date('2099-01-01T00:00:00Z'),
      },
      {
        id: 'a-opened',
        title: 'Opened',
        type: 'QUIZ',
        quiz: { id: 'quiz-3' },
        release_at: new Date('2020-01-01T00:00:00Z'),
      },
    ]);

    const data = await load();

    expect(data.unopenedQuizIds).toEqual(['a-later']);
  });

  it('has no items when the student has none yet', async () => {
    const data = await load();

    expect(data.quizItems).toEqual([]);
  });

  const acceptedEnrollment = (over: Record<string, unknown> = {}) => ({
    id: 'm-1',
    comment: null,
    letter_grade: null,
    has_accepted_invite: true,
    user: { id: 'u-1', name: 'Alice', login: 'alice', school_id: null, image: null },
    ...over,
  });

  it("loads this student's quiz late waivers in this classroom, for the pill and shield", async () => {
    mocks.waivedAssignmentIdsForStudent.mockResolvedValue(new Set(['a-quiz']));
    mocks.findStudentByLoginInClassroom.mockResolvedValue(acceptedEnrollment());

    const data = await load();

    expect(mocks.waivedAssignmentIdsForStudent).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'c-1',
      studentId: 'u-1',
      assignmentIds: ['a-quiz'],
    });
    expect(data.quizWaivedIds).toEqual(['a-quiz']);
    // A teacher in an ACTIVE classroom may flip the quiz shield.
    expect(data.canWaiveQuizLate).toBe(true);
  });

  it('offers no quiz shield for a student who has not accepted their invite', async () => {
    mocks.findStudentByLoginInClassroom.mockResolvedValue(
      acceptedEnrollment({ has_accepted_invite: false })
    );
    expect((await load()).canWaiveQuizLate).toBe(false);
  });

  it("offers no quiz shield on the viewer's own report", async () => {
    mocks.findStudentByLoginInClassroom.mockResolvedValue(
      acceptedEnrollment({
        user: { id: 'staff-1', name: 'Self', login: 'self', school_id: null, image: null },
      })
    );
    expect((await load()).canWaiveQuizLate).toBe(false);
  });

  it('offers no quiz shield where the classroom takes no changes from the viewer', async () => {
    mocks.findStudentByLoginInClassroom.mockResolvedValue(acceptedEnrollment());
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'staff-1',
      classroom: { id: 'c-1', slug: 'cs101', status: 'LOCKED', git_organization: null },
      membership: { role: 'TEACHER' },
    });

    const data = await load();

    expect(data.canWaiveQuizLate).toBe(false);
  });

  it('errors instead of dropping quizzes when the visibility lookup fails', async () => {
    mocks.quizzesVisibleOrThrow.mockRejectedValue(new Error('lookup failed'));

    await expect(load()).rejects.toThrow('lookup failed');
    expect(mocks.loadQuizGradeItems).not.toHaveBeenCalled();
  });
});

describe('student report loader — final-grade release state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'staff-1',
      classroom: { id: 'c-1', slug: 'cs101', status: 'ACTIVE', git_organization: null },
      membership: { role: 'OWNER' },
    });
    mocks.findStudentByLoginInClassroom.mockResolvedValue({
      id: 'm-1',
      comment: null,
      letter_grade: 'B+',
      user: { id: 'u-1', name: 'Alice', login: 'alice', school_id: null, image: null },
    });
    mocks.listForClassroom.mockResolvedValue([]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([]);
    mocks.quizzesVisibleOrThrow.mockResolvedValue(true);
    mocks.loadQuizGradeItems.mockResolvedValue(new Map());
    mocks.waivedAssignmentIdsForStudent.mockResolvedValue(new Set());
  });

  it.each([
    [null, false],
    [{ final_grades_released: false }, false],
    [{ final_grades_released: true }, true],
  ])('with settings %j, tells the override hint released = %s', async (settings, released) => {
    mocks.getClassroomSettingsForServer.mockResolvedValue(settings);

    const data = await load();

    expect(data.finalGradesReleased).toBe(released);
  });
});

describe('student report loader — teams', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'staff-1',
      classroom: {
        id: 'c-1',
        slug: 'cs101',
        status: 'ACTIVE',
        git_organization: { provider: 'GITHUB', login: 'cs101-org' },
      },
      membership: { role: 'OWNER' },
    });
    mocks.findStudentByLoginInClassroom.mockResolvedValue({
      id: 'm-1',
      comment: null,
      letter_grade: null,
      user: { id: 'u-1', name: 'Alice', login: 'alice', school_id: null, image: null },
    });
    mocks.listForClassroom.mockResolvedValue([]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([]);
    mocks.quizzesVisibleOrThrow.mockResolvedValue(true);
    mocks.loadQuizGradeItems.mockResolvedValue(new Map());
    mocks.waivedAssignmentIdsForStudent.mockResolvedValue(new Set());
  });

  const github = (username: string) => ({
    accounts: [{ provider_id: 'github', account_id: username, username, gitlab_instance_id: '' }],
  });

  it("asks for this student's teams in this classroom only, and lists teammates without them", async () => {
    mocks.findTeamsForStudentInClassroom.mockResolvedValue([
      {
        id: 't-1',
        name: 'Team Atlas',
        slug: 'team-atlas',
        teamSets: [{ id: 's-1', name: 'Project 1 teams' }],
        members: [
          { id: 'u-1', name: 'Alice', ...github('alice') },
          { id: 'u-2', name: 'Sam', ...github('samlee') },
        ],
        repositories: [{ name: 'project-1-team-atlas', title: 'Project 1' }],
      },
    ]);

    const data = await load();

    expect(mocks.findTeamsForStudentInClassroom).toHaveBeenCalledWith('c-1', 'u-1');
    expect(data.teams).toEqual([
      {
        id: 't-1',
        name: 'Team Atlas',
        slug: 'team-atlas',
        teamSets: ['Project 1 teams'],
        teammates: [{ id: 'u-2', name: 'Sam', login: 'samlee' }],
        repositories: [{ name: 'project-1-team-atlas', title: 'Project 1' }],
      },
    ]);
  });

  it('has no teams when the student is in none', async () => {
    mocks.findTeamsForStudentInClassroom.mockResolvedValue([]);
    expect((await load()).teams).toEqual([]);
  });
});

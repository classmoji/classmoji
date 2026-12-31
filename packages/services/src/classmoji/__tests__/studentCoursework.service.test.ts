/**
 * studentCoursework.listForStudent — one row per assignment a student can see,
 * every type, with their own state; and upNext, the dashboard's slice of it.
 *
 * The visibility rule and the counting-attempt selector run for real
 * (@classmoji/utils is not mocked); the reads behind them are faked.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listForClassroom: vi.fn(),
  findAllAssignmentsForStudent: vi.fn(),
  findForUserByQuizIds: vi.fn(),
  findSubmittedForUserByFormIds: vi.fn(),
  findInProgressForUserByFormIds: vi.fn(),
  quizFindMany: vi.fn(),
  formFindMany: vi.fn(),
  settingsFindUnique: vi.fn(),
  netQuizExtensionHours: vi.fn(),
  waivedAssignmentIdsForStudent: vi.fn(),
  pageLinkFindMany: vi.fn(),
  slideLinkFindMany: vi.fn(),
  findSelfFormedForStudent: vi.fn(),
  feedbackFindMany: vi.fn(),
  ownStatesForStudent: vi.fn(),
  handInHoursForStudent: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    // The published-assignment listing (listPublishedAssignments).
    assignment: { findMany: (...a: unknown[]) => mocks.listForClassroom(...a) },
    quiz: { findMany: (...a: unknown[]) => mocks.quizFindMany(...a) },
    form: { findMany: (...a: unknown[]) => mocks.formFindMany(...a) },
    classroomSettings: { findUnique: (...a: unknown[]) => mocks.settingsFindUnique(...a) },
    pageLink: { findMany: (...a: unknown[]) => mocks.pageLinkFindMany(...a) },
    slideLink: { findMany: (...a: unknown[]) => mocks.slideLinkFindMany(...a) },
    // The classroom's grading scale (no adjusted attempts here).
    emojiMapping: { findMany: async () => [] },
    // Released in-app feedback (submissionFeedback.releasedTextsForStudent, run for real).
    submissionFeedback: { findMany: (...a: unknown[]) => mocks.feedbackFindMany(...a) },
  }),
}));
vi.mock('../helper.service.ts', () => ({
  findAllAssignmentsForStudent: (...a: unknown[]) => mocks.findAllAssignmentsForStudent(...a),
}));
vi.mock('../team.service.ts', () => ({
  findSelfFormedForStudent: (...a: unknown[]) => mocks.findSelfFormedForStudent(...a),
}));
vi.mock('../quizAttempt.service.ts', () => ({
  findForUserByQuizIds: (...a: unknown[]) => mocks.findForUserByQuizIds(...a),
}));
vi.mock('../quizGradeItems.service.ts', () => ({
  netQuizExtensionHours: (...a: unknown[]) => mocks.netQuizExtensionHours(...a),
}));
vi.mock('../assignmentSubmission.service.ts', () => ({
  ownStatesForStudent: (...a: unknown[]) => mocks.ownStatesForStudent(...a),
  handInHoursForStudent: (...a: unknown[]) => mocks.handInHoursForStudent(...a),
}));
vi.mock('../quizLateWaiver.service.ts', () => ({
  waivedAssignmentIdsForStudent: (...a: unknown[]) => mocks.waivedAssignmentIdsForStudent(...a),
}));
vi.mock('../formResponse.service.ts', () => ({
  findSubmittedForUserByFormIds: (...a: unknown[]) => mocks.findSubmittedForUserByFormIds(...a),
  findInProgressForUserByFormIds: (...a: unknown[]) => mocks.findInProgressForUserByFormIds(...a),
}));
vi.mock('../../emails/escape.ts', () => ({
  pagesUrl: () => 'https://pages.test',
  appUrl: () => 'https://app.test',
}));

const { linkedMaterials, listForStudent, upNext } = await import('../studentCoursework.service.ts');

const NOW = new Date('2026-10-01T12:00:00Z');
const HOUR = 3_600_000;
const at = (offsetHours: number) => new Date(NOW.getTime() + offsetHours * HOUR);

const MODULE = { id: 'mod-1', title: 'Week 1', slug: 'week-1', position: 0 };

/** An Assignment row as `assignment.listForClassroom` returns it. */
const assignment = (
  id: string,
  type: 'REPO' | 'QUIZ' | 'FORM',
  over: Record<string, unknown> = {}
) => ({
  id,
  type,
  title: `Assignment ${id}`,
  module_id: MODULE.id,
  module: MODULE,
  is_published: true,
  is_extra_credit: false,
  release_at: null,
  student_deadline: at(24),
  closes_at: null as Date | null,
  repository_id: type === 'REPO' ? `repo-${id}` : null,
  repository: type === 'REPO' ? { id: `repo-${id}`, is_published: true } : null,
  quiz_id: type === 'QUIZ' ? `quiz-${id}` : null,
  form_id: type === 'FORM' ? `form-${id}` : null,
  form: type === 'FORM' ? { id: `form-${id}`, status: 'OPEN' } : null,
  ...over,
});

/** A quiz row as the service selects it: its content, not its schedule. */
const quiz = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Quiz name ${id}`,
  max_attempts: 2,
  grading_strategy: 'HIGHEST',
  ...over,
});

const attempt = (
  id: string,
  quizId: string,
  startedHoursAgo: number,
  completed: boolean,
  pct: number | null,
  agentRuntime: string = 'trigger_chat'
) => ({
  id,
  quiz_id: quizId,
  started_at: at(-startedHoursAgo),
  completed_at: completed ? at(-startedHoursAgo + 1) : null,
  agent_runtime: agentRuntime,
  partial_credit_percentage: pct,
});

const form = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  slug: `slug-${id}`,
  access: 'CLASSROOM',
  status: 'OPEN',
  closes_at: null as Date | null,
  responses_per_person: 'ONE',
  ...over,
});

/** A GitRepoAssignment as `helper.findAllAssignmentsForStudent` returns it. */
const submission = (id: string, assignmentId: string, over: Record<string, unknown> = {}) => ({
  id,
  assignment_id: assignmentId,
  status: 'OPEN',
  closed_at: null,
  provider_issue_number: 7,
  is_late_override: false,
  token_transactions: [],
  analytics_snapshot: { total_commits: 12 },
  graders: [{ grader: { id: 'g-1', name: 'Grace' } }],
  grades: [],
  assignment: {
    student_deadline: at(24),
    grades_released: false,
    submission_mode: 'ISSUE',
    tokens_per_hour: 3,
  },
  git_repo: {
    name: `lab-${id}-ada`,
    repository: { slug: 'lab', title: 'Lab', type: 'INDIVIDUAL' },
    classroom: { git_organization: { login: 'org-from-row' } },
  },
  ...over,
});

const list = (quizzesVisible = true) =>
  listForStudent({
    classroomId: 'class-1',
    classroomSlug: 'intro-101',
    userId: 'stu-1',
    quizzesVisible,
    gitOrgLogin: 'intro-101-org',
    now: NOW,
  });

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.listForClassroom.mockResolvedValue([]);
  mocks.findAllAssignmentsForStudent.mockResolvedValue([]);
  mocks.findForUserByQuizIds.mockResolvedValue([]);
  mocks.findSubmittedForUserByFormIds.mockResolvedValue([]);
  mocks.findInProgressForUserByFormIds.mockResolvedValue(new Set());
  mocks.quizFindMany.mockResolvedValue([]);
  mocks.formFindMany.mockResolvedValue([]);
  mocks.netQuizExtensionHours.mockResolvedValue(new Map());
  mocks.waivedAssignmentIdsForStudent.mockResolvedValue(new Set());
  mocks.feedbackFindMany.mockResolvedValue([]);
  mocks.ownStatesForStudent.mockResolvedValue(new Map());
  mocks.handInHoursForStudent.mockResolvedValue(new Map());
});

describe('listForStudent — SUBMISSION (hand-in) rows', () => {
  const handIn = (id: string, deadlineOffsetHours: number) =>
    assignment(id, 'REPO', {
      type: 'SUBMISSION',
      repository_id: null,
      repository: null,
      student_deadline: at(deadlineOffsetHours),
    });

  it('carries the released grade and since when it shows, and nothing before release', async () => {
    mocks.listForClassroom.mockResolvedValue([handIn('h-graded', -2), handIn('h-held', -2)]);
    const state = { submittedAt: at(-3), lateHours: 0, isLateOverride: false };
    mocks.ownStatesForStudent.mockResolvedValue(
      new Map([
        ['h-graded', { ...state, gradeEmoji: 'star', gradeShownAt: at(-1) }],
        // As the hand-in service answers an unreleased grade.
        ['h-held', { ...state, gradeEmoji: null, gradeShownAt: null }],
      ])
    );

    const byId = new Map((await list()).map(r => [r.assignmentId, r]));

    expect(byId.get('h-graded')).toMatchObject({
      scoreEmoji: 'star',
      scoredAt: at(-1).toISOString(),
    });
    expect(byId.get('h-held')).toMatchObject({ scoreEmoji: null, scoredAt: null });
  });

  it('is missing past the due date plus the hours the student bought, not before', async () => {
    mocks.listForClassroom.mockResolvedValue([handIn('h-bought', -2), handIn('h-short', -10)]);
    // Five hours bought on each: 2h past due is still open, 10h past is missing.
    mocks.handInHoursForStudent.mockResolvedValue(
      new Map([
        ['h-bought', 5],
        ['h-short', 5],
      ])
    );

    const rows = await list();

    const byId = new Map(rows.map(r => [r.assignmentId, r]));
    expect(byId.get('h-bought')).toMatchObject({ type: 'SUBMISSION', missing: false });
    expect(byId.get('h-short')).toMatchObject({ type: 'SUBMISSION', missing: true });
    // This student's hours (their team's on a team assignment), on the hand-ins.
    expect(mocks.handInHoursForStudent).toHaveBeenCalledWith({
      classroomId: 'class-1',
      studentId: 'stu-1',
      assignmentIds: ['h-bought', 'h-short'],
    });
  });

  it('is missing past the due date when no hours were bought', async () => {
    mocks.listForClassroom.mockResolvedValue([handIn('h-1', -2)]);

    const [row] = await list();

    expect(row).toMatchObject({ type: 'SUBMISSION', missing: true });
  });
});

describe('listForStudent — which assignments appear', () => {
  it("reads the classroom's published assignments, with only the fields the rows read", async () => {
    await list();

    const [query] = mocks.listForClassroom.mock.calls[0];
    expect(query.where).toEqual({ module: { classroom_id: 'class-1' }, is_published: true });
    expect(Object.keys(query.select).sort()).toEqual(
      [
        'id',
        'type',
        'title',
        'is_published',
        'is_extra_credit',
        'release_at',
        'student_deadline',
        'closes_at',
        'tokens_per_hour',
        'submission_mode',
        'quiz_id',
        'form_id',
        // A hand-in row shows its grade only once released.
        'grades_released',
        'grades_released_at',
        'module',
        'repository',
        'form',
      ].sort()
    );
  });

  it('uses the listing a caller already read', async () => {
    const rows = await listForStudent({
      classroomId: 'class-1',
      classroomSlug: 'intro-101',
      userId: 'stu-1',
      quizzesVisible: true,
      assignments: [assignment('f-1', 'FORM')] as never,
      now: NOW,
    });

    expect(mocks.listForClassroom).not.toHaveBeenCalled();
    expect(mocks.formFindMany).toHaveBeenCalled();
    expect(rows).toEqual([]);
  });

  it('applies the student-visibility rule', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('q-ok', 'QUIZ'),
      assignment('q-draft', 'QUIZ', { is_published: false }),
      assignment('q-later', 'QUIZ', { release_at: at(48) }),
      assignment('f-draft', 'FORM', { form: { id: 'form-f-draft', status: 'DRAFT' } }),
      assignment('r-hidden', 'REPO', { repository: { id: 'repo-x', is_published: false } }),
    ]);
    mocks.quizFindMany.mockResolvedValue([quiz('quiz-q-ok')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([submission('ra-x', 'r-hidden')]);

    const rows = await list();

    expect(rows.map(r => r.assignmentId)).toEqual(['q-ok']);
    // Only the visible quiz is looked up.
    expect(mocks.findForUserByQuizIds).toHaveBeenCalledWith('stu-1', ['quiz-q-ok']);
  });

  it('shows no quiz row where quizzes are hidden', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('q-1', 'QUIZ'),
      assignment('f-1', 'FORM'),
    ]);
    mocks.formFindMany.mockResolvedValue([form('form-f-1')]);

    const rows = await list(false);

    expect(rows.map(r => r.type)).toEqual(['FORM']);
    expect(mocks.quizFindMany).not.toHaveBeenCalled();
  });

  it('shows a repo assignment only once the student has a submission row', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO'),
      assignment('r-2', 'REPO'),
    ]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([submission('ra-1', 'r-1')]);

    const rows = await list();

    expect(rows.map(r => r.assignmentId)).toEqual(['r-1']);
  });

  it('uses the submission rows a caller already read, without reading them again', async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);

    const rows = await listForStudent({
      classroomId: 'class-1',
      classroomSlug: 'intro-101',
      userId: 'stu-1',
      quizzesVisible: true,
      gitOrgLogin: 'intro-101-org',
      repoSubmissions: [submission('ra-given', 'r-1')] as never,
      now: NOW,
    });

    expect(mocks.findAllAssignmentsForStudent).not.toHaveBeenCalled();
    expect(rows[0].repo!.gitRepoAssignmentId).toBe('ra-given');
  });

  it('keeps the quiz and form rows when the repo lookup fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO'),
      assignment('f-1', 'FORM'),
    ]);
    mocks.findAllAssignmentsForStudent.mockRejectedValue(new Error('git_repo relation missing'));
    mocks.formFindMany.mockResolvedValue([form('form-f-1')]);

    const rows = await list();

    expect(rows.map(r => r.assignmentId)).toEqual(['f-1']);
  });

  it('keeps the repo and form rows when a quiz read fails, and says which read failed', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO'),
      assignment('q-1', 'QUIZ'),
      assignment('f-1', 'FORM'),
    ]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([submission('ra-1', 'r-1')]);
    mocks.findForUserByQuizIds.mockRejectedValue(new Error('timeout'));
    mocks.formFindMany.mockResolvedValue([form('form-f-1')]);

    const rows = await list();

    expect(rows.map(r => r.assignmentId).sort()).toEqual(['f-1', 'r-1']);
    expect(logged).toHaveBeenCalledWith(
      '[studentCoursework] quiz lookup failed',
      { classroomId: 'class-1', userId: 'stu-1' },
      expect.any(Error)
    );
  });

  it('keeps the repo and quiz rows when a form read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO'),
      assignment('q-1', 'QUIZ'),
      assignment('f-1', 'FORM'),
    ]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([submission('ra-1', 'r-1')]);
    mocks.quizFindMany.mockResolvedValue([quiz('quiz-q-1')]);
    mocks.formFindMany.mockRejectedValue(new Error('timeout'));

    const rows = await list();

    expect(rows.map(r => r.assignmentId).sort()).toEqual(['q-1', 'r-1']);
  });
});

describe('listForStudent — work the student cannot open yet (includeUnopened)', () => {
  const listAll = (over: Record<string, unknown> = {}) =>
    listForStudent({
      classroomId: 'class-1',
      classroomSlug: 'intro-101',
      userId: 'stu-1',
      quizzesVisible: true,
      gitOrgLogin: 'intro-101-org',
      includeUnopened: true,
      now: NOW,
      ...over,
    });

  beforeEach(() => {
    mocks.findSelfFormedForStudent.mockResolvedValue([]);
  });

  it('lists a published repo assignment with its release date ahead as scheduled', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO', { release_at: at(26), student_deadline: at(200) }),
    ]);

    const [row, ...rest] = await listAll();

    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      assignmentId: 'r-1',
      type: 'REPO',
      title: 'Assignment r-1',
      status: 'SCHEDULED',
      opensAt: at(26).toISOString(),
      deadline: at(200).toISOString(),
      tracked: false,
      done: false,
    });
  });

  it('a scheduled row carries no link, action, repository or grade', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO', { release_at: at(26) }),
      assignment('q-1', 'QUIZ', { release_at: at(26) }),
      assignment('f-1', 'FORM', { release_at: at(26) }),
    ]);

    const rows = await listAll();

    expect(rows.map(r => [r.assignmentId, r.status]).sort()).toEqual([
      ['f-1', 'SCHEDULED'],
      ['q-1', 'SCHEDULED'],
      ['r-1', 'SCHEDULED'],
    ]);
    for (const row of rows) {
      expect(row.href).toBeNull();
      expect(row.action).toBeNull();
      expect(row.extend).toBeNull();
      expect(row.repo).toBeUndefined();
      expect(row.score).toBeNull();
      expect(row.teamHref ?? null).toBeNull();
    }
    // Nothing was read about the quiz or the form themselves.
    expect(mocks.quizFindMany).not.toHaveBeenCalled();
    expect(mocks.formFindMany).not.toHaveBeenCalled();
  });

  it("redacts the repository's type and team formation on a SCHEDULED row, title and dates only", async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-scheduled', 'REPO', {
        release_at: at(26),
        repository: {
          id: 'repo-r-scheduled',
          is_published: true,
          type: 'GROUP',
          team_formation_mode: 'SELF_FORMED',
        },
      }),
    ]);

    const [row] = await listAll();

    expect(row.status).toBe('SCHEDULED');
    expect(row.repositoryType).toBeNull();
    expect(row.teamFormationMode).toBeNull();
  });

  it('lists nothing scheduled that is not ready besides its date', async () => {
    mocks.listForClassroom.mockResolvedValue([
      // Its repository is still a draft.
      assignment('r-draft-repo', 'REPO', {
        release_at: at(26),
        repository: { is_published: false },
      }),
      // A draft form.
      assignment('f-draft', 'FORM', { release_at: at(26), form: { status: 'DRAFT' } }),
      // Not published.
      assignment('q-unpublished', 'QUIZ', { release_at: at(26), is_published: false }),
    ]);

    expect(await listAll()).toEqual([]);
    // And no scheduled quiz where the classroom has no quizzes.
    mocks.listForClassroom.mockResolvedValue([assignment('q-1', 'QUIZ', { release_at: at(26) })]);
    expect(await listAll({ quizzesVisible: false })).toEqual([]);
  });

  it('a released repo assignment not in the repo yet is being set up, and counts as owed', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-now', 'REPO', { release_at: at(-1) }),
      assignment('r-undated', 'REPO'),
    ]);

    const rows = await listAll();

    expect(rows.map(r => [r.assignmentId, r.status, r.tracked])).toEqual(
      expect.arrayContaining([
        ['r-now', 'PREPARING', true],
        ['r-undated', 'PREPARING', true],
      ])
    );
    // Published and released: the title still opens the in-app instructions
    // screen (it shows its own "Being set up" notice), even with no repo yet.
    expect(
      rows.every(
        r =>
          r.href === `/student/intro-101/assignments/${r.assignmentId}?from=assignments` &&
          r.external === false &&
          r.action === null &&
          !r.repo
      )
    ).toBe(true);
    expect(mocks.findSelfFormedForStudent).not.toHaveBeenCalled();
  });

  it("carries the repository's own type and team formation on a PREPARING row, with no repo yet", async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-now', 'REPO', {
        release_at: at(-1),
        repository: {
          id: 'repo-r-now',
          is_published: true,
          type: 'GROUP',
          team_formation_mode: 'SELF_FORMED',
        },
      }),
    ]);

    const [row] = await listAll();

    expect(row.status).toBe('PREPARING');
    expect(row.repo).toBeUndefined();
    expect(row.repositoryType).toBe('GROUP');
    expect(row.teamFormationMode).toBe('SELF_FORMED');
  });

  it('sends a student without a team to the team page of a self-formed group repository', async () => {
    const group = { is_published: true, type: 'GROUP', team_formation_mode: 'SELF_FORMED' };
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-noteam', 'REPO', { repository: { ...group, slug: 'final' } }),
      assignment('r-team', 'REPO', { repository: { ...group, slug: 'midterm' } }),
    ]);
    mocks.findSelfFormedForStudent.mockResolvedValue([
      { repository: { slug: 'final' }, team: null },
      { repository: { slug: 'midterm' }, team: { id: 'team-1' } },
    ]);

    const rows = await listAll();

    expect(mocks.findSelfFormedForStudent).toHaveBeenCalledWith('class-1', 'stu-1');
    expect(rows.find(r => r.assignmentId === 'r-noteam')?.teamHref).toBe(
      '/student/intro-101/repos/final/team'
    );
    expect(rows.find(r => r.assignmentId === 'r-team')?.teamHref).toBeNull();
  });

  it('a repo assignment already in the repo is an ordinary row, whatever its release date', async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO', { release_at: at(26) })]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([submission('ra-1', 'r-1')]);

    const [row] = await listAll();

    expect(row.status).toBe('NOT_SUBMITTED');
    expect(row.repo?.gitRepoAssignmentId).toBe('ra-1');
  });

  it("reads only the asking student's rows and teams", async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO', {
        repository: {
          is_published: true,
          type: 'GROUP',
          team_formation_mode: 'SELF_FORMED',
          slug: 'final',
        },
      }),
    ]);

    await listAll({ userId: 'stu-2', classroomId: 'class-2', classroomSlug: 'other-202' });

    expect(mocks.findAllAssignmentsForStudent).toHaveBeenCalledWith('stu-2', 'other-202');
    expect(mocks.findSelfFormedForStudent).toHaveBeenCalledWith('class-2', 'stu-2');
    const [query] = mocks.listForClassroom.mock.calls[0];
    expect(query.where.module).toEqual({ classroom_id: 'class-2' });
  });

  it('without the flag none of these rows exist', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-scheduled', 'REPO', { release_at: at(26) }),
      assignment('r-released', 'REPO'),
      assignment('q-scheduled', 'QUIZ', { release_at: at(26) }),
    ]);

    expect(await list()).toEqual([]);
  });
});

describe('listForStudent — REPO rows keep every field the page showed', () => {
  it('carries the repo link, commits, issue, type, graders, late hours and submission id', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO', { title: 'Lab 1', is_extra_credit: true }),
    ]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', {
        assignment: {
          student_deadline: at(-6),
          grades_released: false,
          submission_mode: 'ISSUE',
          tokens_per_hour: 3,
        },
        // Two hours bought: six hours late becomes four.
        token_transactions: [
          { type: 'PURCHASE', hours_purchased: 2 },
          { type: 'GAIN', hours_purchased: null },
        ],
      }),
    ]);

    const [row] = await list();

    expect(row).toMatchObject({
      type: 'REPO',
      title: 'Lab 1',
      module: { id: 'mod-1', title: 'Week 1' },
      isExtraCredit: true,
      status: 'NOT_SUBMITTED',
      done: false,
      // The title now opens the in-app windowed instructions screen, not the
      // git host directly (resolveRepoAssignmentHref) — the issue link itself
      // still shows on `row.repo.issueUrl`, asserted below.
      href: '/student/intro-101/assignments/r-1?from=assignments',
      external: false,
      action: { kind: 'OPEN', href: '/student/intro-101/assignments/r-1?from=assignments' },
    });
    expect(row.repo).toEqual({
      gitRepoAssignmentId: 'ra-1',
      repositoryTitle: 'lab-ra-1-ada',
      repoUrl: 'https://github.com/intro-101-org/lab-ra-1-ada',
      commitCount: 12,
      issueUrl: 'https://github.com/intro-101-org/lab-ra-1-ada/issues/7',
      moduleType: 'INDIVIDUAL',
      teamFormationMode: null,
      gradesReleased: false,
      grades: [],
      graders: [{ id: 'g-1', name: 'Grace' }],
      gradersSummary: 'Grace',
      submissionMode: 'ISSUE',
      closedAt: null,
      feedback: null,
    });
    // Late and extension fields sit on the row, as on a quiz row.
    expect(row).toMatchObject({
      numLateHours: 4,
      isLateOverride: false,
      tokensPerHour: 3,
      extensionHours: 2,
      submittedAt: null,
      missing: false,
      extend: { kind: 'REPO', gitRepoAssignmentId: 'ra-1' },
    });
  });

  it('marks a closed submission submitted, with its released grades', async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', {
        status: 'CLOSED',
        closed_at: at(-2),
        grades: [{ id: 'gr-1', emoji: 'heart' }],
        assignment: {
          student_deadline: at(-1),
          grades_released: true,
          submission_mode: 'ISSUE',
          tokens_per_hour: 0,
        },
      }),
    ]);

    const [row] = await list();

    expect(row).toMatchObject({
      status: 'SUBMITTED',
      done: true,
      numLateHours: 0,
      submittedAt: at(-2).toISOString(),
    });
    expect(row.repo).toMatchObject({
      gradesReleased: true,
      grades: [{ id: 'gr-1', emoji: 'heart' }],
      closedAt: at(-2).toISOString(),
    });
  });

  it('sends no grades until they are released', async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', {
        status: 'CLOSED',
        grades: [{ id: 'gr-1', emoji: 'heart' }],
        assignment: {
          student_deadline: at(-1),
          grades_released: false,
          submission_mode: 'ISSUE',
          tokens_per_hour: 0,
        },
      }),
    ]);

    const [row] = await list();

    expect(row.repo).toMatchObject({ gradesReleased: false, grades: [] });
    expect(JSON.stringify(row)).not.toContain('heart');
  });

  it('carries no link at all when neither a repo nor an issue url resolves', async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', { git_repo: null, provider_issue_number: null }),
    ]);

    const [row] = await list();

    expect(row.repo).toMatchObject({ repoUrl: null, issueUrl: null });
    expect(row.href).toBeNull();
    expect(row.external).toBe(false);
    expect(row.action).toBeNull();
  });

  it("links a push-mode repo to the repository, late by the push's time", async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', {
        status: 'CLOSED',
        provider_issue_number: null,
        // Pushed 2h1m after the deadline: 2 whole late hours, as the penalty counts.
        closed_at: new Date(at(-6).getTime() + 2 * HOUR + 60_000),
        assignment: {
          student_deadline: at(-6),
          grades_released: false,
          submission_mode: 'REPO',
          tokens_per_hour: 2,
        },
      }),
    ]);

    const [row] = await list();

    expect(row.repo).toMatchObject({ issueUrl: null });
    expect(row.numLateHours).toBe(2);
    // Still resolves to the in-app screen from the repo link alone (no issue
    // in push mode): resolveRepoAssignmentHref only asks whether there is
    // anything to show at all.
    expect(row.href).toBe('/student/intro-101/assignments/r-1?from=assignments');
    expect(row.external).toBe(false);
  });

  it('counts a submitted issue-mode row late by its close time, less the hours bought', async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', {
        status: 'CLOSED',
        // Closed 4h1m after the deadline: 4 whole late hours. Three were
        // bought and one of those purchases cancelled, so two still stand.
        closed_at: new Date(at(-10).getTime() + 4 * HOUR + 60_000),
        token_transactions: [
          { type: 'PURCHASE', hours_purchased: 2 },
          { type: 'PURCHASE', hours_purchased: 1 },
          { type: 'REFUND', hours_purchased: -1 },
        ],
        assignment: {
          student_deadline: at(-10),
          grades_released: false,
          submission_mode: 'ISSUE',
          tokens_per_hour: 2,
        },
      }),
    ]);

    const [row] = await list();

    expect(row).toMatchObject({
      status: 'SUBMITTED',
      done: true,
      numLateHours: 2,
      extensionHours: 2,
    });
  });

  it("prices a repo row at the classroom's default when its assignment sets none", async () => {
    mocks.settingsFindUnique.mockResolvedValue({ default_tokens_per_hour: 2 });
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO'),
      assignment('r-2', 'REPO'),
    ]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', {
        assignment: {
          student_deadline: at(24),
          grades_released: false,
          submission_mode: 'REPO',
          tokens_per_hour: null,
        },
      }),
      // Its own 0 stays 0: extensions are off for this one.
      submission('ra-2', 'r-2', {
        assignment: {
          student_deadline: at(24),
          grades_released: false,
          submission_mode: 'REPO',
          tokens_per_hour: 0,
        },
      }),
    ]);

    const rows = await list();
    const price = (id: string) => rows.find(r => r.assignmentId === id)?.tokensPerHour;

    expect(price('r-1')).toBe(2);
    expect(price('r-2')).toBe(0);
  });

  it("keeps the student's own submission over their team's", async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-own', 'r-1'),
      submission('ra-team', 'r-1', { status: 'CLOSED' }),
    ]);

    const rows = await list();

    expect(rows).toHaveLength(1);
    expect(rows[0].repo!.gitRepoAssignmentId).toBe('ra-own');
  });
});

describe('listForStudent — REPO feedback, released with the grades', () => {
  const withAssignment = (over: Record<string, unknown>) => ({
    assignment: {
      student_deadline: at(24),
      submission_mode: 'ISSUE',
      tokens_per_hour: 3,
      grades_released: false,
      feedback_place: 'IN_APP',
      ...over,
    },
  });
  const STORED = {
    git_repo_assignment_id: 'ra-1',
    body: 'Clear commits, good tests.',
    updated_at: new Date('2026-09-30T10:00:00Z'),
    author: { name: 'Grace' },
  };

  it('reads nothing and shows nothing before the grades are released', async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', {
        ...withAssignment({ grades_released: false }),
        grades: [{ id: 'g-1', emoji: 'score-90' }],
      }),
    ]);
    mocks.feedbackFindMany.mockResolvedValue([STORED]);

    const [row] = await list();

    expect(mocks.feedbackFindMany).not.toHaveBeenCalled();
    expect(row.repo?.feedback).toBeNull();
  });

  it('once released, shows the in-app text with no grade needed', async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', { ...withAssignment({ grades_released: true }), grades: [] }),
    ]);
    mocks.feedbackFindMany.mockResolvedValue([STORED]);

    const [row] = await list();

    // The read asks again for release, the place and the student's own repo.
    const [query] = mocks.feedbackFindMany.mock.calls[0];
    expect(query.where).toEqual({
      git_repo_assignment_id: { in: ['ra-1'] },
      git_repo_assignment: {
        assignment: { grades_released: true, feedback_place: 'IN_APP' },
        git_repo: {
          OR: [{ student_id: 'stu-1' }, { team: { memberships: { some: { user_id: 'stu-1' } } } }],
        },
      },
    });
    expect(row.repo?.gradesReleased).toBe(false);
    expect(row.repo?.feedback).toEqual({
      place: 'IN_APP',
      text: 'Clear commits, good tests.',
      authorName: 'Grace',
      updatedAt: '2026-09-30T10:00:00.000Z',
    });
  });

  it('once released with no text stored, shows none', async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', withAssignment({ grades_released: true })),
    ]);

    const [row] = await list();

    expect(row.repo?.feedback).toBeNull();
  });

  it('an Issue place links the issue once released, and reads no text', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO'),
      assignment('r-2', 'REPO'),
    ]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', withAssignment({ grades_released: true, feedback_place: 'ISSUE' })),
      submission(
        'ra-2',
        'r-2',
        withAssignment({ grades_released: false, feedback_place: 'ISSUE' })
      ),
    ]);

    const rows = await list();
    const byId = new Map(rows.map(r => [r.assignmentId, r]));

    expect(mocks.feedbackFindMany).not.toHaveBeenCalled();
    expect(byId.get('r-1')?.repo?.feedback).toEqual({
      place: 'ISSUE',
      url: 'https://github.com/intro-101-org/lab-ra-1-ada/issues/7',
    });
    expect(byId.get('r-2')?.repo?.feedback).toBeNull();
  });

  it('a failed feedback read still shows the rows, without feedback', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.listForClassroom.mockResolvedValue([assignment('r-1', 'REPO')]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', withAssignment({ grades_released: true })),
    ]);
    mocks.feedbackFindMany.mockRejectedValue(new Error('db down'));

    const rows = await list();

    expect(rows).toHaveLength(1);
    expect(rows[0].repo?.feedback).toBeNull();
    quiet.mockRestore();
  });
});

describe('listForStudent — REPO Extend: hours sell at any time, where they buy something', () => {
  const repoRow = async (
    over: Record<string, unknown> = {},
    assignmentOver: Record<string, unknown> = {},
    deadline: Date | null = at(-6)
  ) => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('r-1', 'REPO', { student_deadline: deadline }),
    ]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([
      submission('ra-1', 'r-1', {
        ...over,
        assignment: {
          student_deadline: deadline,
          grades_released: false,
          submission_mode: 'ISSUE',
          tokens_per_hour: 2,
          ...assignmentOver,
        },
      }),
    ]);
    return (await list())[0];
  };
  const OFFERED = { kind: 'REPO', gitRepoAssignmentId: 'ra-1' };

  it('offers it before the deadline, and on open work that is late', async () => {
    expect((await repoRow({}, {}, at(24))).extend).toEqual(OFFERED);
    // Extend starts at the hours that clear the lateness.
    expect(await repoRow()).toMatchObject({
      numLateHours: 6,
      suggestedExtensionHours: 6,
      extend: OFFERED,
    });
  });

  it('offers it on submitted work that was late, graded or not', async () => {
    const lateClose = { status: 'CLOSED', closed_at: at(-3) };
    expect((await repoRow(lateClose)).extend).toEqual(OFFERED);
    const graded = await repoRow(
      { ...lateClose, grades: [{ id: 'gr', emoji: 'heart' }] },
      { grades_released: true }
    );
    expect(graded.extend).toEqual(OFFERED);
  });

  it('offers it on push-mode work submitted on time, before grading', async () => {
    const row = await repoRow({ status: 'CLOSED', closed_at: at(-7) }, { submission_mode: 'REPO' });
    expect(row).toMatchObject({ numLateHours: 0, extend: OFFERED });
  });

  it('does not offer it where hours buy nothing', async () => {
    // Issue-mode work submitted on time, or graded work submitted on time.
    expect((await repoRow({ status: 'CLOSED', closed_at: at(-7) })).extend).toBeNull();
    const graded = await repoRow(
      { status: 'CLOSED', closed_at: at(-7), grades: [{ id: 'gr', emoji: 'heart' }] },
      { grades_released: true, submission_mode: 'REPO' }
    );
    expect(graded.extend).toBeNull();
    // No price, a late override, no deadline.
    expect((await repoRow({}, { tokens_per_hour: 0 })).extend).toBeNull();
    expect((await repoRow({ is_late_override: true })).extend).toBeNull();
    expect((await repoRow({}, {}, null)).extend).toBeNull();
  });
});

describe('listForStudent — QUIZ rows', () => {
  const quizRow = async (
    attempts: ReturnType<typeof attempt>[],
    quizOver: Record<string, unknown> = {},
    assignmentOver: Record<string, unknown> = {}
  ) => {
    mocks.listForClassroom.mockResolvedValue([assignment('a-q', 'QUIZ', assignmentOver)]);
    mocks.quizFindMany.mockResolvedValue([quiz('quiz-a-q', quizOver)]);
    mocks.findForUserByQuizIds.mockResolvedValue(attempts);
    return (await list())[0];
  };

  it("is titled with the quiz's own name and linked to the quiz itself", async () => {
    const row = await quizRow([]);

    expect(row).toMatchObject({
      type: 'QUIZ',
      title: 'Quiz name quiz-a-q',
      href: '/student/intro-101/quizzes/quiz-a-q?from=assignments',
      external: false,
    });
  });

  it('is Not started, with Start, before any attempt', async () => {
    const row = await quizRow([]);

    expect(row).toMatchObject({
      status: 'NOT_STARTED',
      done: false,
      attemptsUsed: 0,
      maxAttempts: 2,
      action: { kind: 'START_QUIZ', quizId: 'quiz-a-q' },
    });
  });

  it('is In progress, with Resume, while an attempt runs', async () => {
    const row = await quizRow([attempt('run', 'quiz-a-q', 1, false, null)]);

    expect(row).toMatchObject({
      status: 'IN_PROGRESS',
      done: false,
      action: { kind: 'RESUME_QUIZ', quizId: 'quiz-a-q', attemptId: 'run' },
    });
  });

  it('is Not started, with Start, beside an unfinished attempt from the retired ai-agent runtime', async () => {
    const row = await quizRow([attempt('legacy', 'quiz-a-q', 30, false, null, 'ai_agent')]);

    expect(row).toMatchObject({
      status: 'NOT_STARTED',
      done: false,
      // It still counts toward max_attempts (2).
      attemptsUsed: 1,
      action: { kind: 'START_QUIZ', quizId: 'quiz-a-q' },
    });
  });

  it('offers no Start once unfinished legacy attempts use up max_attempts', async () => {
    const row = await quizRow([
      attempt('legacy-2', 'quiz-a-q', 20, false, null, 'ai_agent'),
      attempt('legacy-1', 'quiz-a-q', 30, false, null, 'ai_agent'),
    ]);

    expect(row).toMatchObject({ status: 'NOT_STARTED', attemptsUsed: 2, action: null });
  });

  it('is missing past its due date with only an unfinished legacy attempt', async () => {
    const row = await quizRow(
      [attempt('legacy', 'quiz-a-q', 30, false, null, 'ai_agent')],
      {},
      { student_deadline: at(-2) }
    );

    expect(row).toMatchObject({ status: 'NOT_STARTED', missing: true });
  });

  it('is Closed, with no extension offered, when closed with only an unfinished legacy attempt', async () => {
    const row = await quizRow(
      [attempt('legacy', 'quiz-a-q', 30, false, null, 'ai_agent')],
      {},
      { student_deadline: at(-48), closes_at: at(-1) }
    );

    expect(row).toMatchObject({ status: 'CLOSED', done: true, action: null, extend: null });
  });

  it('is Submitted with the counting score, a running retake beside it', async () => {
    const row = await quizRow(
      [attempt('retake', 'quiz-a-q', 1, false, null), attempt('done', 'quiz-a-q', 30, true, 88)],
      { grading_strategy: 'MOST_RECENT' }
    );

    expect(row).toMatchObject({
      status: 'SUBMITTED',
      done: true,
      score: 88,
      scoredAt: at(-29).toISOString(),
      attemptsUsed: 2,
      action: null,
    });
  });

  it('keeps a 0 as the score', async () => {
    const row = await quizRow([attempt('zero', 'quiz-a-q', 5, true, 0)]);

    expect(row).toMatchObject({ status: 'SUBMITTED', score: 0 });
  });

  it('is Closed, done and never overdue, once its close date has passed and it was never taken', async () => {
    const row = await quizRow([], {}, { student_deadline: at(-48), closes_at: at(-1) });

    expect(row).toMatchObject({ status: 'CLOSED', done: true, action: null });
  });

  it("reads the close date off the assignment, whatever the quiz's own status says", async () => {
    // The quiz's status is a mirror written at save time; a close date that
    // passed since never rewrote it.
    const closed = await quizRow([], { status: 'PUBLISHED' }, { closes_at: at(-1) });
    expect(closed).toMatchObject({ status: 'CLOSED', action: null });

    const open = await quizRow([], { status: 'CLOSED' }, { closes_at: at(1) });
    expect(open).toMatchObject({ status: 'NOT_STARTED', action: { kind: 'START_QUIZ' } });
  });

  it('is Submitted, not Closed, for a closed quiz the student finished', async () => {
    const row = await quizRow(
      [attempt('done', 'quiz-a-q', 30, true, 70)],
      {},
      { closes_at: at(-1) }
    );

    expect(row).toMatchObject({ status: 'SUBMITTED', score: 70 });
  });

  it('can still be resumed when it closed during an attempt', async () => {
    const row = await quizRow(
      [attempt('run', 'quiz-a-q', 1, false, null)],
      {},
      { closes_at: at(-0.5) }
    );

    expect(row).toMatchObject({ status: 'IN_PROGRESS', action: { kind: 'RESUME_QUIZ' } });
  });

  it('reports unlimited attempts as a cap of 0', async () => {
    const row = await quizRow([attempt('done', 'quiz-a-q', 30, true, 50)], { max_attempts: 0 });

    expect(row).toMatchObject({ attemptsUsed: 1, maxAttempts: 0 });
  });

  it("takes the assignment's due date, and none when the assignment has none", async () => {
    expect((await quizRow([], {}, { student_deadline: at(5) })).deadline).toBe(at(5).toISOString());
    // The quiz's own due date is a mirror of the assignment's; it is not read.
    expect((await quizRow([], { due_date: at(72) }, { student_deadline: null })).deadline).toBe(
      null
    );
  });
});

describe('listForStudent — QUIZ late hours and extensions', () => {
  const quizRow = async ({
    attempts = [] as ReturnType<typeof attempt>[],
    quizOver = {} as Record<string, unknown>,
    assignmentOver = {} as Record<string, unknown>,
    hours = 0,
    waived = false,
    settings = { default_tokens_per_hour: 2, late_penalty_points_per_hour: 0 } as Record<
      string,
      number
    > | null,
  } = {}) => {
    mocks.listForClassroom.mockResolvedValue([assignment('a-q', 'QUIZ', assignmentOver)]);
    mocks.quizFindMany.mockResolvedValue([quiz('quiz-a-q', quizOver)]);
    mocks.findForUserByQuizIds.mockResolvedValue(attempts);
    mocks.netQuizExtensionHours.mockResolvedValue(new Map(hours ? [['a-q', hours]] : []));
    mocks.waivedAssignmentIdsForStudent.mockResolvedValue(new Set(waived ? ['a-q'] : []));
    mocks.settingsFindUnique.mockResolvedValue(settings);
    return (await list())[0];
  };
  const OFFERED = { kind: 'QUIZ', assignmentId: 'a-q' };
  /** A completed attempt `lateBy` hours (and 10 minutes) after a deadline 20 h ago. */
  const finished = (id: string, lateBy: number, pct: number | null) => ({
    id,
    quiz_id: 'quiz-a-q',
    started_at: new Date(at(-20).getTime() + lateBy * HOUR - HOUR),
    completed_at: new Date(at(-20).getTime() + lateBy * HOUR + 10 * 60_000),
    agent_runtime: 'trigger_chat',
    partial_credit_percentage: pct,
  });
  const DUE_20H_AGO = { student_deadline: at(-20) };

  it("reads this student's hours bought on the classroom's quizzes", async () => {
    await quizRow();
    expect(mocks.netQuizExtensionHours).toHaveBeenCalledWith({
      classroomId: 'class-1',
      studentId: 'stu-1',
      assignmentIds: ['a-q'],
    });
  });

  it('shows the raw score of the attempt that counts after the late penalty, with its late hours', async () => {
    const attempts = [finished('on-time', -2, 70), finished('late', 5, 90)];

    // 2 points an hour: the late 90 counts 80, over the on-time 70.
    const mild = await quizRow({
      attempts,
      assignmentOver: DUE_20H_AGO,
      settings: { default_tokens_per_hour: 2, late_penalty_points_per_hour: 2 },
    });
    expect(mild).toMatchObject({ score: 90, numLateHours: 5, submittedAt: expect.any(String) });

    // 5 points an hour: the late 90 counts 65, so the on-time 70 counts.
    const harsh = await quizRow({
      attempts,
      assignmentOver: DUE_20H_AGO,
      settings: { default_tokens_per_hour: 2, late_penalty_points_per_hour: 5 },
    });
    expect(harsh).toMatchObject({ score: 70, numLateHours: 0 });
  });

  it('measures lateness from the due date plus the hours bought', async () => {
    const row = await quizRow({
      attempts: [finished('late', 5, 90)],
      assignmentOver: DUE_20H_AGO,
      hours: 3,
    });
    expect(row).toMatchObject({ numLateHours: 2, extensionHours: 3 });

    // A net negative (more refunded than bought) never pulls the deadline in.
    const refunded = await quizRow({
      attempts: [finished('late', 5, 90)],
      assignmentOver: DUE_20H_AGO,
      hours: -2,
    });
    expect(refunded).toMatchObject({ numLateHours: 5, extensionHours: 0 });
  });

  it('is missing, not hours late, past the due date (plus hours bought) with no attempt', async () => {
    const missing = await quizRow({ assignmentOver: DUE_20H_AGO });
    expect(missing).toMatchObject({ missing: true, numLateHours: 0, done: false });

    // An attempt still running past the due date reads only In progress.
    const running = await quizRow({
      attempts: [attempt('run', 'quiz-a-q', 1, false, null)],
      assignmentOver: DUE_20H_AGO,
    });
    expect(running).toMatchObject({ status: 'IN_PROGRESS', missing: false });

    // Inside the hours bought: not missing yet.
    const bought = await quizRow({ assignmentOver: DUE_20H_AGO, hours: 24 });
    expect(bought).toMatchObject({ missing: false, extensionHours: 24 });

    // Before the due date, or with none: never missing.
    expect((await quizRow()).missing).toBe(false);
    expect((await quizRow({ assignmentOver: { student_deadline: null } })).missing).toBe(false);
  });

  it("reads this student's late waivers on the classroom's quizzes", async () => {
    await quizRow();
    expect(mocks.waivedAssignmentIdsForStudent).toHaveBeenCalledWith({
      classroomId: 'class-1',
      studentId: 'stu-1',
      assignmentIds: ['a-q'],
    });
  });

  it('a late waiver: the late attempt counts on time, no Extend, shown as a waived row', async () => {
    const attempts = [finished('on-time', -2, 70), finished('late', 5, 90)];
    const settings = { default_tokens_per_hour: 2, late_penalty_points_per_hour: 5 };
    // Without it, 5 points an hour makes the on-time 70 count.
    expect(await quizRow({ attempts, assignmentOver: DUE_20H_AGO, settings })).toMatchObject({
      score: 70,
      isLateOverride: false,
    });
    const waived = await quizRow({ attempts, assignmentOver: DUE_20H_AGO, settings, waived: true });
    expect(waived).toMatchObject({
      score: 90,
      numLateHours: 0,
      isLateOverride: true,
      suggestedExtensionHours: 0,
      extend: null,
    });
  });

  it('a late waiver does not waive taking the quiz: no attempt past the due date is still missing', async () => {
    const row = await quizRow({ assignmentOver: DUE_20H_AGO, waived: true });
    expect(row).toMatchObject({ missing: true, isLateOverride: true, extend: null });
    expect(await quizRow({ assignmentOver: DUE_20H_AGO })).toMatchObject({ missing: true });
  });

  it('a completed attempt is never missing, even an unscored one', async () => {
    const row = await quizRow({
      attempts: [finished('pending', 3, null)],
      assignmentOver: DUE_20H_AGO,
    });
    expect(row).toMatchObject({ status: 'SUBMITTED', missing: false, score: null });
  });

  it("offers Extend before the due date and after, at the quiz's price or the classroom's", async () => {
    expect(await quizRow()).toMatchObject({ tokensPerHour: 2, extend: OFFERED });
    expect(
      await quizRow({ attempts: [finished('late', 5, 90)], assignmentOver: DUE_20H_AGO })
    ).toMatchObject({ extend: OFFERED });
    expect(await quizRow({ assignmentOver: { tokens_per_hour: 4 } })).toMatchObject({
      tokensPerHour: 4,
      extend: OFFERED,
    });
  });

  it('does not offer Extend at a price of 0 or with no due date', async () => {
    expect(await quizRow({ assignmentOver: { tokens_per_hour: 0 } })).toMatchObject({
      tokensPerHour: 0,
      extend: null,
    });
    expect((await quizRow({ settings: null })).extend).toBeNull();
    expect((await quizRow({ assignmentOver: { student_deadline: null } })).extend).toBeNull();
  });

  it('hides Extend on a closed quiz the student never took, not on one finished or still running', async () => {
    const closedUntaken = await quizRow({
      assignmentOver: { student_deadline: at(-20), closes_at: at(-1) },
    });
    expect(closedUntaken).toMatchObject({ status: 'CLOSED', extend: null });

    // An attempt still running past the close date can still finish inside
    // the hours bought.
    const closedRunning = await quizRow({
      attempts: [attempt('run', 'quiz-a-q', 2, false, null)],
      assignmentOver: { student_deadline: at(-20), closes_at: at(-1) },
    });
    expect(closedRunning.extend).toEqual(OFFERED);

    const closedFinished = await quizRow({
      attempts: [finished('late', 5, 90)],
      assignmentOver: { student_deadline: at(-20), closes_at: at(-1) },
    });
    expect(closedFinished.extend).toEqual(OFFERED);
  });

  it('offers Extend only where the hours still change something', async () => {
    // Submitted on time, attempts left: a retake can still use the hours.
    expect(
      (await quizRow({ attempts: [finished('ok', -2, 80)], assignmentOver: DUE_20H_AGO })).extend
    ).toEqual(OFFERED);

    // Submitted on time with every attempt used: nothing left to buy for.
    const exhausted = await quizRow({
      attempts: [finished('ok', -2, 80)],
      quizOver: { max_attempts: 1 },
      assignmentOver: DUE_20H_AGO,
    });
    expect(exhausted).toMatchObject({ status: 'SUBMITTED', extend: null });

    // Submitted on time and closed: no attempt can start.
    expect(
      (
        await quizRow({
          attempts: [finished('ok', -2, 80)],
          assignmentOver: { student_deadline: at(-20), closes_at: at(-1) },
        })
      ).extend
    ).toBeNull();

    // A late completed attempt, even one that does not count, can be bought back.
    const lateRetake = await quizRow({
      attempts: [finished('ok', -2, 80), finished('late', 3, 60)],
      quizOver: { max_attempts: 2 },
      assignmentOver: DUE_20H_AGO,
    });
    expect(lateRetake).toMatchObject({ numLateHours: 0, extend: OFFERED });

    // A running attempt with no attempt left to start.
    const running = await quizRow({
      attempts: [attempt('run', 'quiz-a-q', 1, false, null)],
      quizOver: { max_attempts: 1 },
      assignmentOver: DUE_20H_AGO,
    });
    expect(running.extend).toEqual(OFFERED);

    // Not started, before or after the due date: a first attempt can start.
    expect((await quizRow()).extend).toEqual(OFFERED);
    expect((await quizRow({ assignmentOver: DUE_20H_AGO })).extend).toEqual(OFFERED);
  });

  it('suggests the hours that clear the lateness', async () => {
    // Missing 20 h past the due date (plus 3 bought): 17 h to now.
    expect((await quizRow({ assignmentOver: DUE_20H_AGO, hours: 3 })).suggestedExtensionHours).toBe(
      17
    );
    // Partial hours round up, as on an open repo row.
    expect(
      (
        await quizRow({
          assignmentOver: { student_deadline: new Date(NOW.getTime() - 90 * 60_000) },
        })
      ).suggestedExtensionHours
    ).toBe(2);
    // An attempt still running past the due date: the same.
    expect(
      (
        await quizRow({
          attempts: [attempt('run', 'quiz-a-q', 1, false, null)],
          assignmentOver: DUE_20H_AGO,
        })
      ).suggestedExtensionHours
    ).toBe(20);
    // Submitted late: the counting attempt's late hours.
    expect(
      (await quizRow({ attempts: [finished('late', 5, 90)], assignmentOver: DUE_20H_AGO }))
        .suggestedExtensionHours
    ).toBe(5);
    // Before the due date: nothing to clear.
    expect((await quizRow()).suggestedExtensionHours).toBe(0);
  });

  it('keeps the quiz rows when the price and penalty read fails, with no Extend', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.listForClassroom.mockResolvedValue([assignment('a-q', 'QUIZ')]);
    mocks.quizFindMany.mockResolvedValue([quiz('quiz-a-q')]);
    mocks.settingsFindUnique.mockRejectedValue(new Error('timeout'));

    const [row] = await list();
    expect(row).toMatchObject({ type: 'QUIZ', tokensPerHour: 0, extend: null });
  });

  it('gives a form row no late or extension fields', async () => {
    mocks.listForClassroom.mockResolvedValue([assignment('a-f', 'FORM')]);
    mocks.formFindMany.mockResolvedValue([form('form-a-f')]);
    const [row] = await list();
    expect(row).toMatchObject({
      numLateHours: 0,
      extensionHours: 0,
      missing: false,
      suggestedExtensionHours: 0,
      extend: null,
    });
  });
});

describe('listForStudent — FORM rows', () => {
  const formRow = async (
    formOver: Record<string, unknown> = {},
    submitted = false,
    assignmentOver: Record<string, unknown> = {}
  ) => {
    mocks.listForClassroom.mockResolvedValue([assignment('a-f', 'FORM', assignmentOver)]);
    mocks.formFindMany.mockResolvedValue([form('form-a-f', formOver)]);
    mocks.findSubmittedForUserByFormIds.mockResolvedValue(
      submitted ? [{ form_id: 'form-a-f', submitted_at: at(-1) }] : []
    );
    return (await list())[0];
  };

  it('is Not submitted, with Fill out, and links to the fill page', async () => {
    const row = await formRow();
    const href =
      'https://pages.test/intro-101/forms/slug-form-a-f?fromLabel=Assignments&fromUrl=https%3A%2F%2Fapp.test%2Fstudent%2Fintro-101%2Fassignments';

    expect(row).toMatchObject({
      type: 'FORM',
      status: 'NOT_SUBMITTED',
      done: false,
      href,
      external: true,
      externalSameTab: true,
      action: { kind: 'FILL_OUT', href },
    });
  });

  it('is Submitted once a response is submitted', async () => {
    const row = await formRow({}, true);

    expect(row).toMatchObject({ status: 'SUBMITTED', done: true, action: null });
    expect(mocks.findSubmittedForUserByFormIds).toHaveBeenCalledWith('stu-1', ['form-a-f']);
  });

  it('is Closed, with no Fill out, when the form is CLOSED', async () => {
    const row = await formRow({ status: 'CLOSED' });

    expect(row).toMatchObject({ status: 'CLOSED', done: true, action: null });
  });

  it('is Closed, with no Fill out, when the form is still OPEN past its close date', async () => {
    const row = await formRow({ status: 'OPEN', closes_at: at(-1) });

    expect(row).toMatchObject({ status: 'CLOSED', done: true, action: null });
  });

  it('stays Submitted after it closes', async () => {
    const row = await formRow({ status: 'CLOSED' }, true);

    expect(row).toMatchObject({ status: 'SUBMITTED', done: true });
  });

  it('keeps Fill out on a submitted form that takes several responses, while it is open', async () => {
    const href =
      'https://pages.test/intro-101/forms/slug-form-a-f?fromLabel=Assignments&fromUrl=https%3A%2F%2Fapp.test%2Fstudent%2Fintro-101%2Fassignments';
    expect(await formRow({ responses_per_person: 'MANY' }, true)).toMatchObject({
      status: 'SUBMITTED',
      done: true,
      action: { kind: 'FILL_OUT', href },
    });
    // Before the first response it is any other form.
    expect(await formRow({ responses_per_person: 'MANY' })).toMatchObject({
      status: 'NOT_SUBMITTED',
      action: { kind: 'FILL_OUT', href },
    });
    // Shut, it takes no next response.
    expect(await formRow({ responses_per_person: 'MANY', status: 'CLOSED' }, true)).toMatchObject({
      status: 'SUBMITTED',
      action: null,
    });
    expect(
      await formRow({ responses_per_person: 'MANY', status: 'OPEN', closes_at: at(-1) }, true)
    ).toMatchObject({ status: 'SUBMITTED', action: null });
    // One response, editable or not, is done once it is in.
    expect(await formRow({ responses_per_person: 'REPLACE' }, true)).toMatchObject({
      status: 'SUBMITTED',
      action: null,
    });
  });

  it('shows a PUBLIC form untracked, with no per-student status until it closes', async () => {
    // A public response records no student, so a "submitted" row there could
    // only be a guess; this one is ignored.
    expect(await formRow({ access: 'PUBLIC' }, true)).toMatchObject({
      status: null,
      tracked: false,
      done: false,
      action: null,
    });
    // Closed still reads Closed, and is still untracked: never counted.
    expect(await formRow({ access: 'PUBLIC', status: 'CLOSED' })).toMatchObject({
      status: 'CLOSED',
      tracked: false,
    });
  });

  it('tracks a CLASSROOM form, and every quiz and repo row', async () => {
    expect((await formRow()).tracked).toBe(true);
  });

  it("takes the assignment's due date, falling back to the form's close date", async () => {
    const closes = at(30);
    expect((await formRow({ closes_at: closes }, false, { student_deadline: null })).deadline).toBe(
      closes.toISOString()
    );
  });
});

describe('listForStudent — order', () => {
  it('lists current rows soonest due first, then done rows latest due first', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('cur-late', 'FORM', { student_deadline: at(48) }),
      assignment('cur-soon', 'FORM', { student_deadline: at(2) }),
      assignment('cur-none', 'FORM', { student_deadline: null }),
      assignment('done-old', 'FORM', { student_deadline: at(-72) }),
      assignment('done-new', 'FORM', { student_deadline: at(-2) }),
    ]);
    mocks.formFindMany.mockResolvedValue([
      form('form-cur-late'),
      form('form-cur-soon'),
      form('form-cur-none'),
      form('form-done-old', { status: 'CLOSED' }),
      form('form-done-new', { status: 'CLOSED' }),
    ]);

    const rows = await list();

    expect(rows.map(r => r.assignmentId)).toEqual([
      'cur-soon',
      'cur-late',
      'cur-none',
      'done-new',
      'done-old',
    ]);
  });
});

describe('upNext', () => {
  it('takes what is still owed, overdue first then by due, at most five, never a done or public row', async () => {
    mocks.listForClassroom.mockResolvedValue([
      assignment('overdue', 'QUIZ', { student_deadline: at(-5) }),
      assignment('soon', 'FORM', { student_deadline: at(3) }),
      assignment('later', 'FORM', { student_deadline: at(30) }),
      assignment('public', 'FORM', { student_deadline: at(1) }),
      assignment('closed', 'FORM', { student_deadline: at(2) }),
      assignment('done', 'QUIZ', { student_deadline: at(4) }),
      assignment('r-open', 'REPO', { student_deadline: at(5) }),
      assignment('undated', 'FORM', { student_deadline: null }),
      assignment('far', 'FORM', { student_deadline: at(300) }),
    ]);
    mocks.quizFindMany.mockResolvedValue([quiz('quiz-overdue'), quiz('quiz-done')]);
    mocks.findForUserByQuizIds.mockResolvedValue([attempt('d', 'quiz-done', 10, true, 90)]);
    mocks.formFindMany.mockResolvedValue([
      form('form-soon'),
      form('form-later'),
      form('form-public', { access: 'PUBLIC' }),
      form('form-closed', { status: 'CLOSED' }),
      form('form-undated'),
      form('form-far'),
    ]);
    mocks.findAllAssignmentsForStudent.mockResolvedValue([submission('ra-1', 'r-open')]);

    const rows = upNext(await list());

    expect(rows.map(r => r.assignmentId)).toEqual(['overdue', 'soon', 'r-open', 'later', 'far']);
    expect(
      upNext(await list(), 10)
        .map(r => r.assignmentId)
        .at(-1)
    ).toBe('undated');
  });
});

describe('linkedMaterials — the pages and decks linked to Up next rows', () => {
  beforeEach(() => {
    mocks.pageLinkFindMany.mockReset().mockResolvedValue([]);
    mocks.slideLinkFindMany.mockReset().mockResolvedValue([]);
  });

  it('reads published pages and decks of this classroom only, in their arranged order', async () => {
    await linkedMaterials('class-x', ['a-1', 'a-2']);

    const order = [{ order: 'asc' }, { created_at: 'asc' }, { id: 'asc' }];
    expect(mocks.pageLinkFindMany).toHaveBeenCalledWith({
      where: {
        assignment_id: { in: ['a-1', 'a-2'] },
        page: { is_draft: false, classroom_id: 'class-x' },
      },
      select: { assignment_id: true, page: { select: { id: true, title: true } } },
      orderBy: order,
    });
    expect(mocks.slideLinkFindMany).toHaveBeenCalledWith({
      where: {
        assignment_id: { in: ['a-1', 'a-2'] },
        slide: { is_draft: false, classroom_id: 'class-x' },
      },
      select: { assignment_id: true, slide: { select: { id: true, title: true } } },
      orderBy: order,
    });
  });

  it("scopes each read to the classroom it is asked for, never another's", async () => {
    await linkedMaterials('class-y', ['a-1']);

    for (const mock of [mocks.pageLinkFindMany, mocks.slideLinkFindMany]) {
      const { where } = mock.mock.calls[0][0] as {
        where: { page?: { classroom_id: string }; slide?: { classroom_id: string } };
      };
      expect((where.page ?? where.slide)?.classroom_id).toBe('class-y');
    }
  });

  it('groups them by assignment, pages before decks', async () => {
    mocks.pageLinkFindMany.mockResolvedValue([
      { assignment_id: 'a-1', page: { id: 'p-2', title: 'Setup guide' } },
      { assignment_id: 'a-2', page: { id: 'p-9', title: 'Rubric' } },
      { assignment_id: 'a-1', page: { id: 'p-1', title: 'Spec' } },
    ]);
    mocks.slideLinkFindMany.mockResolvedValue([
      { assignment_id: 'a-1', slide: { id: 's-1', title: 'Lecture 3' } },
    ]);

    const result = await linkedMaterials('class-x', ['a-1', 'a-2', 'a-3']);

    expect(result.get('a-1')).toEqual([
      { kind: 'PAGE', id: 'p-2', title: 'Setup guide' },
      { kind: 'PAGE', id: 'p-1', title: 'Spec' },
      { kind: 'SLIDE', id: 's-1', title: 'Lecture 3' },
    ]);
    expect(result.get('a-2')).toEqual([{ kind: 'PAGE', id: 'p-9', title: 'Rubric' }]);
    expect(result.has('a-3')).toBe(false);
  });

  it('reads nothing for no assignments', async () => {
    const result = await linkedMaterials('class-x', []);

    expect(result.size).toBe(0);
    expect(mocks.pageLinkFindMany).not.toHaveBeenCalled();
    expect(mocks.slideLinkFindMany).not.toHaveBeenCalled();
  });

  it('lists a page linked to the same assignment twice once', async () => {
    const link = { assignment_id: 'a-1', page: { id: 'p-1', title: 'Spec' } };
    mocks.pageLinkFindMany.mockResolvedValue([link, { ...link }]);

    const result = await linkedMaterials('class-x', ['a-1']);

    expect(result.get('a-1')).toEqual([{ kind: 'PAGE', id: 'p-1', title: 'Spec' }]);
  });
});

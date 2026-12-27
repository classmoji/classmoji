/**
 * Unit tests for the gradebook route — the loader's payload and the
 * letter-grade write.
 *
 * LOADER. Everything this loader returns is serialised into the page, and the
 * services behind it hand back whole `User` and `ClassroomMembership` rows. So
 * the loader projects each source down to the fields the table renders, and
 * these tests pin the resulting key set EXACTLY — the table's row type cannot
 * do it for them, and this surface is served to a TEACHER as well as an OWNER.
 * The contact pair is OWNER-only, matching the roster route it shares
 * `pickOwnerOnlyContactFields` with.
 *
 * ACTION. Authorization binds to the classroom in the URL, but `membership_id`
 * arrives in the JSON body. The write is therefore bound to
 * `{ id, classroom_id }` and only counts when it matched exactly one row, so it
 * cannot land outside the classroom the caller was authorized for. Same
 * property the sibling pages and quizzes actions hold.
 *
 * The body fields are also read as types rather than passed through, so a
 * malformed submission is refused instead of reaching the database.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sameObject } from '../../../__tests__/support/sameObject.ts';

/** The request the route under test was last called with. */
let routeRequest: Request;

const mocks = vi.hoisted(() => ({
  requireClassroomStaff: vi.fn(),
  requireClassroomAdmin: vi.fn(),
  updateSettings: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  addAuditLog: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  updateInClassroom: vi.fn(),
  findUserIdInClassroom: vi.fn(),
  findByClassroomId: vi.fn(),
  findEmojiMappings: vi.fn(),
  findByClassroomSlug: vi.fn(),
  listForClassroom: vi.fn(),
  findRepositoriesPerStudent: vi.fn(),
  getClassroomSettingsForServer: vi.fn(),
  findLetterGradeMappings: vi.fn(),
  quizzesVisibleOrThrow: vi.fn(),
  loadQuizGradeItems: vi.fn(),
  waivedByStudent: vi.fn(),
  findAttemptsByQuiz: vi.fn(),
  findGradingStrategies: vi.fn(),
  listResponsesByFormId: vi.fn(),
  submittedUserIdsByFormIds: vi.fn(),
  openForGradebook: vi.fn(),
  approvedForGradebook: vi.fn(),
  findTeamsByClassroomId: vi.fn(),
  requestImpersonator: vi.fn(),
  recordRefusal: vi.fn(),
  hasCourseLink: vi.fn(),
}));

vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMutationRefusal: async () => {},
  recordRefusal: (...a: unknown[]) => mocks.recordRefusal(...a),
}));

vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomStaff: (...a: unknown[]) => mocks.requireClassroomStaff(...a),
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));

vi.mock('~/utils/helpers', () => ({
  addAuditLog: (...a: unknown[]) => mocks.addAuditLog(...a),
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));

// The `~/` specifiers are resolved by these mock registrations (vitest.config
// declares no alias), so every one the route imports needs an entry. This one
// hands back the REAL module by its relative path — the field split is the
// thing under test here, so a stand-in would only pin the stand-in.
vi.mock(
  '~/utils/studentFields.server',
  async () => await import('../../../utils/studentFields.server.ts')
);

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomMembership: {
      updateInClassroom: (...a: unknown[]) => mocks.updateInClassroom(...a),
      findUserIdInClassroom: (...a: unknown[]) => mocks.findUserIdInClassroom(...a),
      findByClassroomId: (...a: unknown[]) => mocks.findByClassroomId(...a),
      isTestStudent: async () => false,
    },
    emojiMapping: {
      findByClassroomId: (...a: unknown[]) => mocks.findEmojiMappings(...a),
      findScaleByClassroomId: (...a: unknown[]) => mocks.findEmojiMappings(...a),
    },
    module: { findByClassroomSlug: (...a: unknown[]) => mocks.findByClassroomSlug(...a) },
    assignment: { listForClassroom: (...a: unknown[]) => mocks.listForClassroom(...a) },
    user: {
      findRepositoriesPerStudent: (...a: unknown[]) => mocks.findRepositoriesPerStudent(...a),
    },
    classroom: {
      getClassroomSettingsForServer: (...a: unknown[]) => mocks.getClassroomSettingsForServer(...a),
      updateSettings: (...a: unknown[]) => mocks.updateSettings(...a),
    },
    letterGradeMapping: {
      findByClassroomId: (...a: unknown[]) => mocks.findLetterGradeMappings(...a),
    },
    quizAttempt: { findByQuiz: (...a: unknown[]) => mocks.findAttemptsByQuiz(...a) },
    quiz: { findGradingStrategies: (...a: unknown[]) => mocks.findGradingStrategies(...a) },
    formResponse: {
      listByFormId: (...a: unknown[]) => mocks.listResponsesByFormId(...a),
      submittedUserIdsByFormIds: (...a: unknown[]) => mocks.submittedUserIdsByFormIds(...a),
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
      waivedByStudent: (...a: unknown[]) => mocks.waivedByStudent(...a),
    },
    regradeRequest: {
      openForGradebook: (...a: unknown[]) => mocks.openForGradebook(...a),
      approvedForGradebook: (...a: unknown[]) => mocks.approvedForGradebook(...a),
    },
    team: {
      findMemberIdsByClassroomId: (...a: unknown[]) => mocks.findTeamsByClassroomId(...a),
    },
    ltiGradebook: {
      hasCourseLink: (...a: unknown[]) => mocks.hasCourseLink(...a),
    },
  },
}));

// The loader and action are what is under test; the view layer only needs to
// be importable.
vi.mock('../GradesTable', () => ({ default: () => null }));
vi.mock('antd', () => ({ Skeleton: () => null }));
vi.mock('react-router', () => ({ Await: () => null, Outlet: () => null }));

const route = await import('../route.tsx');
const { expectAwaitsWrite } = await import('../../../__tests__/support/awaitedWrite.ts');

const CLASS_SLUG = 'intro-101';
const CLASSROOM = { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE' };
const OWN_MEMBERSHIP = 'membership-in-this-classroom';
const FOREIGN_MEMBERSHIP = 'membership-in-another-classroom';

/**
 * A student as `findRepositoriesPerStudent` returns it: the whole `User` row
 * plus the classroom's repos. Everything past `git_repos` is what must NOT
 * reach the browser.
 */
const STUDENT_ROW = {
  id: 'student-1',
  name: 'Ada Lovelace',
  login: 'ada',
  image: 'https://example.test/ada.png',
  git_repos: [{ id: 'repo-1', assignments: [] }],
  email: 'ada@school.test',
  school_id: 'F00123',
  role: 'user',
  banned: false,
  ban_reason: null,
  ban_expires_at: null,
  stripe_customer_id: 'cus_123',
};

/** A membership as `findByClassroomId` returns it: the row plus the user. */
const MEMBERSHIP_ROW = {
  id: OWN_MEMBERSHIP,
  user_id: 'student-1',
  classroom_id: 'class-1',
  role: 'STUDENT',
  comment: 'strong on recursion',
  letter_grade: 'A-',
  is_grader: false,
  user: STUDENT_ROW,
};

const CONTACT_FIELDS = ['email', 'school_id'] as const;

const SCALE = [
  { letter_grade: 'A', min_grade: 93 },
  { letter_grade: 'A-', min_grade: 90 },
  { letter_grade: 'B', min_grade: 80 },
];

const actionArgs = (body: unknown) =>
  ({
    params: { class: CLASS_SLUG },
    request: (routeRequest = new Request(`http://localhost/admin/${CLASS_SLUG}/grades`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })),
  }) as unknown as Parameters<typeof route.action>[0];

const loaderArgs = (prefix: 'admin' | 'teacher' = 'admin') =>
  ({
    params: { class: CLASS_SLUG },
    request: (routeRequest = new Request(`http://localhost/${prefix}/${CLASS_SLUG}/grades`)),
  }) as unknown as Parameters<typeof route.loader>[0];

/**
 * Resolve the loader's deferred payload into the positional array the
 * component destructures. The loader hands back one `Promise.all`, so the
 * order here is the order of `promises` in the route.
 */
const resolveLoader = async (prefix: 'admin' | 'teacher' = 'admin') => {
  const { allData } = await route.loader(loaderArgs(prefix));
  const [emojiMappings, repositories, students, settings, letterGradeMappings, memberships] =
    (await allData) as unknown[];
  return { emojiMappings, repositories, students, settings, letterGradeMappings, memberships };
};

function grantLoader(role: 'OWNER' | 'TEACHER') {
  mocks.requireClassroomStaff.mockResolvedValue({
    userId: `${role.toLowerCase()}-1`,
    classroom: CLASSROOM,
    membership: { id: 'm-1', role },
  });
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireClassroomStaff.mockResolvedValue({
    userId: 'teacher-1',
    classroom: CLASSROOM,
    membership: { id: 'm-1', role: 'TEACHER' },
  });
  mocks.updateInClassroom.mockResolvedValue(true);
  mocks.findUserIdInClassroom.mockResolvedValue('student-7');
  mocks.findRepositoriesPerStudent.mockResolvedValue([STUDENT_ROW]);
  mocks.findByClassroomId.mockResolvedValue([MEMBERSHIP_ROW]);
  mocks.findEmojiMappings.mockResolvedValue({});
  mocks.findByClassroomSlug.mockResolvedValue([]);
  mocks.listForClassroom.mockResolvedValue([]);
  mocks.getClassroomSettingsForServer.mockResolvedValue({
    late_penalty_points_per_hour: 2,
    show_grades_to_students: true,
    quizzes_enabled: true,
  });
  // The classroom's scale: an override must be one of these letters.
  mocks.findLetterGradeMappings.mockResolvedValue(SCALE);
  mocks.quizzesVisibleOrThrow.mockResolvedValue(true);
  mocks.loadQuizGradeItems.mockResolvedValue(new Map());
  mocks.waivedByStudent.mockResolvedValue(new Map());
  mocks.findAttemptsByQuiz.mockResolvedValue([]);
  mocks.findGradingStrategies.mockResolvedValue({});
  mocks.listResponsesByFormId.mockResolvedValue([]);
  mocks.submittedUserIdsByFormIds.mockResolvedValue(new Map());
  mocks.openForGradebook.mockResolvedValue({ submissions: {} });
  mocks.approvedForGradebook.mockResolvedValue({ submissions: {} });
  mocks.findTeamsByClassroomId.mockResolvedValue([]);
  mocks.hasCourseLink.mockResolvedValue(false);
});

// ─── Loader: exactly what leaves the server ──────────────────────────────────

describe('grades loader — the payload carries only what the table renders', () => {
  it.each([['OWNER'], ['TEACHER']] as const)('sends %s a closed student key set', async role => {
    grantLoader(role);

    const { students } = await resolveLoader();
    const student = (students as Record<string, unknown>[])[0];

    const expected = [
      'id',
      'name',
      'login',
      'avatar_url',
      'git_repos',
      'quiz_items',
      'quiz_waived_ids',
    ];
    if (role === 'OWNER') expected.push(...CONTACT_FIELDS);

    expect(Object.keys(student).sort()).toEqual(expected.sort());
  });

  it('links to Gradebook → LMS only for a class with a course link of its own', async () => {
    grantLoader('TEACHER');
    expect(await route.loader(loaderArgs())).toMatchObject({ hasCourseLink: false });
    mocks.hasCourseLink.mockResolvedValue(true);
    expect(await route.loader(loaderArgs())).toMatchObject({ hasCourseLink: true });
    for (const call of mocks.hasCourseLink.mock.calls) {
      expect(call).toEqual([CLASSROOM.id]);
    }
  });

  it('waits for its VIEW row before answering', async () => {
    grantLoader('TEACHER');
    await expectAwaitsWrite(mocks.addAuditLog, () => route.loader(loaderArgs()));
    expect(mocks.addAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'VIEW', resourceType: 'CLASS_GRADES_SCREEN' })
    );
  });

  it('drops the note about the viewer and marks their own row (staff who are also enrolled)', async () => {
    grantLoader('TEACHER');
    mocks.findByClassroomId.mockResolvedValue([
      MEMBERSHIP_ROW,
      { ...MEMBERSHIP_ROW, id: 'm-self', user_id: 'teacher-1', comment: 'about the teacher' },
    ]);

    const { memberships } = await resolveLoader();
    const [other, self] = memberships as Record<string, unknown>[];

    expect(other.comment).toBe('strong on recursion');
    expect(other).not.toHaveProperty('is_viewer');
    expect(self.comment).toBeNull();
    expect(self.letter_grade).toBeNull();
    expect(self.is_viewer).toBe(true);
    expect(JSON.stringify(memberships)).not.toContain('about the teacher');
  });

  it('pins the membership key set — id, user_id, letter_grade, comment', async () => {
    grantLoader('TEACHER');

    const { memberships } = await resolveLoader();
    const membership = (memberships as Record<string, unknown>[])[0];

    // Notably no nested `user`: the table joins these to students by `user_id`.
    // The note travels to OWNER and TEACHER alike: the two roles this page
    // and the student report admit.
    expect(Object.keys(membership).sort()).toEqual(
      ['comment', 'id', 'letter_grade', 'user_id'].sort()
    );
    expect(membership.comment).toBe('strong on recursion');
  });

  it('asks for the STUDENT memberships alone', async () => {
    // ClassroomMembership is unique on (classroom_id, user_id, role), so a
    // dual-role user holds several rows. The table joins by `user_id` with a
    // `find` — handed every role it could pick a teaching-staff row and send
    // that row's id back as the write target.
    grantLoader('OWNER');

    await resolveLoader();

    expect(mocks.findByClassroomId).toHaveBeenCalledWith('class-1', 'STUDENT');
  });

  it('maps the stored image onto avatar_url, which the thumbnail reads', async () => {
    grantLoader('OWNER');

    const { students } = await resolveLoader();

    expect((students as { avatar_url: string }[])[0].avatar_url).toBe(
      'https://example.test/ada.png'
    );
  });

  it('passes git_repos through untouched — the grade maths walks it', async () => {
    grantLoader('TEACHER');

    const { students } = await resolveLoader();

    expect((students as { git_repos: unknown }[])[0].git_repos).toEqual(STUDENT_ROW.git_repos);
  });

  it('narrows the settings row to the one field the table reads', async () => {
    grantLoader('OWNER');

    const { settings } = await resolveLoader();

    expect(settings).toEqual({ late_penalty_points_per_hour: 2 });
  });
});

describe('grades loader — the contact fields are OWNER-only', () => {
  it('sends an OWNER the contact pair', async () => {
    grantLoader('OWNER');

    const { students } = await resolveLoader();

    expect((students as Record<string, unknown>[])[0]).toMatchObject({
      email: 'ada@school.test',
      school_id: 'F00123',
    });
  });

  it.each([['admin'], ['teacher']] as const)(
    'omits them entirely for a TEACHER on the /%s prefix',
    async prefix => {
      grantLoader('TEACHER');

      const { students } = await resolveLoader(prefix);
      const student = (students as Record<string, unknown>[])[0];

      // The keys are ABSENT, not null: nothing to un-hide on the client.
      for (const field of CONTACT_FIELDS) {
        expect(field in student).toBe(false);
      }
    }
  );

  it.each([['OWNER'], ['TEACHER']] as const)(
    'never serialises the rest of the User row for %s',
    async role => {
      grantLoader(role);

      const resolved = await resolveLoader();
      const serialized = JSON.stringify(resolved);

      // The global better-auth role, ban state, billing id and the membership's
      // nested user all live on the rows the services return.
      expect(serialized).not.toContain('cus_123');
      expect(serialized).not.toContain('ban_reason');
      expect(serialized).not.toContain('ban_expires_at');
      expect(serialized).not.toContain('stripe_customer_id');
      if (role === 'TEACHER') {
        expect(serialized).not.toContain('ada@school.test');
        expect(serialized).not.toContain('ada@github.test');
        expect(serialized).not.toContain('F00123');
      }
    }
  );
});

// ─── Loader: quiz columns follow quiz visibility ─────────────────────────────

describe('grades loader — quiz columns appear only where quizzes are visible', () => {
  const ASSIGNMENT_ROWS = [
    { id: 'a-repo', title: 'Lab 1', type: 'REPO', repository_id: 'r-1', module: { title: 'W1' } },
    { id: 'a-quiz', title: 'Recursion', type: 'QUIZ', quiz_id: 'quiz-1', module: { title: 'W1' } },
    { id: 'a-form', title: 'Survey', type: 'FORM', form_id: 'form-1', module: { title: 'W1' } },
  ];

  /** The two trailing slots of the deferred payload: the columns and their activity. */
  const resolveColumns = async () => {
    const { allData } = await route.loader(loaderArgs());
    const resolved = (await allData) as unknown[];
    return {
      assignments: resolved[6] as Array<{ id: string; type: string }>,
      // Activity is always the last slot.
      activity: resolved[resolved.length - 1] as {
        quiz: Record<string, unknown>;
        form: Record<string, unknown>;
      },
    };
  };

  /** An attempt row as `findByQuiz` returns it: newest first; `score` is never written. */
  const attempt = (
    id: string,
    userId: string,
    startedAt: string,
    completedAt: string | null,
    pct: number | null,
    adjustedEmoji: string | null = null
  ) => ({
    id,
    user_id: userId,
    started_at: new Date(startedAt),
    completed_at: completedAt ? new Date(completedAt) : null,
    partial_credit_percentage: pct,
    adjusted_emoji: adjustedEmoji,
    score: null,
  });

  beforeEach(() => {
    // The numeric scale: a grade reads as its score-N badge.
    mocks.findEmojiMappings.mockResolvedValue(
      Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`score-${i * 10}`, i * 10]))
    );
    mocks.listForClassroom.mockResolvedValue(ASSIGNMENT_ROWS);
    mocks.findGradingStrategies.mockResolvedValue({ 'quiz-1': 'HIGHEST' });
    mocks.findAttemptsByQuiz.mockResolvedValue([
      attempt('at-1', 'student-1', '2026-09-01T10:00:00Z', '2026-09-01T10:30:00Z', 90),
    ]);
  });

  it('keeps the quiz column and its attempt grades (emoji, no number) when quizzes are visible', async () => {
    const { assignments, activity } = await resolveColumns();

    expect(assignments.map(a => a.id)).toEqual(['a-repo', 'a-quiz', 'a-form']);
    expect(mocks.findAttemptsByQuiz).toHaveBeenCalledWith('quiz-1');
    expect(mocks.findGradingStrategies).toHaveBeenCalledWith(['quiz-1']);
    expect(activity.quiz['a-quiz']).toEqual({
      'student-1': { completed: true, scored: true, emoji: 'score-90', orphaned: false },
    });
    expect(mocks.quizzesVisibleOrThrow).toHaveBeenCalledWith('class-1');
  });

  it('scores from partial_credit_percentage under the quiz grading strategy', async () => {
    mocks.findGradingStrategies.mockResolvedValue({ 'quiz-1': 'MOST_RECENT' });
    mocks.findAttemptsByQuiz.mockResolvedValue([
      attempt('at-2', 'student-1', '2026-09-02T10:00:00Z', '2026-09-02T10:30:00Z', 40),
      attempt('at-1', 'student-1', '2026-09-01T10:00:00Z', '2026-09-01T10:30:00Z', 90),
      attempt('at-3', 'student-2', '2026-09-01T10:00:00Z', '2026-09-01T10:30:00Z', 0),
    ]);

    const { activity } = await resolveColumns();

    expect(activity.quiz['a-quiz']).toEqual({
      'student-1': { completed: true, scored: true, emoji: 'score-40', orphaned: false },
      // A 0 is a score, not "Completed".
      'student-2': { completed: true, scored: true, emoji: 'score-0', orphaned: false },
    });
  });

  it('reads a staff adjustment through the scale, and it can become the counting attempt', async () => {
    mocks.findAttemptsByQuiz.mockResolvedValue([
      attempt('at-2', 'student-1', '2026-09-02T10:00:00Z', '2026-09-02T10:30:00Z', 70),
      // The AI gave 40; staff adjusted it to the 100 badge, so it is the HIGHEST.
      attempt('at-1', 'student-1', '2026-09-01T10:00:00Z', '2026-09-01T10:30:00Z', 40, 'score-100'),
    ]);

    const { activity } = await resolveColumns();

    expect(activity.quiz['a-quiz']).toEqual({
      'student-1': { completed: true, scored: true, emoji: 'score-100', orphaned: false },
    });
  });

  it('does not let a running retake hide a finished attempt', async () => {
    mocks.findAttemptsByQuiz.mockResolvedValue([
      // Newest first: the retake is the row the old code took.
      attempt('retake', 'student-1', '2026-09-05T10:00:00Z', null, null),
      attempt('at-1', 'student-1', '2026-09-01T10:00:00Z', '2026-09-01T10:30:00Z', 90),
      attempt('only-running', 'student-2', '2026-09-05T10:00:00Z', null, null),
    ]);

    const { activity } = await resolveColumns();

    expect(activity.quiz['a-quiz']).toEqual({
      'student-1': { completed: true, scored: true, emoji: 'score-90', orphaned: false },
      'student-2': { completed: false, scored: false, emoji: null, orphaned: false },
    });
  });

  it('drops the quiz column and never reads its attempts when quizzes are hidden', async () => {
    mocks.quizzesVisibleOrThrow.mockResolvedValue(false);

    const { assignments, activity } = await resolveColumns();

    expect(assignments.map(a => a.id)).toEqual(['a-repo', 'a-form']);
    expect(activity.quiz).toEqual({});
    expect(mocks.findAttemptsByQuiz).not.toHaveBeenCalled();
    expect(mocks.findGradingStrategies).not.toHaveBeenCalled();
    // Form activity is unaffected.
    expect(mocks.submittedUserIdsByFormIds).toHaveBeenCalledWith(['form-1']);
  });

  it('marks the students who submitted each form from one grouped read, never the answers', async () => {
    mocks.listForClassroom.mockResolvedValue([
      ...ASSIGNMENT_ROWS,
      { id: 'a-form-2', title: 'Exit', type: 'FORM', form_id: 'form-2', module: { title: 'W2' } },
    ]);
    mocks.submittedUserIdsByFormIds.mockResolvedValue(
      new Map([['form-1', new Set(['student-1', 'student-2'])]])
    );

    const { activity } = await resolveColumns();

    expect(activity.form).toEqual({
      'a-form': { 'student-1': { submitted: true }, 'student-2': { submitted: true } },
      'a-form-2': {},
    });
    // Once, for every form column, with the form ids of this classroom's assignments.
    expect(mocks.submittedUserIdsByFormIds).toHaveBeenCalledTimes(1);
    expect(mocks.submittedUserIdsByFormIds).toHaveBeenCalledWith(['form-1', 'form-2']);
    expect(mocks.listResponsesByFormId).not.toHaveBeenCalled();
  });
});

// ─── Loader: quiz grade items for the totals ─────────────────────────────────

describe('grades loader — quiz grade items join the totals', () => {
  const ITEM = {
    assignment_id: 'a-quiz',
    module_id: 'mod-1',
    weight: 10,
    is_extra_credit: false,
    grade: 72,
    raw_grade: 80,
    counts_as_zero: false,
    late_hours: 4,
    counting_raw_percentage: 80,
    // The cell's "adjusted" chip (D8), and the emoji staff picked.
    counting_adjusted: true,
    counting_adjusted_emoji: 'score-80',
    counting_orphaned: false,
    late_waived: false,
  };

  const resolveAll = async () => {
    const { allData } = await route.loader(loaderArgs());
    const resolved = (await allData) as unknown[];
    return {
      students: resolved[2] as Array<Record<string, unknown> & { quiz_items: unknown[] }>,
      assignments: resolved[6] as Array<{ id: string; type: string }>,
    };
  };

  beforeEach(() => {
    mocks.listForClassroom.mockResolvedValue([
      {
        id: 'a-quiz',
        title: 'Recursion',
        type: 'QUIZ',
        quiz_id: 'quiz-1',
        module: { title: 'W1' },
      },
    ]);
  });

  it('loads the items once for the whole roster with the same visibility as the columns', async () => {
    await resolveAll();

    expect(mocks.quizzesVisibleOrThrow).toHaveBeenCalledExactlyOnceWith('class-1');
    // The viewer is passed: their own unreleased hand-in grades are withheld.
    expect(mocks.loadQuizGradeItems).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'class-1',
      quizzesVisible: true,
      viewerId: 'teacher-1',
    });
  });

  it("puts each student's items on their row, projected to the item fields", async () => {
    mocks.loadQuizGradeItems.mockResolvedValue(
      new Map([['student-1', [{ ...ITEM, attempt_id: 'at-1', user_id: 'student-1' }]]])
    );

    const { students } = await resolveAll();

    expect(students[0].quiz_items).toEqual([ITEM]);
    expect(Object.keys(students[0].quiz_items[0] as object).sort()).toEqual(
      Object.keys(ITEM).sort()
    );
  });

  it('sends each quiz column\'s release date, for its "Opens" cells', async () => {
    const opens = new Date('2099-05-04T12:00:00Z');
    mocks.listForClassroom.mockResolvedValue([
      {
        id: 'a-quiz',
        title: 'Recursion',
        type: 'QUIZ',
        quiz_id: 'quiz-1',
        release_at: opens,
        module: { title: 'W1' },
      },
    ]);

    const { assignments } = await resolveAll();

    expect(assignments[0]).toMatchObject({ id: 'a-quiz', release_at: opens });
  });

  it("loads the roster's quiz late waivers in this classroom, onto each row (#813)", async () => {
    mocks.waivedByStudent.mockResolvedValue(new Map([['student-1', new Set(['a-quiz'])]]));

    const { students } = await resolveAll();

    expect(mocks.waivedByStudent).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'class-1',
      studentIds: ['student-1'],
      assignmentIds: ['a-quiz'],
    });
    expect(students[0].quiz_waived_ids).toEqual(['a-quiz']);
  });

  it('gives a student with no item an empty list', async () => {
    mocks.loadQuizGradeItems.mockResolvedValue(new Map([['someone-else', [ITEM]]]));

    const { students } = await resolveAll();

    expect(students[0].quiz_items).toEqual([]);
  });

  it('asks for no items and shows no quiz column when quizzes are hidden', async () => {
    mocks.quizzesVisibleOrThrow.mockResolvedValue(false);

    const { students, assignments } = await resolveAll();

    expect(assignments).toEqual([]);
    expect(mocks.loadQuizGradeItems).toHaveBeenCalledWith({
      classroomId: 'class-1',
      quizzesVisible: false,
      viewerId: 'teacher-1',
    });
    expect(students[0].quiz_items).toEqual([]);
    // No waiver is read where quizzes are hidden.
    expect(mocks.waivedByStudent).not.toHaveBeenCalled();
    expect(students[0].quiz_waived_ids).toEqual([]);
  });

  it('errors instead of dropping quizzes when the visibility lookup fails', async () => {
    mocks.quizzesVisibleOrThrow.mockRejectedValue(new Error('lookup failed'));

    const { allData } = await route.loader(loaderArgs());

    await expect(allData).rejects.toThrow('lookup failed');
    expect(mocks.loadQuizGradeItems).not.toHaveBeenCalled();
  });
});

// ─── Action: the audit row ───────────────────────────────────────────────────

describe('grades action — the letter-grade write is audited', () => {
  it('records the write against the student it landed on, by user id', async () => {
    await route.action(actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: 'A-' }));

    // The student is read bound to the authorized classroom, like the write.
    expect(mocks.findUserIdInClassroom).toHaveBeenCalledExactlyOnceWith(OWN_MEMBERSHIP, 'class-1');
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledExactlyOnceWith({
      request: sameObject(routeRequest),
      classroomId: 'class-1',
      userId: 'teacher-1',
      role: 'TEACHER',
      action: 'UPDATE',
      resourceType: 'GRADES',
      resourceId: 'student-7',
      metadata: {
        tool: 'web:grades.update_letter_grade',
        membership_id: OWN_MEMBERSHIP,
        letter_grade: 'A-',
      },
    });
  });

  it('records a cleared grade as cleared', async () => {
    await route.action(actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: '' }));

    expect(mocks.addClassroomAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ letter_grade: null }) })
    );
  });

  it('writes no row when the write did not land', async () => {
    // A row naming this classroom must describe a change that happened in it.
    mocks.updateInClassroom.mockResolvedValue(false);

    await route.action(actionArgs({ membership_id: FOREIGN_MEMBERSHIP, letter_grade: 'A' }));

    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('writes no row when the body was refused', async () => {
    await route.action(actionArgs({ letter_grade: 'A' }));

    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });
});

describe('grades action — writes stay inside the authorized classroom', () => {
  it('binds the letter-grade write to the classroom that was authorized', async () => {
    const result = await route.action(
      actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: 'A-' })
    );

    expect(result).toEqual({ success: true });
    expect(mocks.updateInClassroom).toHaveBeenCalledExactlyOnceWith(
      OWN_MEMBERSHIP,
      'class-1',
      { letter_grade: 'A-' },
      // Only a STUDENT row of this classroom: the gradebook's memberships.
      { role: 'STUDENT' }
    );
  });

  it('refuses a membership that belongs to another classroom', async () => {
    mocks.updateInClassroom.mockResolvedValue(false);

    const result = await route.action(
      actionArgs({ membership_id: FOREIGN_MEMBERSHIP, letter_grade: 'A' })
    );

    expect(result).toEqual({ error: 'Student not found.' });
    // The classroom went into the query, so the refusal came from the write
    // itself rather than from a separate check that could drift out of step.
    expect(mocks.updateInClassroom).toHaveBeenCalledWith(
      FOREIGN_MEMBERSHIP,
      'class-1',
      { letter_grade: 'A' },
      { role: 'STUDENT' }
    );
  });

  it('does not write when the authorization gate throws', async () => {
    mocks.requireClassroomStaff.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    await expect(
      route.action(actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: 'A' }))
    ).rejects.toBeInstanceOf(Response);
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it('asks for OWNER or TEACHER, and no other role', async () => {
    await route.action(actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: 'B' }));

    // requireClassroomStaff is ['OWNER', 'TEACHER'] — assistants no longer
    // reach this surface.
    expect(mocks.requireClassroomStaff).toHaveBeenCalledWith(
      expect.anything(),
      CLASS_SLUG,
      expect.objectContaining({ resourceType: 'GRADES' })
    );
  });
});

describe('grades action — body validation', () => {
  it('clears the grade when an empty value is submitted', async () => {
    await route.action(actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: '' }));

    expect(mocks.updateInClassroom).toHaveBeenCalledWith(
      OWN_MEMBERSHIP,
      'class-1',
      { letter_grade: null },
      { role: 'STUDENT' }
    );
  });

  it('refuses a missing membership id rather than writing with it', async () => {
    const result = await route.action(actionArgs({ letter_grade: 'A' }));

    expect(result).toEqual({ error: 'Invalid request.' });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it('refuses a membership id that is not a string', async () => {
    const result = await route.action(
      actionArgs({ membership_id: { id: 'x' }, letter_grade: 'A' })
    );

    expect(result).toEqual({ error: 'Invalid request.' });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it('refuses a letter grade that is not a string', async () => {
    const result = await route.action(
      actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: { $ne: null } })
    );

    expect(result).toEqual({ error: 'Invalid request.' });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it("refuses a letter that is not on the classroom's scale", async () => {
    const result = await route.action(
      actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: 'Z' })
    );

    expect(result).toEqual({ error: 'That letter is not on this classroom’s scale.' });
    expect(mocks.findLetterGradeMappings).toHaveBeenCalledWith('class-1');
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('matches the letter exactly, not by case', async () => {
    const result = await route.action(
      actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: 'a' })
    );

    expect(result).toEqual({ error: 'That letter is not on this classroom’s scale.' });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it('refuses every letter where the classroom has no scale, but still clears', async () => {
    mocks.findLetterGradeMappings.mockResolvedValue([]);

    expect(
      await route.action(actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: 'A' }))
    ).toEqual({ error: 'That letter is not on this classroom’s scale.' });
    expect(
      await route.action(actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: '' }))
    ).toEqual({ success: true });
  });
});

// ─── Action: the private staff note ──────────────────────────────────────────

describe('grades action — nobody sets their own letter or note', () => {
  it.each([
    ['the letter', { membership_id: OWN_MEMBERSHIP, letter_grade: 'A' }],
    ['the note', { intent: 'update-comment', membership_id: OWN_MEMBERSHIP, comment: 'x' }],
  ])('refuses %s on the caller’s own student row, and records it', async (_label, body) => {
    // A teacher who is also enrolled here: the row names the caller.
    mocks.findUserIdInClassroom.mockResolvedValue('teacher-1');

    const result = await route.action(actionArgs(body));

    expect(result).toEqual({ error: 'You cannot set your own letter or note.' });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
    expect(mocks.recordRefusal).toHaveBeenCalledExactlyOnceWith(
      sameObject(routeRequest),
      { userId: 'teacher-1', classroom: CLASSROOM, role: 'TEACHER' },
      { tool: 'web:admin.grades', reason: 'self' }
    );
  });

  it("still writes another student's row", async () => {
    const result = await route.action(
      actionArgs({ membership_id: OWN_MEMBERSHIP, letter_grade: 'A' })
    );
    expect(result).toEqual({ success: true });
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });
});

describe('grades action — the staff note (update-comment)', () => {
  const noteArgs = (body: Record<string, unknown>) =>
    actionArgs({ intent: 'update-comment', ...body });

  it('writes the note to a STUDENT row of the authorized classroom only', async () => {
    const result = await route.action(
      noteArgs({ membership_id: OWN_MEMBERSHIP, comment: 'asked for an extension' })
    );

    expect(result).toEqual({ success: true, intent: 'update-comment' });
    expect(mocks.updateInClassroom).toHaveBeenCalledExactlyOnceWith(
      OWN_MEMBERSHIP,
      'class-1',
      { comment: 'asked for an extension' },
      { role: 'STUDENT' }
    );
    // Never the letter: the note intent writes one field.
    expect(mocks.findLetterGradeMappings).not.toHaveBeenCalled();
  });

  it('records who changed it, on the student by user id, and never the text', async () => {
    await route.action(noteArgs({ membership_id: OWN_MEMBERSHIP, comment: 'private words' }));

    expect(mocks.findUserIdInClassroom).toHaveBeenCalledExactlyOnceWith(OWN_MEMBERSHIP, 'class-1');
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledExactlyOnceWith({
      request: sameObject(routeRequest),
      classroomId: 'class-1',
      userId: 'teacher-1',
      role: 'TEACHER',
      action: 'UPDATE',
      resourceType: 'GRADES',
      resourceId: 'student-7',
      metadata: {
        tool: 'web:grades.update_comment',
        membership_id: OWN_MEMBERSHIP,
        cleared: false,
      },
    });
    expect(JSON.stringify(mocks.addClassroomAuditLog.mock.calls)).not.toContain('private words');
  });

  it('clears the note with an empty string, recorded as cleared', async () => {
    await route.action(noteArgs({ membership_id: OWN_MEMBERSHIP, comment: '' }));

    expect(mocks.updateInClassroom).toHaveBeenCalledWith(
      OWN_MEMBERSHIP,
      'class-1',
      { comment: '' },
      { role: 'STUDENT' }
    );
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ cleared: true }) })
    );
  });

  it("refuses another classroom's membership (or a staff row) and writes no row", async () => {
    // The write is bound to {id, classroom, STUDENT}: a membership of
    // classroom Y, or a teacher's own row of X, matches nothing.
    mocks.updateInClassroom.mockResolvedValue(false);

    const result = await route.action(
      noteArgs({ membership_id: FOREIGN_MEMBERSHIP, comment: 'x' })
    );

    expect(result).toEqual({ error: 'Student not found.' });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    ['no membership id', { comment: 'x' }],
    ['a membership id that is not a string', { membership_id: { id: 'x' }, comment: 'x' }],
    ['no note', { membership_id: OWN_MEMBERSHIP }],
    ['a note that is not a string', { membership_id: OWN_MEMBERSHIP, comment: { $set: 1 } }],
  ])('refuses %s before writing', async (_label, body) => {
    const result = await route.action(noteArgs(body));

    expect(result).toEqual({ error: 'Invalid request.' });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('refuses a note over the length bound before writing', async () => {
    const result = await route.action(
      noteArgs({ membership_id: OWN_MEMBERSHIP, comment: 'x'.repeat(10_001) })
    );
    expect(result).toEqual({ error: 'A note can be at most 10,000 characters.' });
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it('runs behind the gradebook gate and the mutation rule', async () => {
    mocks.assertClassroomMutationAllowed.mockImplementation(() => {
      throw new Response('Read-only', { status: 403 });
    });

    await expect(
      route.action(noteArgs({ membership_id: OWN_MEMBERSHIP, comment: 'x' }))
    ).rejects.toBeInstanceOf(Response);
    expect(mocks.requireClassroomStaff).toHaveBeenCalledWith(
      expect.anything(),
      CLASS_SLUG,
      expect.objectContaining({ resourceType: 'GRADES' })
    );
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });
});

// ─── Final grades: release and hide, OWNER only ──────────────────────────────

describe('grades loader — final-grade release state', () => {
  it.each([
    ['OWNER', true],
    ['TEACHER', false],
  ] as const)('tells a %s whether they may release (%s)', async (role, canRelease) => {
    grantLoader(role);

    const data = await route.loader(loaderArgs());

    expect(data.canReleaseFinalGrades).toBe(canRelease);
    expect(data.finalGradesReleased).toBe(false);
  });

  it('reports released final grades from the classroom settings', async () => {
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'teacher-1',
      classroom: { ...CLASSROOM, settings: { final_grades_released: true } },
      membership: { id: 'm-1', role: 'TEACHER' },
    });

    const data = await route.loader(loaderArgs());

    expect(data.finalGradesReleased).toBe(true);
    expect(data.canReleaseFinalGrades).toBe(false);
  });
});

describe('grades action — releasing final grades', () => {
  const RELEASE = { intent: 'set-final-grades-released', final_grades_released: true };
  const HIDE = { intent: 'set-final-grades-released', final_grades_released: false };

  const grantOwner = () => {
    const owner = {
      userId: 'owner-1',
      classroom: CLASSROOM,
      membership: { id: 'm-owner', role: 'OWNER' },
    };
    mocks.requireClassroomStaff.mockResolvedValue(owner);
    mocks.requireClassroomAdmin.mockResolvedValue(owner);
  };

  const releaseActor = (tool: string, impersonatedBy: string | null = null) => ({
    userId: 'owner-1',
    role: 'OWNER',
    tool,
    impersonatedBy,
  });

  it('lets the owner release them, for the whole class, recorded by the settings service', async () => {
    grantOwner();
    mocks.requestImpersonator.mockResolvedValue(null);

    const result = await route.action(actionArgs(RELEASE));

    expect(result).toEqual({ success: true, final_grades_released: true });
    expect(mocks.requireClassroomAdmin).toHaveBeenCalledWith(
      expect.anything(),
      CLASS_SLUG,
      expect.objectContaining({ resourceType: 'GRADES', action: 'release_final_grades' })
    );
    // The GRADES row this intent always wrote, now written by the service.
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith(
      'class-1',
      { final_grades_released: true },
      releaseActor('web:grades.release_final_grades'),
      { resourceType: 'GRADES', topLevelFields: ['final_grades_released'] }
    );
    expect(mocks.requestImpersonator).toHaveBeenCalledWith(sameObject(routeRequest));
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
    // No letter grade is touched.
    expect(mocks.updateInClassroom).not.toHaveBeenCalled();
  });

  it('lets the owner hide them again, under View as too, recorded the same way', async () => {
    grantOwner();
    mocks.requestImpersonator.mockResolvedValue('admin-1');

    const result = await route.action(actionArgs(HIDE));

    expect(result).toEqual({ success: true, final_grades_released: false });
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith(
      'class-1',
      { final_grades_released: false },
      releaseActor('web:grades.hide_final_grades', 'admin-1'),
      { resourceType: 'GRADES', topLevelFields: ['final_grades_released'] }
    );
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it.each([['TEACHER'], ['ASSISTANT']])('refuses a %s: nothing written or audited', async role => {
    mocks.requireClassroomStaff.mockResolvedValue({
      userId: 'staff-1',
      classroom: CLASSROOM,
      membership: { id: 'm-1', role },
    });
    mocks.requireClassroomAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    await expect(route.action(actionArgs(RELEASE))).rejects.toBeInstanceOf(Response);
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('refuses an assistant at the gradebook gate before the owner gate', async () => {
    // requireClassroomStaff admits OWNER and TEACHER only.
    mocks.requireClassroomStaff.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    await expect(route.action(actionArgs(RELEASE))).rejects.toBeInstanceOf(Response);
    expect(mocks.requireClassroomAdmin).not.toHaveBeenCalled();
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it.each([['true'], [1], [null], [undefined]])(
    'refuses a value that is not a boolean (%s)',
    async value => {
      grantOwner();

      const result = await route.action(
        actionArgs({ intent: 'set-final-grades-released', final_grades_released: value })
      );

      expect(result).toEqual({ error: 'Invalid request.' });
      expect(mocks.updateSettings).not.toHaveBeenCalled();
      expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
    }
  );
});

// ─── Loader: open regrade requests and teams ─────────────────────────────────

describe('grades loader — open regrade requests and teams', () => {
  /** The payload slots after the columns: open requests, approved requests, teams, then activity. */
  const resolveExtras = async () => {
    const { allData } = await route.loader(loaderArgs());
    const resolved = (await allData) as unknown[];
    return {
      assignments: resolved[6] as Array<Record<string, unknown>>,
      openRegrades: resolved[7] as { submissions: Record<string, string> },
      approvedRegrades: resolved[8] as { submissions: Record<string, string> },
      teams: resolved[9] as Array<Record<string, unknown>>,
    };
  };

  it('reads open repo-assignment requests for the gated classroom', async () => {
    mocks.openForGradebook.mockResolvedValue({ submissions: { 'sub-1': 'req-1' } });

    const { openRegrades } = await resolveExtras();

    expect(mocks.openForGradebook).toHaveBeenCalledWith('class-1');
    expect(openRegrades).toEqual({ submissions: { 'sub-1': 'req-1' } });
  });

  it('reads resolved-and-accepted repo-assignment requests for the gated classroom', async () => {
    mocks.approvedForGradebook.mockResolvedValue({ submissions: { 'sub-2': 'req-2' } });

    const { approvedRegrades } = await resolveExtras();

    expect(mocks.approvedForGradebook).toHaveBeenCalledWith('class-1');
    expect(approvedRegrades).toEqual({ submissions: { 'sub-2': 'req-2' } });
  });

  it('sends each team with its rostered members only, and drops teams without one', async () => {
    mocks.findTeamsByClassroomId.mockResolvedValue([
      // student-1 is on the roster; staff-9 is a team member but not a student.
      { id: 'team-1', name: 'Rockets', member_ids: ['student-1', 'staff-9'] },
      { id: 'team-2', name: 'Staff only', member_ids: ['staff-9'] },
      { id: 'team-3', name: 'Empty', member_ids: [] },
    ]);

    const { teams } = await resolveExtras();

    expect(mocks.findTeamsByClassroomId).toHaveBeenCalledWith('class-1');
    expect(teams).toEqual([{ id: 'team-1', name: 'Rockets', member_ids: ['student-1'] }]);
  });

  it("adds each column's repository type, for the Teams view's columns", async () => {
    mocks.listForClassroom.mockResolvedValue([
      {
        id: 'a-group',
        title: 'Project',
        type: 'REPO',
        repository_id: 'r-1',
        repository: { id: 'r-1', type: 'GROUP' },
        module: { title: 'W1' },
      },
      { id: 'a-quiz', title: 'Quiz', type: 'QUIZ', quiz_id: 'q-1', module: { title: 'W1' } },
    ]);

    const { assignments } = await resolveExtras();

    expect(assignments.map(a => [a.id, a.repository_type])).toEqual([
      ['a-group', 'GROUP'],
      ['a-quiz', null],
    ]);
  });
});

// ─── shouldRevalidate: the submission panel never reloads the gradebook ──────

describe('grades shouldRevalidate', () => {
  const args = (from: string, to: string, extra: Record<string, unknown> = {}) =>
    ({
      currentUrl: new URL(`http://localhost${from}`),
      nextUrl: new URL(`http://localhost${to}`),
      defaultShouldRevalidate: true,
      ...extra,
    }) as unknown as Parameters<typeof route.shouldRevalidate>[0];

  it.each([
    ['opening the panel', '/admin/c/grades', '/admin/c/grades/submissions/s1'],
    ['walking to the next', '/admin/c/grades/submissions/s1', '/admin/c/grades/submissions/s2'],
    ['closing it', '/teacher/c/grades/submissions/s1?q=x', '/teacher/c/grades?q=x'],
  ])('skips the loader when %s', (_, from, to) => {
    expect(route.shouldRevalidate(args(from, to))).toBe(false);
  });

  it.each([
    [
      'a submission (grade, regrade)',
      '/admin/c/grades/submissions/s1',
      '/admin/c/grades/submissions/s1',
      { formMethod: 'POST' },
    ],
    [
      'a revalidation of the same URL',
      '/admin/c/grades/submissions/s1',
      '/admin/c/grades/submissions/s1',
      {},
    ],
    ['changed search params', '/admin/c/grades', '/admin/c/grades/submissions/s1?x=1', {}],
    ['another classroom', '/admin/c/grades', '/admin/d/grades/submissions/s1', {}],
    ['leaving the gradebook', '/admin/c/grades', '/admin/c/students', {}],
  ])('keeps the default on %s', (_, from, to, extra) => {
    expect(route.shouldRevalidate(args(from, to, extra))).toBe(true);
  });

  it('skips the loader after a feedback save (the gradebook shows none)', () => {
    const panel = '/admin/c/grades/submissions/s1';
    expect(
      route.shouldRevalidate(
        args(panel, panel, {
          formMethod: 'POST',
          formAction: '/api/gitRepoAssignment/c?action=saveFeedback',
        })
      )
    ).toBe(false);
  });

  it('still reloads after a grade from the same API', () => {
    const panel = '/admin/c/grades/submissions/s1';
    expect(
      route.shouldRevalidate(
        args(panel, panel, {
          formMethod: 'POST',
          formAction: '/api/gitRepoAssignment/c?action=addGrade',
        })
      )
    ).toBe(true);
  });
});

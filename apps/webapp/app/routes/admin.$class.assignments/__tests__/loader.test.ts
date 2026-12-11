import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The owner Assignments loader: the classroom-wide counterpart to the
// student page's loader (studentCoursework.listForStudent), fed instead by
// assignment.listForClassroom (draft and published alike) since there is no
// one student's submission, grade or balance to show. What is pinned here:
// the Draft/Scheduled/Published lifecycle split (openToStudents plus
// is_published), the past-deadline -> CLOSED status (and done bucketing) the
// repurposed "Closed" tab reads, whether THIS ASSIGNMENT's grades are
// released (never a student's), quiz filtering, and materials attached to
// open rows (published, whether or not now closed) only.
const listForClassroomMock = vi.fn();
const linkedMaterialsMock = vi.fn();
const requireClassroomStaffMock = vi.fn();
const loadQuizzesVisibleMock = vi.fn();
const findModulesByClassroomSlugMock = vi.fn();
const findRepositoriesByClassroomIdMock = vi.fn();
const getCandidateContentMock = vi.fn();
const findTagsByClassroomIdMock = vi.fn();

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    assignment: {
      listForClassroom: (...a: unknown[]) => listForClassroomMock(...a),
    },
    studentCoursework: {
      linkedMaterials: (...a: unknown[]) => linkedMaterialsMock(...a),
    },
    // Read only for the "New assignment" drawer's module/repo/form/tag
    // pickers; the loader-shape assertions below don't exercise them.
    module: {
      findByClassroomSlug: (...a: unknown[]) => findModulesByClassroomSlugMock(...a),
      getCandidateContent: (...a: unknown[]) => getCandidateContentMock(...a),
    },
    repository: {
      findByClassroomId: (...a: unknown[]) => findRepositoriesByClassroomIdMock(...a),
    },
    organizationTag: {
      findByClassroomId: (...a: unknown[]) => findTagsByClassroomIdMock(...a),
    },
  },
}));

// The loader doesn't use these, but importing route.tsx pulls them in.
vi.mock('~/components', () => ({
  ButtonNew: () => null,
  RequireRole: ({ children }: { children: unknown }) => children,
}));
vi.mock('~/components/features/assignments/AssignmentFormModal', () => ({ default: () => null }));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomStaff: (...a: unknown[]) => requireClassroomStaffMock(...a),
  requireClassroomAdmin: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
}));

vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: (...a: unknown[]) => loadQuizzesVisibleMock(...a),
  quizzesVisibleOrThrow: vi.fn(),
}));

// The loader doesn't use the child components, but importing route.tsx pulls
// them in (and their `~/` UI imports). Stub them so the suite tests the
// loader in isolation.
vi.mock('~/components/features/assignments/AssignmentsStatsRow', () => ({
  default: () => null,
}));
vi.mock('~/components/features/assignments/AssignmentsTabsCard', () => ({ default: () => null }));

const { loader } = await import('../route.tsx');

const loaderArgs = () =>
  ({
    params: { class: 'test-class' },
    request: new Request('http://localhost/admin/test-class/assignments'),
  }) as unknown as Parameters<typeof loader>[0];

const MODULE = { id: 'm-1', title: 'Week 1' };

const assignment = (overrides: Record<string, unknown> = {}) => ({
  id: 'a-1',
  type: 'REPO',
  title: 'Lab 1',
  is_published: true,
  is_extra_credit: false,
  grades_released: false,
  release_at: null,
  student_deadline: null,
  closes_at: null,
  tokens_per_hour: 0,
  quiz_id: null,
  form_id: null,
  module: MODULE,
  repository: { is_published: true, type: 'INDIVIDUAL', slug: 'lab-1', team_formation_mode: null },
  form: null,
  ...overrides,
});

beforeEach(() => {
  listForClassroomMock.mockReset();
  linkedMaterialsMock.mockReset().mockResolvedValue(new Map());
  requireClassroomStaffMock.mockReset().mockResolvedValue({
    userId: 'owner-1',
    classroom: { id: 'class-1', name: 'Test Class', git_organization: { login: 'test-org' } },
    membership: { role: 'OWNER' },
  });
  loadQuizzesVisibleMock.mockReset().mockResolvedValue(true);
  findModulesByClassroomSlugMock.mockReset().mockResolvedValue([MODULE]);
  findRepositoriesByClassroomIdMock.mockReset().mockResolvedValue([]);
  getCandidateContentMock
    .mockReset()
    .mockResolvedValue({ pages: [], slides: [], quizzes: [], forms: [] });
  findTagsByClassroomIdMock.mockReset().mockResolvedValue([]);
  vi.stubEnv('PAGES_URL', 'https://pages.test');
  vi.stubEnv('SLIDES_URL', 'https://slides.test');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('admin assignments loader', () => {
  it('reads every assignment classroom-wide (draft and published), with no quiz binding', async () => {
    listForClassroomMock.mockResolvedValue([assignment()]);

    const data = await loader(loaderArgs());

    expect(listForClassroomMock).toHaveBeenCalledWith('class-1');
    expect(loadQuizzesVisibleMock).toHaveBeenCalledWith('class-1');
    expect(data.rows).toHaveLength(1);
  });

  it('marks a REPO assignment published once its repository is published, scheduled otherwise', async () => {
    listForClassroomMock.mockResolvedValue([
      assignment({ id: 'open-repo' }),
      assignment({
        id: 'unpublished-repo',
        repository: { is_published: false, type: 'INDIVIDUAL', slug: 'x', team_formation_mode: null },
      }),
    ]);

    const data = await loader(loaderArgs());

    const open = data.rows.find(r => r.assignmentId === 'open-repo');
    const scheduled = data.rows.find(r => r.assignmentId === 'unpublished-repo');
    expect(open).toMatchObject({ status: 'PUBLISHED', tracked: true });
    expect(scheduled).toMatchObject({ status: 'SCHEDULED', tracked: false, done: false });
    expect(data.counts).toEqual({
      open: 1,
      scheduled: 1,
      dueThisWeek: 0,
      needsGradesReleased: 0,
    });
  });

  it('marks an unpublished assignment Draft, never past its deadline whatever its configured date', async () => {
    listForClassroomMock.mockResolvedValue([
      assignment({
        id: 'draft-1',
        is_published: false,
        student_deadline: new Date(Date.now() - 86_400_000).toISOString(),
      }),
    ]);

    const data = await loader(loaderArgs());

    expect(data.rows[0]).toMatchObject({
      status: 'DRAFT',
      tracked: false,
      done: false,
      gradesReleasedState: null,
    });
    expect(data.rows[0]).not.toHaveProperty('opensAt');
    expect(data.counts).toEqual({
      open: 0,
      scheduled: 0,
      dueThisWeek: 0,
      needsGradesReleased: 0,
    });
  });

  it('marks a QUIZ scheduled until its release date, and leaves it out entirely with quizzes hidden', async () => {
    listForClassroomMock.mockResolvedValue([
      assignment({
        id: 'future-quiz',
        type: 'QUIZ',
        quiz_id: 'q-1',
        release_at: new Date(Date.now() + 86_400_000).toISOString(),
        repository: null,
      }),
    ]);

    const visible = await loader(loaderArgs());
    expect(visible.rows).toHaveLength(1);
    expect(visible.rows[0]).toMatchObject({ status: 'SCHEDULED', tracked: false });

    loadQuizzesVisibleMock.mockResolvedValue(false);
    const hidden = await loader(loaderArgs());
    expect(hidden.rows).toHaveLength(0);
    expect(hidden.counts).toEqual({
      open: 0,
      scheduled: 0,
      dueThisWeek: 0,
      needsGradesReleased: 0,
    });
  });

  it('marks a published row past its deadline CLOSED and done, for the repurposed Completed ("Closed") tab', async () => {
    listForClassroomMock.mockResolvedValue([
      assignment({ id: 'past-due', student_deadline: new Date(Date.now() - 86_400_000).toISOString() }),
      assignment({ id: 'not-due', student_deadline: new Date(Date.now() + 86_400_000).toISOString() }),
      assignment({ id: 'no-deadline', student_deadline: null }),
    ]);

    const data = await loader(loaderArgs());

    // CLOSED, the same status (and label) a done QUIZ or FORM row reads for
    // a student, for parity between the two views.
    expect(data.rows.find(r => r.assignmentId === 'past-due')).toMatchObject({
      status: 'CLOSED',
      done: true,
    });
    expect(data.rows.find(r => r.assignmentId === 'not-due')).toMatchObject({
      status: 'PUBLISHED',
      done: false,
    });
    expect(data.rows.find(r => r.assignmentId === 'no-deadline')).toMatchObject({
      status: 'PUBLISHED',
      done: false,
    });
    // A closed row no longer counts toward "open"; "not-due" is tomorrow, so
    // it counts toward "due this week" but "no-deadline" never can. "past-due"
    // is CLOSED with its grades still Hidden (the `assignment()` default), so
    // it's the one row "needs grades released" counts.
    expect(data.counts).toEqual({
      open: 2,
      scheduled: 0,
      dueThisWeek: 1,
      needsGradesReleased: 1,
    });
  });

  it('counts a CLOSED row toward "needs grades released" only while its grades are Hidden, never once Released', async () => {
    listForClassroomMock.mockResolvedValue([
      assignment({
        id: 'closed-hidden',
        grades_released: false,
        student_deadline: new Date(Date.now() - 86_400_000).toISOString(),
      }),
      assignment({
        id: 'closed-released',
        grades_released: true,
        student_deadline: new Date(Date.now() - 86_400_000).toISOString(),
      }),
    ]);

    const data = await loader(loaderArgs());

    expect(data.rows.find(r => r.assignmentId === 'closed-hidden')).toMatchObject({
      status: 'CLOSED',
      gradesReleasedState: 'HIDDEN',
    });
    expect(data.rows.find(r => r.assignmentId === 'closed-released')).toMatchObject({
      status: 'CLOSED',
      gradesReleasedState: 'RELEASED',
    });
    expect(data.counts.needsGradesReleased).toBe(1);
  });

  it('counts only open rows due within the next 7 days as "due this week" (a draft row never counts toward anything)', async () => {
    listForClassroomMock.mockResolvedValue([
      assignment({ id: 'draft-1', is_published: false }),
      assignment({
        id: 'scheduled-1',
        repository: { is_published: false, type: 'INDIVIDUAL', slug: 'x', team_formation_mode: null },
      }),
      assignment({ id: 'due-soon', student_deadline: new Date(Date.now() + 3 * 86_400_000).toISOString() }),
      assignment({ id: 'due-later', student_deadline: new Date(Date.now() + 10 * 86_400_000).toISOString() }),
      assignment({ id: 'no-deadline', student_deadline: null }),
    ]);

    const data = await loader(loaderArgs());

    expect(data.rows.find(r => r.assignmentId === 'draft-1')).toMatchObject({ status: 'DRAFT' });
    expect(data.counts).toEqual({
      open: 3,
      scheduled: 1,
      dueThisWeek: 1,
      needsGradesReleased: 0,
    });
  });

  it("reads whether THIS assignment's grades are released, dashed (null) only while it is a draft", async () => {
    listForClassroomMock.mockResolvedValue([
      assignment({ id: 'released', grades_released: true }),
      assignment({ id: 'hidden', grades_released: false }),
      assignment({ id: 'draft', is_published: false, grades_released: true }),
    ]);

    const data = await loader(loaderArgs());

    expect(data.rows.find(r => r.assignmentId === 'released')).toMatchObject({
      gradesReleasedState: 'RELEASED',
    });
    expect(data.rows.find(r => r.assignmentId === 'hidden')).toMatchObject({
      gradesReleasedState: 'HIDDEN',
    });
    // Published or not decides it, not whether the assignment is "open" yet.
    expect(data.rows.find(r => r.assignmentId === 'draft')).toMatchObject({
      gradesReleasedState: null,
    });
  });

  it("links a row to its own admin page, never where a student does the work, with a breadcrumb back here", async () => {
    listForClassroomMock.mockResolvedValue([assignment({ id: 'a-1' })]);

    const data = await loader(loaderArgs());

    expect(data.rows[0]).toMatchObject({
      href: '/admin/test-class/assignments/a-1?from=assignments',
      external: false,
    });
  });

  it('gives a TEACHER the exact same view as an OWNER, under their own prefix', async () => {
    listForClassroomMock.mockResolvedValue([
      assignment({ id: 'a-1' }),
      assignment({
        id: 'a-2',
        type: 'QUIZ',
        quiz_id: 'q-1',
        release_at: new Date(Date.now() + 86_400_000).toISOString(),
        repository: null,
      }),
    ]);

    const ownerData = await loader(loaderArgs());

    requireClassroomStaffMock.mockResolvedValue({
      userId: 'teacher-1',
      classroom: { id: 'class-1', name: 'Test Class', git_organization: { login: 'test-org' } },
      membership: { role: 'TEACHER' },
    });
    const teacherData = await loader(loaderArgs());

    // Same counts, same rows, down to every field but the href prefix.
    expect(teacherData.counts).toEqual(ownerData.counts);
    expect(teacherData.rows).toEqual(
      ownerData.rows.map(r => ({ ...r, href: r.href?.replace('/admin/', '/teacher/') }))
    );
    expect(teacherData.rows.find(r => r.assignmentId === 'a-1')?.href).toBe(
      '/teacher/test-class/assignments/a-1?from=assignments'
    );
  });

  it('attaches materials to every open row (published, whether or not now closed), none for a scheduled or draft row', async () => {
    listForClassroomMock.mockResolvedValue([
      assignment({ id: 'open-1' }),
      assignment({
        id: 'closed-1',
        student_deadline: new Date(Date.now() - 86_400_000).toISOString(),
      }),
      assignment({
        id: 'scheduled-1',
        repository: { is_published: false, type: 'INDIVIDUAL', slug: 'x', team_formation_mode: null },
      }),
      assignment({ id: 'draft-1', is_published: false }),
    ]);
    linkedMaterialsMock.mockResolvedValue(
      new Map([
        ['open-1', [{ kind: 'PAGE', id: 'p-1', title: 'Lab spec' }]],
        ['closed-1', [{ kind: 'PAGE', id: 'p-2', title: 'Old spec' }]],
      ])
    );

    const data = await loader(loaderArgs());

    expect(linkedMaterialsMock).toHaveBeenCalledWith('class-1', ['open-1', 'closed-1']);
    expect(data.rows.find(r => r.assignmentId === 'open-1')?.materials).toEqual([
      { kind: 'PAGE', id: 'p-1', title: 'Lab spec', href: 'https://pages.test/test-class/p-1' },
    ]);
    expect(data.rows.find(r => r.assignmentId === 'closed-1')?.materials).toEqual([
      { kind: 'PAGE', id: 'p-2', title: 'Old spec', href: 'https://pages.test/test-class/p-2' },
    ]);
    expect(data.rows.find(r => r.assignmentId === 'scheduled-1')?.materials).toEqual([]);
    expect(data.rows.find(r => r.assignmentId === 'draft-1')?.materials).toEqual([]);
  });
});

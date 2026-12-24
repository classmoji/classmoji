import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * What the Modules page sends a student, by allowlist. The module service
 * returns whole rows (every column of every module, item, assignment, quiz,
 * form, page, deck and submission); the loader sends each object as exactly
 * the keys the page renders. Each object type below has its expected key set,
 * and every object of that type in the payload must match it exactly.
 *
 * It also lists an assignment's attached pages and decks only once they are
 * published, and a submission's grades only once they are released.
 */

const listForClassroomMock = vi.fn();
const findAllAssignmentsMock = vi.fn();
const assertAccessMock = vi.fn();
const loadQuizzesVisibleMock = vi.fn();
const isLaunchOnlyMock = vi.fn();

vi.mock('@classmoji/services/launch-only', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => isLaunchOnlyMock(...a),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    module: { listForClassroom: (...a: unknown[]) => listForClassroomMock(...a) },
    helper: { findAllAssignmentsForStudent: (...a: unknown[]) => findAllAssignmentsMock(...a) },
    repository: { findByClassroomId: vi.fn().mockResolvedValue([]) },
    organizationTag: { findByClassroomIdAndName: vi.fn() },
    team: { findUserTeamByTag: vi.fn() },
  },
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => assertAccessMock(...a),
}));

vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: (...a: unknown[]) => loadQuizzesVisibleMock(...a),
}));

vi.mock('~/components/features/modules/StudentModuleCard', () => ({ default: () => null }));
vi.mock('~/components/features/modules/studentTree', () => ({
  buildAssignmentLeaf: () => ({}),
  resourceLeaves: () => [],
}));
vi.mock('react-router', () => ({ useLocation: () => ({ pathname: '/student/cs52-26f/modules' }) }));
vi.mock('antd', () => ({ Button: () => null, Input: () => null }));

const { loader } = await import('../route.tsx');

const CLASS_SLUG = 'cs52-26f';
const T0 = new Date('2026-09-01T00:00:00Z');

// ─── The key set each object type is sent with ────────────────────────────────

const KEYS = {
  payload: [
    'enabled',
    'isStaff',
    'modules',
    'raByAssignmentId',
    'slidesUrl',
    'pagesUrl',
    'classSlug',
    'selfFormedByRepositoryId',
  ],
  module: ['id', 'title', 'description', 'is_published', 'assignments', 'items'],
  assignment: [
    'id',
    'type',
    'title',
    'is_published',
    'grades_released',
    'student_deadline',
    // When a scheduled assignment opens, and whether a released one is still
    // being set up in the viewer's repository. Both are about the viewer only.
    'opens_at',
    'preparing',
    // Whether a REPO row is shown only as needing a git account (a viewer an
    // LMS launch made).
    'needs_git_account',
    'closes_at',
    'repository_id',
    'repository',
    'quiz',
    'form',
    'pages',
    'slides',
  ],
  assignmentRepository: ['id', 'type'],
  // A quiz's publish state, due and close dates are its assignment's.
  assignmentQuiz: ['id'],
  assignmentForm: ['id', 'slug', 'status'],
  pageLink: ['page'],
  slideLink: ['slide'],
  document: ['id', 'title', 'is_draft'],
  item: ['id', 'item_type', 'page', 'slide', 'form'],
  itemForm: ['id', 'title', 'slug', 'status', 'access', 'closes_at'],
  submission: ['status', 'provider_issue_number', 'git_repo', 'grades'],
  submissionRepo: ['name', 'classroom'],
  submissionClassroom: ['git_organization'],
  submissionOrganization: ['login'],
  grade: ['id', 'emoji'],
};

const keysOf = (value: unknown) => Object.keys(value as object).sort();
const expectKeys = (value: unknown, expected: string[]) =>
  expect(keysOf(value)).toEqual([...expected].sort());

// ─── Rows as the services return them: every column ──────────────────────────

const pageRow = (id: string, title: string, isDraft: boolean) => ({
  id,
  classroom_id: 'class-1',
  title,
  slug: id,
  is_draft: isDraft,
  is_public: false,
  content_path: `pages/${id}`,
  created_by: 'owner-1',
  created_at: T0,
  updated_at: T0,
});

const slideRow = (id: string, title: string, isDraft: boolean) => ({
  id,
  classroom_id: 'class-1',
  title,
  slug: id,
  is_draft: isDraft,
  is_public: false,
  content_path: `slides/${id}`,
  created_by: 'owner-1',
  created_at: T0,
  updated_at: T0,
});

const formRow = {
  id: 'form-1',
  classroom_id: 'class-1',
  title: 'Check-in',
  slug: 'check-in',
  description: 'Weekly check-in',
  access: 'CLASSROOM',
  status: 'OPEN',
  current_revision_id: 'rev-1',
  response_cap: null,
  closes_at: null,
  responses_per_person: 'ONE',
  save_partials: true,
  created_by: 'owner-1',
  created_at: T0,
  updated_at: T0,
};

const assignmentRow = (over: Record<string, unknown>) => ({
  module_id: 'module-1',
  submission_mode: 'ISSUE',
  slug: null,
  position: 0,
  weight: 40,
  is_extra_credit: false,
  is_published: true,
  description: 'Instructions',
  grader_deadline: null,
  tokens_per_hour: 2,
  release_at: null,
  closes_at: null,
  grades_released: false,
  student_deadline: new Date('2026-10-05T23:59:00Z'),
  repository_id: null,
  quiz_id: null,
  form_id: null,
  repository: null,
  quiz: null,
  form: null,
  pages: [],
  slides: [],
  _count: { git_repo_assignments: 12 },
  created_at: T0,
  updated_at: T0,
  ...over,
});

const MODULE = {
  id: 'module-1',
  classroom_id: 'class-1',
  title: 'Week 1',
  slug: 'week-1',
  description: 'Intro',
  is_published: true,
  position: 0,
  created_at: T0,
  updated_at: T0,
  assignments: [
    assignmentRow({
      id: 'asg-repo',
      type: 'REPO',
      title: 'Lab 1',
      repository_id: 'repo-1',
      repository: {
        id: 'repo-1',
        title: 'Lab',
        slug: 'lab',
        type: 'INDIVIDUAL',
        is_published: true,
      },
      pages: [
        { order: 0, created_at: T0, page: pageRow('page-live', 'Lab handout', false) },
        { order: 1, created_at: T0, page: pageRow('page-draft', 'Lab answers', true) },
      ],
      slides: [{ order: 0, created_at: T0, slide: slideRow('deck-live', 'Lab intro', false) }],
    }),
    assignmentRow({
      id: 'asg-quiz',
      type: 'QUIZ',
      title: 'Recursion check',
      quiz_id: 'quiz-1',
      quiz: { id: 'quiz-1', name: 'Recursion check' },
      closes_at: new Date('2026-10-09T23:59:00Z'),
    }),
    assignmentRow({
      id: 'asg-form',
      type: 'FORM',
      title: 'Check-in',
      form_id: 'form-1',
      form: { id: 'form-1', title: 'Check-in', slug: 'check-in', status: 'OPEN' },
    }),
  ],
  items: [
    {
      id: 'item-page',
      module_id: 'module-1',
      item_type: 'PAGE',
      position: 0,
      page: pageRow('page-read', 'Reading', false),
    },
    {
      id: 'item-slide',
      module_id: 'module-1',
      item_type: 'SLIDE',
      position: 1,
      slide: slideRow('deck-read', 'Lecture 1', false),
    },
    // No QUIZ item: listForClassroom leaves legacy QUIZ items out; a quiz is
    // in the module through its assignment above.
    { id: 'item-form', module_id: 'module-1', item_type: 'FORM', position: 3, form: formRow },
  ],
};

/** A submission row as helper.findAllAssignmentsForStudent returns it. */
const submissionRow = (gradesReleased: boolean) => ({
  id: 'ra-1',
  assignment_id: 'asg-repo',
  git_repo_id: 'gr-1',
  status: 'OPEN',
  provider_issue_number: 7,
  provider_issue_id: 'issue-77',
  closed_at: null,
  is_late_override: false,
  token_transactions: [{ id: 'tx-1', type: 'PURCHASE', amount: -2, hours_purchased: 1 }],
  analytics_snapshot: { total_commits: 12 },
  assignment: { id: 'asg-repo', title: 'Lab 1', grades_released: gradesReleased },
  git_repo: {
    id: 'gr-1',
    name: 'lab-ada',
    student_id: 'student-1',
    student: { id: 'student-1', name: 'Ada' },
    repository: { id: 'repo-1', title: 'Lab' },
    classroom: { id: 'class-1', git_organization: { id: 'org-1', login: 'cs52-org' } },
  },
  graders: [{ grader: { id: 'g-1', name: 'Grace' } }],
  grades: [{ id: 'grade-1', emoji: 'heart', grader: { id: 'g-1', name: 'Grace' } }],
});

const load = async () =>
  (await loader({
    params: { class: CLASS_SLUG },
    request: new Request(`http://localhost/student/${CLASS_SLUG}/modules`),
  } as unknown as Parameters<typeof loader>[0])) as Extract<
    Awaited<ReturnType<typeof loader>>,
    { enabled: true }
  >;

/** The payload as the browser receives it. */
const loadSerialized = async () => JSON.parse(JSON.stringify(await load()));

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

beforeEach(() => {
  vi.clearAllMocks();
  assertAccessMock.mockResolvedValue({
    userId: 'student-1',
    classroom: { id: 'class-1', slug: CLASS_SLUG, settings: {} },
    membership: { role: 'STUDENT' },
  });
  loadQuizzesVisibleMock.mockResolvedValue(true);
  isLaunchOnlyMock.mockResolvedValue(false);
  listForClassroomMock.mockResolvedValue([MODULE]);
  findAllAssignmentsMock.mockResolvedValue([submissionRow(false)]);
});

describe('student modules loader — each object is sent with exactly its keys', () => {
  it('sends the payload, modules, assignments and items with their key sets', async () => {
    const data = await loadSerialized();

    expectKeys(data, KEYS.payload);
    for (const module of data.modules as Json[]) {
      expectKeys(module, KEYS.module);
      for (const a of module.assignments as Json[]) {
        expectKeys(a, KEYS.assignment);
        if (a.repository) expectKeys(a.repository, KEYS.assignmentRepository);
        if (a.quiz) expectKeys(a.quiz, KEYS.assignmentQuiz);
        if (a.form) expectKeys(a.form, KEYS.assignmentForm);
        for (const link of a.pages as Json[]) {
          expectKeys(link, KEYS.pageLink);
          expectKeys(link.page, KEYS.document);
        }
        for (const link of a.slides as Json[]) {
          expectKeys(link, KEYS.slideLink);
          expectKeys(link.slide, KEYS.document);
        }
      }
      for (const item of module.items as Json[]) {
        expectKeys(item, KEYS.item);
        if (item.page) expectKeys(item.page, KEYS.document);
        if (item.slide) expectKeys(item.slide, KEYS.document);
        if (item.form) expectKeys(item.form, KEYS.itemForm);
      }
    }

    // Every object type above was present to check.
    const [module] = data.modules as Json[];
    expect((module.items as Json[]).map(i => i.item_type)).toEqual(['PAGE', 'SLIDE', 'FORM']);
    expect((module.assignments as Json[]).map(a => a.type)).toEqual(['REPO', 'QUIZ', 'FORM']);
  });

  it('sends the viewer’s submissions with their key sets', async () => {
    findAllAssignmentsMock.mockResolvedValue([submissionRow(true)]);

    const data = await loadSerialized();
    const submissions = Object.values(data.raByAssignmentId) as Json[];

    expect(submissions).toHaveLength(1);
    for (const submission of submissions) {
      expectKeys(submission, KEYS.submission);
      expectKeys(submission.git_repo, KEYS.submissionRepo);
      expectKeys(submission.git_repo.classroom, KEYS.submissionClassroom);
      expectKeys(submission.git_repo.classroom.git_organization, KEYS.submissionOrganization);
      expect(submission.grades.length).toBeGreaterThan(0);
      for (const grade of submission.grades as Json[]) expectKeys(grade, KEYS.grade);
    }
  });

  it('still sends the values the page renders', async () => {
    const data = await load();
    const [module] = data.modules;

    // A quiz row carries the assignment's due and close dates.
    expect(module.assignments.find(a => a.id === 'asg-quiz')).toMatchObject({
      quiz: { id: 'quiz-1' },
      student_deadline: new Date('2026-10-05T23:59:00Z'),
      closes_at: new Date('2026-10-09T23:59:00Z'),
    });
    expect(module.items.find(i => i.id === 'item-form')?.form).toEqual({
      id: 'form-1',
      title: 'Check-in',
      slug: 'check-in',
      status: 'OPEN',
      access: 'CLASSROOM',
      closes_at: null,
    });
    expect(data.raByAssignmentId['asg-repo']).toMatchObject({
      status: 'OPEN',
      provider_issue_number: 7,
      git_repo: { name: 'lab-ada', classroom: { git_organization: { login: 'cs52-org' } } },
    });
  });
});

describe('student modules loader — drafts and grades', () => {
  it('lists an assignment’s attached pages and decks once published', async () => {
    const data = await load();
    const repo = data.modules[0].assignments.find(a => a.id === 'asg-repo')!;

    expect(repo.pages).toEqual([
      { page: { id: 'page-live', title: 'Lab handout', is_draft: false } },
    ]);
    expect(repo.slides).toEqual([
      { slide: { id: 'deck-live', title: 'Lab intro', is_draft: false } },
    ]);
    expect(JSON.stringify(data)).not.toContain('page-draft');
  });

  it('keeps attached draft pages in the teaching team’s preview, flagged', async () => {
    assertAccessMock.mockResolvedValue({
      userId: 'teacher-1',
      classroom: { id: 'class-1', slug: CLASS_SLUG, settings: {} },
      membership: { role: 'TEACHER' },
    });

    const data = await load();
    const repo = data.modules[0].assignments.find(a => a.id === 'asg-repo')!;

    expect(repo.pages.map(p => [p.page.id, p.page.is_draft])).toEqual([
      ['page-live', false],
      ['page-draft', true],
    ]);
  });

  it('sends a submission’s grades only once they are released', async () => {
    const before = await load();
    expect(before.raByAssignmentId['asg-repo'].grades).toEqual([]);

    findAllAssignmentsMock.mockResolvedValue([submissionRow(true)]);
    const after = await load();
    expect(after.raByAssignmentId['asg-repo'].grades).toEqual([{ id: 'grade-1', emoji: 'heart' }]);
  });
});

describe('student modules loader — work that has not reached the student yet', () => {
  const LATER = new Date('2999-01-01T19:00:00Z');
  const withRelease = (releaseAt: Date | null) => ({
    ...MODULE,
    assignments: MODULE.assignments.map(a => ({ ...a, release_at: releaseAt })),
  });
  const byId = (data: Awaited<ReturnType<typeof load>>, id: string) =>
    data.modules[0].assignments.find(a => a.id === id)!;

  it('a scheduled assignment is its title and dates: no quiz, form, page or deck', async () => {
    listForClassroomMock.mockResolvedValue([withRelease(LATER)]);
    findAllAssignmentsMock.mockResolvedValue([]);

    const data = await load();

    for (const id of ['asg-repo', 'asg-quiz', 'asg-form']) {
      const a = byId(data, id);
      expect(a.opens_at).toEqual(LATER);
      expect(a.preparing).toBe(false);
      expect(a.quiz).toBeNull();
      expect(a.form).toBeNull();
      expect(a.pages).toEqual([]);
      expect(a.slides).toEqual([]);
    }
    const sent = JSON.stringify(data.modules[0].assignments);
    expect(sent).not.toContain('page-live');
    expect(sent).not.toContain('deck-live');
    expect(sent).not.toContain('quiz-1');
    expect(sent).not.toContain('check-in');
    expect(sent).not.toContain('Instructions');
  });

  it('a repo assignment already in the viewer’s repo is open, whatever its release date', async () => {
    listForClassroomMock.mockResolvedValue([withRelease(LATER)]);
    // submissionRow is the viewer's row for asg-repo.

    const repo = byId(await load(), 'asg-repo');

    expect(repo.opens_at).toBeNull();
    expect(repo.preparing).toBe(false);
    expect(repo.pages).toHaveLength(1);
  });

  it('a released repo assignment not in the viewer’s repo yet is being set up', async () => {
    findAllAssignmentsMock.mockResolvedValue([]);

    const data = await load();

    expect(byId(data, 'asg-repo')).toMatchObject({ opens_at: null, preparing: true });
    // Only a repo assignment waits on a repository.
    expect(byId(data, 'asg-quiz').preparing).toBe(false);
    expect(byId(data, 'asg-form').preparing).toBe(false);
  });

  it('reads the viewer’s own rows to decide, nobody else’s', async () => {
    await load();

    expect(findAllAssignmentsMock).toHaveBeenCalledWith('student-1', CLASS_SLUG);
  });

  it('shows a learner with no git account a repo row as needing one, and nothing else of it', async () => {
    isLaunchOnlyMock.mockResolvedValue(true);
    findAllAssignmentsMock.mockResolvedValue([]);

    const data = await load();

    expect(isLaunchOnlyMock).toHaveBeenCalledWith('student-1');
    expect(byId(data, 'asg-repo')).toMatchObject({
      needs_git_account: true,
      preparing: false,
      pages: [],
      slides: [],
    });
    expect(byId(data, 'asg-quiz').needs_git_account).toBe(false);
    expect(data.selfFormedByRepositoryId).toEqual({});
  });

  it('never asks about the teaching team', async () => {
    assertAccessMock.mockResolvedValue({
      userId: 'teacher-1',
      classroom: { id: 'class-1', slug: CLASS_SLUG, settings: {} },
      membership: { role: 'TEACHER' },
    });

    const data = await load();

    expect(isLaunchOnlyMock).not.toHaveBeenCalled();
    expect(byId(data, 'asg-repo').needs_git_account).toBe(false);
  });

  it('the teaching team sees a scheduled row in full, not "Opens ..."', async () => {
    assertAccessMock.mockResolvedValue({
      userId: 'teacher-1',
      classroom: { id: 'class-1', slug: CLASS_SLUG, settings: {} },
      membership: { role: 'TEACHER' },
    });
    listForClassroomMock.mockResolvedValue([withRelease(LATER)]);
    findAllAssignmentsMock.mockResolvedValue([]);

    const data = await load();

    for (const id of ['asg-repo', 'asg-quiz', 'asg-form']) {
      expect(byId(data, id)).toMatchObject({ opens_at: null, preparing: false });
    }
    expect(byId(data, 'asg-quiz').quiz).toEqual({ id: 'quiz-1' });
  });

  it('a released repo row not in the teaching team’s own repo is still being set up', async () => {
    // Unlike SCHEDULED (staff preview a future row in full, since Modules is
    // where they check draft/scheduled content before it opens), PREPARING
    // asks only whether THIS viewer has a repo yet — the same question
    // studentCoursework.service.ts's PREPARING row asks with no staff
    // exception. A teacher has no personal repo for most assignments; this
    // pins that they see the same "being set up" state a student would,
    // matching the Assignments tab, not a silent "Not submitted".
    assertAccessMock.mockResolvedValue({
      userId: 'teacher-1',
      classroom: { id: 'class-1', slug: CLASS_SLUG, settings: {} },
      membership: { role: 'TEACHER' },
    });
    findAllAssignmentsMock.mockResolvedValue([]);

    const data = await load();

    expect(byId(data, 'asg-repo')).toMatchObject({ opens_at: null, preparing: true });
  });
});

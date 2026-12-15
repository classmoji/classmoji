/**
 * `getRecentlyViewedByUser`: this viewer's own recently-viewed content.
 * Covers the three things a function reading one user's history across
 * classrooms must get right (AGENTS.md's data-leakage review lens):
 *   - scoped by the caller's own user id, never another user's (A vs B)
 *   - scoped by the given classroom, never another one (X vs Y)
 *   - `includeDrafts` actually gates drafts, and a SCHEDULED assignment or
 *     quiz (published but not yet released, or whose quizzes switch is off)
 *     never shows a student a live, clickable card for it — matching
 *     `openToStudents` everywhere else in the app.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resourceViewFindMany: vi.fn(),
  pageFindMany: vi.fn(),
  slideFindMany: vi.fn(),
  assignmentFindMany: vi.fn(),
  quizFindMany: vi.fn(),
  formFindMany: vi.fn(),
  quizzesVisible: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    resourceView: { findMany: (...a: unknown[]) => mocks.resourceViewFindMany(...a) },
    page: { findMany: (...a: unknown[]) => mocks.pageFindMany(...a) },
    slide: { findMany: (...a: unknown[]) => mocks.slideFindMany(...a) },
    assignment: { findMany: (...a: unknown[]) => mocks.assignmentFindMany(...a) },
    quiz: { findMany: (...a: unknown[]) => mocks.quizFindMany(...a) },
    form: { findMany: (...a: unknown[]) => mocks.formFindMany(...a) },
  }),
  GIT_IDENTITY: {},
}));

vi.mock('../entitlement.service.ts', () => ({
  quizzesVisible: (...a: unknown[]) => mocks.quizzesVisible(...a),
}));

const { getRecentlyViewedByUser } = await import('../resourceView.service.ts');

const baseArgs = {
  rolePrefix: 'student',
  classSlug: 'cs1',
  pagesUrl: 'https://pages.test',
  slidesUrl: 'https://slides.test',
};

const viewRow = (path: string) => [{ resource_path: path, last_viewed_at: new Date('2026-01-02') }];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pageFindMany.mockResolvedValue([]);
  mocks.slideFindMany.mockResolvedValue([]);
  mocks.assignmentFindMany.mockResolvedValue([]);
  mocks.quizFindMany.mockResolvedValue([]);
  mocks.formFindMany.mockResolvedValue([]);
  mocks.quizzesVisible.mockResolvedValue(true);
});

describe('getRecentlyViewedByUser — scoping', () => {
  it('reads only the caller’s own user id, A vs B', async () => {
    mocks.resourceViewFindMany.mockResolvedValue([]);
    await getRecentlyViewedByUser({ userId: 'user-a', classroomId: 'class-x', includeDrafts: false, ...baseArgs });
    await getRecentlyViewedByUser({ userId: 'user-b', classroomId: 'class-x', includeDrafts: false, ...baseArgs });
    const userIds = mocks.resourceViewFindMany.mock.calls.map(c => (c[0] as { where: { user_id: string } }).where.user_id);
    expect(userIds).toEqual(['user-a', 'user-b']);
  });

  it('reads only the given classroom, X vs Y', async () => {
    mocks.resourceViewFindMany.mockResolvedValue([]);
    await getRecentlyViewedByUser({ userId: 'user-a', classroomId: 'class-x', includeDrafts: false, ...baseArgs });
    await getRecentlyViewedByUser({ userId: 'user-a', classroomId: 'class-y', includeDrafts: false, ...baseArgs });
    const classroomIds = mocks.resourceViewFindMany.mock.calls.map(
      c => (c[0] as { where: { classroom_id: string } }).where.classroom_id
    );
    expect(classroomIds).toEqual(['class-x', 'class-y']);
  });
});

describe('getRecentlyViewedByUser — includeDrafts', () => {
  it('a student (includeDrafts: false) never sees a draft page, even one in their own history', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('pages/page-1'));
    mocks.pageFindMany.mockResolvedValue([]); // the query's own is_draft: false excludes it
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: false, ...baseArgs,
    });
    expect(items).toEqual([]);
    expect(mocks.pageFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ is_draft: false }) })
    );
  });

  it('staff (includeDrafts: true) does see a draft page', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('pages/page-1'));
    mocks.pageFindMany.mockResolvedValue([{ id: 'page-1', title: 'Draft Page' }]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: true, ...baseArgs,
    });
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Draft Page');
    expect(mocks.pageFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ is_draft: undefined }) })
    );
  });
});

describe('getRecentlyViewedByUser — SCHEDULED assignments and quizzes', () => {
  it('hides a published but not-yet-released QUIZ-type assignment from a student', async () => {
    // REPO assignments keep their scheduled release (the release job flips
    // is_published when release_at passes, so REPO ignores release_at here
    // the same way openToStudents does) — QUIZ/FORM check release_at directly.
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('assignments/a1'));
    mocks.assignmentFindMany.mockResolvedValue([
      {
        id: 'a1',
        title: 'Quiz 1 Assignment',
        type: 'QUIZ',
        is_published: true,
        release_at: new Date(Date.now() + 86_400_000),
        repository: null,
        form: null,
      },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: false, ...baseArgs,
    });
    expect(items).toEqual([]);
  });

  it('still shows that same SCHEDULED assignment to staff (includeDrafts: true)', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('assignments/a1'));
    mocks.assignmentFindMany.mockResolvedValue([
      {
        id: 'a1',
        title: 'Quiz 1 Assignment',
        type: 'QUIZ',
        is_published: true,
        release_at: new Date(Date.now() + 86_400_000),
        repository: null,
        form: null,
      },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: true, ...baseArgs,
    });
    expect(items).toHaveLength(1);
  });

  it('shows a released REPO assignment to a student', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('assignments/a1'));
    mocks.assignmentFindMany.mockResolvedValue([
      {
        id: 'a1',
        title: 'PS1',
        type: 'REPO',
        is_published: true,
        release_at: null,
        repository: { is_published: true },
        form: null,
      },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: false, ...baseArgs,
    });
    expect(items).toHaveLength(1);
  });

  it('shows a published REPO assignment even while release_at is still in the future — REPO ignores it, matching openToStudents everywhere else', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('assignments/a1'));
    mocks.assignmentFindMany.mockResolvedValue([
      {
        id: 'a1',
        title: 'PS1',
        type: 'REPO',
        is_published: true,
        release_at: new Date(Date.now() + 86_400_000),
        repository: { is_published: true },
        form: null,
      },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: false, ...baseArgs,
    });
    expect(items).toHaveLength(1);
  });

  it('hides a REPO assignment whose repository is not published, even if the assignment is', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('assignments/a1'));
    mocks.assignmentFindMany.mockResolvedValue([
      {
        id: 'a1',
        title: 'PS1',
        type: 'REPO',
        is_published: true,
        release_at: null,
        repository: { is_published: false },
        form: null,
      },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: false, ...baseArgs,
    });
    expect(items).toEqual([]);
  });

  it('hides a quiz whose owning assignment is not yet released', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('quizzes/q1'));
    mocks.quizFindMany.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        assignment: { is_published: true, release_at: new Date(Date.now() + 86_400_000) },
      },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: false, ...baseArgs,
    });
    expect(items).toEqual([]);
  });

  it('hides a quiz whose owning assignment is unpublished', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('quizzes/q1'));
    mocks.quizFindMany.mockResolvedValue([
      { id: 'q1', name: 'Quiz 1', assignment: { is_published: false, release_at: null } },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: false, ...baseArgs,
    });
    expect(items).toEqual([]);
  });

  it('hides every quiz when the classroom no longer has quizzes visible, even if released', async () => {
    mocks.quizzesVisible.mockResolvedValue(false);
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('quizzes/q1'));
    mocks.quizFindMany.mockResolvedValue([
      { id: 'q1', name: 'Quiz 1', assignment: { is_published: true, release_at: null } },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: false, ...baseArgs,
    });
    expect(items).toEqual([]);
  });

  it('shows a released quiz to a student when quizzes are visible', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('quizzes/q1'));
    mocks.quizFindMany.mockResolvedValue([
      { id: 'q1', name: 'Quiz 1', assignment: { is_published: true, release_at: null } },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: false, ...baseArgs,
    });
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Quiz 1');
  });

  it('staff (includeDrafts: true) sees a quiz even when its assignment is unpublished', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('quizzes/q1'));
    mocks.quizFindMany.mockResolvedValue([
      { id: 'q1', name: 'Quiz 1', assignment: { is_published: false, release_at: null } },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u', classroomId: 'c', includeDrafts: true, ...baseArgs,
    });
    expect(items).toHaveLength(1);
  });
});

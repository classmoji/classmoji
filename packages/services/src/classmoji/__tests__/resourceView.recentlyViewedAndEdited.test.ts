/**
 * `getRecentlyViewedByUser` and `getRecentlyEditedByUser`: this user's own
 * recently-viewed and recently-edited content, which share their title/href
 * resolution (`resolveRecentContentRows`) and differ only in where `seen`
 * comes from (`resource_views` vs. the audit log's own CREATE/UPDATE rows).
 * Covers the things a function reading one user's history across classrooms
 * must get right (AGENTS.md's data-leakage review lens):
 *   - scoped by the caller's own user id, never another user's (A vs B)
 *   - scoped by the given classroom, never another one (X vs Y)
 *   - `getRecentlyViewedByUser`'s `includeDrafts` actually gates drafts, and
 *     a SCHEDULED assignment or quiz (published but not yet released, or
 *     whose quizzes switch is off) never shows a student a live, clickable
 *     card for it — matching `openToStudents` everywhere else in the app.
 *   - `getRecentlyEditedByUser` is owner-only and always resolves drafts (an
 *     owner sees their own regardless), and dedupes a (kind, id) pair across
 *     several audit rows, keeping the most recent edit.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resourceViewFindMany: vi.fn(),
  auditLogFindMany: vi.fn(),
  pageFindMany: vi.fn(),
  slideFindMany: vi.fn(),
  assignmentFindMany: vi.fn(),
  quizFindMany: vi.fn(),
  formFindMany: vi.fn(),
  quizzesVisible: vi.fn(),
  isLaunchOnlyUser: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    resourceView: { findMany: (...a: unknown[]) => mocks.resourceViewFindMany(...a) },
    auditLog: { findMany: (...a: unknown[]) => mocks.auditLogFindMany(...a) },
    page: { findMany: (...a: unknown[]) => mocks.pageFindMany(...a) },
    slide: { findMany: (...a: unknown[]) => mocks.slideFindMany(...a) },
    assignment: { findMany: (...a: unknown[]) => mocks.assignmentFindMany(...a) },
    quiz: { findMany: (...a: unknown[]) => mocks.quizFindMany(...a) },
    form: { findMany: (...a: unknown[]) => mocks.formFindMany(...a) },
  }),
  GIT_IDENTITY: {},
}));

vi.mock('../launchOnly.ts', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => mocks.isLaunchOnlyUser(...a),
}));

vi.mock('../entitlement.service.ts', () => ({
  quizzesVisible: (...a: unknown[]) => mocks.quizzesVisible(...a),
}));

const { getRecentlyViewedByUser, getRecentlyEditedByUser } =
  await import('../resourceView.service.ts');

const baseArgs = {
  rolePrefix: 'student',
  classSlug: 'cs1',
  pagesUrl: 'https://pages.test',
  slidesUrl: 'https://slides.test',
};

const viewRow = (path: string) => [{ resource_path: path, last_viewed_at: new Date('2026-01-02') }];

const auditRow = (resourceType: string, resourceId: string, updatedAt = new Date('2026-01-02')) => [
  { resource_type: resourceType, resource_id: resourceId, updated_at: updatedAt },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pageFindMany.mockResolvedValue([]);
  mocks.slideFindMany.mockResolvedValue([]);
  mocks.assignmentFindMany.mockResolvedValue([]);
  mocks.quizFindMany.mockResolvedValue([]);
  mocks.formFindMany.mockResolvedValue([]);
  mocks.quizzesVisible.mockResolvedValue(true);
  mocks.isLaunchOnlyUser.mockResolvedValue(false);
});

describe('getRecentlyViewedByUser — scoping', () => {
  it('reads only the caller’s own user id, A vs B', async () => {
    mocks.resourceViewFindMany.mockResolvedValue([]);
    await getRecentlyViewedByUser({
      userId: 'user-a',
      classroomId: 'class-x',
      includeDrafts: false,
      ...baseArgs,
    });
    await getRecentlyViewedByUser({
      userId: 'user-b',
      classroomId: 'class-x',
      includeDrafts: false,
      ...baseArgs,
    });
    const userIds = mocks.resourceViewFindMany.mock.calls.map(
      c => (c[0] as { where: { user_id: string } }).where.user_id
    );
    expect(userIds).toEqual(['user-a', 'user-b']);
  });

  it('reads only the given classroom, X vs Y', async () => {
    mocks.resourceViewFindMany.mockResolvedValue([]);
    await getRecentlyViewedByUser({
      userId: 'user-a',
      classroomId: 'class-x',
      includeDrafts: false,
      ...baseArgs,
    });
    await getRecentlyViewedByUser({
      userId: 'user-a',
      classroomId: 'class-y',
      includeDrafts: false,
      ...baseArgs,
    });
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
      userId: 'u',
      classroomId: 'c',
      includeDrafts: false,
      ...baseArgs,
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
      userId: 'u',
      classroomId: 'c',
      includeDrafts: true,
      ...baseArgs,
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
      userId: 'u',
      classroomId: 'c',
      includeDrafts: false,
      ...baseArgs,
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
      userId: 'u',
      classroomId: 'c',
      includeDrafts: true,
      ...baseArgs,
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
      userId: 'u',
      classroomId: 'c',
      includeDrafts: false,
      ...baseArgs,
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
      userId: 'u',
      classroomId: 'c',
      includeDrafts: false,
      ...baseArgs,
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
      userId: 'u',
      classroomId: 'c',
      includeDrafts: false,
      ...baseArgs,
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
      userId: 'u',
      classroomId: 'c',
      includeDrafts: false,
      ...baseArgs,
    });
    expect(items).toEqual([]);
  });

  it('hides a quiz whose owning assignment is unpublished', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('quizzes/q1'));
    mocks.quizFindMany.mockResolvedValue([
      { id: 'q1', name: 'Quiz 1', assignment: { is_published: false, release_at: null } },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u',
      classroomId: 'c',
      includeDrafts: false,
      ...baseArgs,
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
      userId: 'u',
      classroomId: 'c',
      includeDrafts: false,
      ...baseArgs,
    });
    expect(items).toEqual([]);
  });

  it('shows a released quiz to a student when quizzes are visible', async () => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('quizzes/q1'));
    mocks.quizFindMany.mockResolvedValue([
      { id: 'q1', name: 'Quiz 1', assignment: { is_published: true, release_at: null } },
    ]);
    const items = await getRecentlyViewedByUser({
      userId: 'u',
      classroomId: 'c',
      includeDrafts: false,
      ...baseArgs,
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
      userId: 'u',
      classroomId: 'c',
      includeDrafts: true,
      ...baseArgs,
    });
    expect(items).toHaveLength(1);
  });
});

describe('getRecentlyEditedByUser — scoping', () => {
  it('reads only the caller’s own user id, A vs B', async () => {
    mocks.auditLogFindMany.mockResolvedValue([]);
    await getRecentlyEditedByUser({ userId: 'user-a', classroomId: 'class-x', ...baseArgs });
    await getRecentlyEditedByUser({ userId: 'user-b', classroomId: 'class-x', ...baseArgs });
    const userIds = mocks.auditLogFindMany.mock.calls.map(
      c => (c[0] as { where: { user_id: string } }).where.user_id
    );
    expect(userIds).toEqual(['user-a', 'user-b']);
  });

  it('reads only the given classroom, X vs Y', async () => {
    mocks.auditLogFindMany.mockResolvedValue([]);
    await getRecentlyEditedByUser({ userId: 'user-a', classroomId: 'class-x', ...baseArgs });
    await getRecentlyEditedByUser({ userId: 'user-a', classroomId: 'class-y', ...baseArgs });
    const classroomIds = mocks.auditLogFindMany.mock.calls.map(
      c => (c[0] as { where: { classroom_id: string } }).where.classroom_id
    );
    expect(classroomIds).toEqual(['class-x', 'class-y']);
  });

  it('only asks for CREATE/UPDATE rows among the five content resource types', async () => {
    mocks.auditLogFindMany.mockResolvedValue([]);
    await getRecentlyEditedByUser({ userId: 'u', classroomId: 'c', ...baseArgs });
    const where = (
      mocks.auditLogFindMany.mock.calls[0][0] as {
        where: { resource_type: { in: string[] }; action: { in: string[] } };
      }
    ).where;
    expect(where.action.in.sort()).toEqual(['CREATE', 'UPDATE']);
    expect(where.resource_type.in.sort()).toEqual([
      'ASSIGNMENT',
      'FORMS',
      'PAGES',
      'QUIZ',
      'SLIDES',
    ]);
  });
});

describe('getRecentlyEditedByUser — resolving titles', () => {
  it('maps each audit resource_type to its own kind and resolves the title', async () => {
    mocks.auditLogFindMany.mockResolvedValue(auditRow('PAGES', 'page-1'));
    mocks.pageFindMany.mockResolvedValue([{ id: 'page-1', title: 'Edited Page' }]);
    const items = await getRecentlyEditedByUser({ userId: 'u', classroomId: 'c', ...baseArgs });
    expect(items).toEqual([
      expect.objectContaining({ kind: 'page', id: 'page-1', title: 'Edited Page' }),
    ]);
  });

  it('resolves an edited form by the id its audit row carries, linking to its slug', async () => {
    mocks.auditLogFindMany.mockResolvedValue(auditRow('FORMS', 'form-id-1'));
    mocks.formFindMany.mockResolvedValue([{ id: 'form-id-1', slug: 'intake', title: 'Intake' }]);
    const items = await getRecentlyEditedByUser({ userId: 'u', classroomId: 'c', ...baseArgs });
    expect(items).toEqual([
      expect.objectContaining({ kind: 'form', title: 'Intake', external: true }),
    ]);
    expect(items[0].href).toMatch(/\/forms\/intake$/);
    expect(mocks.formFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ slug: { in: ['form-id-1'] } }, { id: { in: ['form-id-1'] } }],
          classroom_id: 'c',
        }),
      })
    );
  });

  it('always resolves a draft page — this card is owner-only, always includeDrafts', async () => {
    mocks.auditLogFindMany.mockResolvedValue(auditRow('PAGES', 'page-1'));
    mocks.pageFindMany.mockResolvedValue([{ id: 'page-1', title: 'Draft Page' }]);
    const items = await getRecentlyEditedByUser({ userId: 'u', classroomId: 'c', ...baseArgs });
    expect(items).toHaveLength(1);
    expect(mocks.pageFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ is_draft: undefined }) })
    );
  });

  it('a duplicate (kind, id) pair across several audit rows counts once, keeping the newest', async () => {
    mocks.auditLogFindMany.mockResolvedValue([
      { resource_type: 'PAGES', resource_id: 'page-1', updated_at: new Date('2026-01-05') },
      { resource_type: 'PAGES', resource_id: 'page-1', updated_at: new Date('2026-01-01') },
    ]);
    mocks.pageFindMany.mockResolvedValue([{ id: 'page-1', title: 'Edited Page' }]);
    const items = await getRecentlyEditedByUser({ userId: 'u', classroomId: 'c', ...baseArgs });
    expect(items).toHaveLength(1);
    expect(items[0].editedAt).toEqual(new Date('2026-01-05'));
  });

  it('drops a row whose content no longer resolves, rather than showing it with no title', async () => {
    mocks.auditLogFindMany.mockResolvedValue(auditRow('ASSIGNMENT', 'a-deleted'));
    mocks.assignmentFindMany.mockResolvedValue([]);
    const items = await getRecentlyEditedByUser({ userId: 'u', classroomId: 'c', ...baseArgs });
    expect(items).toEqual([]);
  });

  it('a row with no resource_id is ignored', async () => {
    mocks.auditLogFindMany.mockResolvedValue([
      { resource_type: 'PAGES', resource_id: null, updated_at: new Date() },
    ]);
    const items = await getRecentlyEditedByUser({ userId: 'u', classroomId: 'c', ...baseArgs });
    expect(items).toEqual([]);
  });
});

describe('getRecentlyViewedByUser — a learner with no git account', () => {
  const opened = (type: 'REPO' | 'QUIZ') => ({
    id: 'a1',
    title: 'PS1',
    type,
    is_published: true,
    release_at: null,
    repository: type === 'REPO' ? { is_published: true } : null,
    form: null,
  });
  const read = (includeDrafts = false) =>
    getRecentlyViewedByUser({ userId: 'u', classroomId: 'c', includeDrafts, ...baseArgs });

  beforeEach(() => {
    mocks.resourceViewFindMany.mockResolvedValue(viewRow('assignments/a1'));
    mocks.isLaunchOnlyUser.mockResolvedValue(true);
  });

  it('lists a repository assignment with no link, saying it needs one', async () => {
    mocks.assignmentFindMany.mockResolvedValue([opened('REPO')]);
    const [item] = await read();
    expect(mocks.isLaunchOnlyUser).toHaveBeenCalledWith('u');
    expect(item).toMatchObject({ title: 'PS1', href: null, needsGitAccount: true });
  });

  it('keeps the link on any other assignment', async () => {
    mocks.assignmentFindMany.mockResolvedValue([opened('QUIZ')]);
    const [item] = await read();
    expect(item.href).toBe('/student/cs1/assignments/a1?from=dashboard');
    expect(item.needsGitAccount).toBeUndefined();
  });

  it('keeps it for a learner with a git account', async () => {
    mocks.isLaunchOnlyUser.mockResolvedValue(false);
    mocks.assignmentFindMany.mockResolvedValue([opened('REPO')]);
    const [item] = await read();
    expect(item.href).toBe('/student/cs1/assignments/a1?from=dashboard');
    expect(item.needsGitAccount).toBeUndefined();
  });

  it('is not asked for staff', async () => {
    mocks.assignmentFindMany.mockResolvedValue([opened('REPO')]);
    await read(true);
    expect(mocks.isLaunchOnlyUser).not.toHaveBeenCalled();
  });
});

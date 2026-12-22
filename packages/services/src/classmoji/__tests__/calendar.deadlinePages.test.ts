/**
 * Pins the page/slide narrowing on the deadline leg of the calendar.
 *
 * `getDeadlinesForRange` attaches the pages and slides linked to an
 * assignment. Both are the same kind of resource here and both carry an
 * `is_draft` flag, so both relations key their filter off the same
 * `canSeeDrafts` option: the default (false) asks for published content only,
 * and the staff calendars, which pass true, keep the whole set.
 *
 * `canSeeDrafts` is deliberately NOT `includeUnpublished`. That one answers a
 * different question — whether an unpublished assignment gets a deadline of its
 * own — and the two are free to diverge even though every caller happens to
 * pass the same value for both today.
 *
 * The event-link leg goes through `mapLinksToDisplayFormat` instead; what it
 * shows whom is pinned in calendar.displayShape.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const assignmentFindMany = vi.fn();
const isLaunchOnlyUser = vi.fn();

vi.mock('../launchOnly.ts', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => isLaunchOnlyUser(...a),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    assignment: { findMany: assignmentFindMany },
  }),
}));

const { getDeadlinesForRange } = await import('../calendar.service.ts');

const START = new Date('2026-09-01T00:00:00Z');
const END = new Date('2026-09-30T00:00:00Z');

/** The relation nodes the query asked for. */
const include = () => assignmentFindMany.mock.calls[0][0].include;

beforeEach(() => {
  vi.clearAllMocks();
  assignmentFindMany.mockResolvedValue([]);
  isLaunchOnlyUser.mockResolvedValue(false);
});

describe('getDeadlinesForRange', () => {
  it('asks for published pages and slides alike by default', async () => {
    await getDeadlinesForRange('class-1', START, END);

    expect(include().pages.where).toEqual({ page: { is_draft: false } });
    expect(include().slides.where).toEqual({ slide: { is_draft: false } });
  });

  it('keeps the ordering and the linked row alongside the filter', async () => {
    await getDeadlinesForRange('class-1', START, END);

    expect(include().pages).toEqual({
      where: { page: { is_draft: false } },
      // `is_draft` is selected on both relations: a draft the viewer IS allowed
      // to see has to be shown as one, and that flag is what says so.
      include: { page: { select: { id: true, title: true, is_draft: true } } },
      orderBy: { order: 'asc' },
    });
    expect(include().slides.include).toEqual({
      slide: { select: { id: true, title: true, is_draft: true } },
    });
  });

  it('leaves both relations unfiltered for a viewer who may see drafts', async () => {
    // The admin and assistant calendars pass this; their view is unchanged.
    await getDeadlinesForRange('class-1', START, END, null, true, { canSeeDrafts: true });

    expect(include().pages.where).toBeUndefined();
    expect(include().slides.where).toBeUndefined();
  });

  it('still narrows both relations when only unpublished ASSIGNMENTS were asked for', async () => {
    // The two arguments answer different questions. Asking to see an
    // unpublished assignment's deadline says nothing about who may read the
    // draft material hanging off it, so that filter stays on.
    await getDeadlinesForRange('class-1', START, END, null, true);

    expect(include().pages.where).toEqual({ page: { is_draft: false } });
    expect(include().slides.where).toEqual({ slide: { is_draft: false } });
  });
});

describe('getDeadlinesForRange — a learner with no git account', () => {
  const due = (type: 'REPO' | 'FORM') => ({
    id: `a-${type}`,
    title: 'PS1',
    type,
    is_published: true,
    release_at: null,
    student_deadline: new Date('2026-09-10T00:00:00Z'),
    module: {
      title: 'Week 1',
      classroom: { git_namespace: null, git_organization: { login: 'org', provider: 'GITHUB' } },
    },
    repository: type === 'REPO' ? { id: 'r1', title: 'PS1', is_published: true } : null,
    form: type === 'FORM' ? { status: 'PUBLISHED' } : null,
    pages: [{ page: { id: 'p1', title: 'Spec', is_draft: false } }],
    slides: [{ slide: { id: 's1', title: 'Deck', is_draft: false } }],
    git_repo_assignments: [{ provider_issue_number: 3, git_repo: { name: 'ps1-ada' } }],
  });

  beforeEach(() => assignmentFindMany.mockResolvedValue([due('REPO'), due('FORM')]));

  it('says a repository deadline needs one, with no page, deck or issue link', async () => {
    isLaunchOnlyUser.mockResolvedValue(true);
    const [repo, form] = await getDeadlinesForRange('class-1', START, END, 'learner');
    expect(isLaunchOnlyUser).toHaveBeenCalledWith('learner');
    expect(repo).toMatchObject({
      title: 'Due: PS1',
      needs_git_account: true,
      pages: [],
      slides: [],
      github_issue_url: null,
    });
    // Any other deadline keeps its own.
    expect(form.needs_git_account).toBeUndefined();
    expect(form.pages).toHaveLength(1);
  });

  it('leaves a learner with a git account theirs', async () => {
    const [repo] = await getDeadlinesForRange('class-1', START, END, 'student');
    expect(repo.needs_git_account).toBeUndefined();
    expect(repo.pages).toHaveLength(1);
    expect(repo.github_issue_url).toContain('/ps1-ada/issues/3');
  });

  it('asks about nobody when no viewer is named (the feed, the staff reads)', async () => {
    await getDeadlinesForRange('class-1', START, END);
    expect(isLaunchOnlyUser).not.toHaveBeenCalled();
  });
});

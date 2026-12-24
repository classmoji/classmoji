/**
 * The REPO assignment "instructions" screen's loader: every click choke
 * point (studentCoursework.service, studentTree.tsx, UpNextCard) now opens
 * this route instead of the git host, so it is where "does this assignment
 * resolve to a page, or fall back?" is actually decided.
 *
 *   - a resolved page (the pinned instructions page, else the first linked
 *     page by link order — draft-inclusive, same query as the staff grading
 *     view) is handed to the view as `primaryPage`, UNLESS it is still a
 *     draft: a draft pick is never substituted with a different, lower-
 *     priority linked page, it resolves to `primaryPage: null` instead —
 *     the view's own fallback card, never a dead end, and never a page the
 *     teacher didn't intend as the instructions;
 *   - 0 linked pages (or every one still a draft) resolves the same way;
 *   - 2+ linked pages, none of them the pick, resolves to the first by the
 *     (order, created_at) heuristic — never null, never ambiguous in data
 *     terms, whatever came first.
 *
 * QUIZ/FORM assignments, one from another classroom, an unpublished one, and
 * one not yet open to students (repository still a draft) all redirect back
 * to the Assignments list — the same "missing" answer a hidden row gets
 * everywhere else, never a distinguishable 404.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  loadQuizzesVisible: vi.fn(),
  loadPagesNav: vi.fn(),
  listPublishedAssignments: vi.fn(),
  listForStudent: vi.fn(),
  findFirstLinkedByAssignmentIds: vi.fn(),
  linkedMaterials: vi.fn(),
  isLaunchOnlyUser: vi.fn(),
}));

vi.mock('@classmoji/services/launch-only', () => ({
  isLaunchOnlyUser: (...a: unknown[]) => mocks.isLaunchOnlyUser(...a),
}));
vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
}));
vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: (...a: unknown[]) => mocks.loadQuizzesVisible(...a),
}));
vi.mock('~/utils/pagesNav.server', () => ({
  loadPagesNav: (...a: unknown[]) => mocks.loadPagesNav(...a),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    studentCoursework: {
      listPublishedAssignments: (...a: unknown[]) => mocks.listPublishedAssignments(...a),
      listForStudent: (...a: unknown[]) => mocks.listForStudent(...a),
      linkedMaterials: (...a: unknown[]) => mocks.linkedMaterials(...a),
    },
    page: {
      findFirstLinkedByAssignmentIds: (...a: unknown[]) =>
        mocks.findFirstLinkedByAssignmentIds(...a),
    },
  },
}));

// The loader is what is under test; the view layer only needs to import.
vi.mock('~/components/features/pages', () => ({
  PageViewPanel: () => null,
  sitePageUrl: () => '',
}));
vi.mock('~/components/features/assignments/CourseworkTags', () => ({
  CourseworkStatusPill: () => null,
  CourseworkTypeTag: () => null,
  opensLabel: () => '',
}));
vi.mock('~/components/ui/display/Emoji', () => ({ default: () => null }));
vi.mock('~/components/features/ask-moji/viewing', () => ({ useAskMojiViewing: () => {} }));
vi.mock('~/hooks/useGitWeb', () => ({
  useGitWeb: () => ({ label: 'Github', terms: { repo: 'repository', issue: 'issue' } }),
}));

const route = await import('../route.tsx');

const CLASS_SLUG = 'cs52-26f';

const loaderArgs = (assignmentId = 'a-1') =>
  ({
    params: { class: CLASS_SLUG, id: assignmentId },
    request: new Request(`http://localhost/student/${CLASS_SLUG}/assignments/${assignmentId}`),
  }) as unknown as Parameters<typeof route.loader>[0];

const ASSIGNMENT_REPO = {
  id: 'a-1',
  type: 'REPO',
  title: 'Lab 1',
  is_published: true,
  is_extra_credit: false,
  release_at: null,
  student_deadline: new Date('2026-10-12T00:00:00Z'),
  closes_at: null,
  tokens_per_hour: null,
  quiz_id: null,
  form_id: null,
  module: { id: 'mod-1', title: 'Week 1' },
  repository: {
    is_published: true,
    type: 'INDIVIDUAL',
    slug: 'lab-1',
    team_formation_mode: null,
  },
  form: null,
};

const SUBMITTED_ROW = {
  assignmentId: 'a-1',
  status: 'NOT_SUBMITTED',
  deadline: '2026-10-12T00:00:00.000Z',
  numLateHours: 0,
  isLateOverride: false,
  repo: {
    repositoryTitle: 'lab-1-ada',
    repoUrl: 'https://github.com/org/lab-1-ada',
    issueUrl: 'https://github.com/org/lab-1-ada/issues/3',
    commitCount: 4,
    gradesReleased: false,
    grades: [],
  },
};

/** The loader's resolved payload (a REPO assignment it didn't redirect away from). */
const loadOk = async (assignmentId = 'a-1') => {
  const result = await route.loader(loaderArgs(assignmentId));
  if (result instanceof Response) throw new Error('expected a payload, got a Response');
  return result;
};

/** The loader's thrown redirect (QUIZ/FORM, not found, or not yet open to students). */
const loadRedirect = async (assignmentId = 'a-1'): Promise<Response> => {
  try {
    await route.loader(loaderArgs(assignmentId));
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
  throw new Error('expected the loader to throw a Response');
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.assertClassroomAccess.mockResolvedValue({
    userId: 'student-1',
    classroom: { id: 'class-1', slug: CLASS_SLUG, git_organization: { login: 'org' } },
    membership: { role: 'STUDENT' },
  });
  mocks.loadQuizzesVisible.mockResolvedValue(true);
  mocks.listPublishedAssignments.mockResolvedValue([ASSIGNMENT_REPO]);
  mocks.listForStudent.mockResolvedValue([SUBMITTED_ROW]);
  mocks.findFirstLinkedByAssignmentIds.mockResolvedValue({});
  mocks.linkedMaterials.mockResolvedValue(new Map());
  mocks.loadPagesNav.mockResolvedValue({ siteOrigin: null, siteSlugByPageId: {} });
  mocks.isLaunchOnlyUser.mockResolvedValue(false);
});

describe('assignment instructions loader — a learner with no git account', () => {
  it('sends the notice flag and no repository, issue, team, page or deck', async () => {
    mocks.isLaunchOnlyUser.mockResolvedValue(true);
    mocks.findFirstLinkedByAssignmentIds.mockResolvedValue({
      'a-1': { id: 'p-spec', title: 'Lab 1 spec' },
    });
    mocks.linkedMaterials.mockResolvedValue(
      new Map([['a-1', [{ kind: 'SLIDE', id: 's-1', title: 'Lecture' }]]])
    );

    const payload = await loadOk();

    expect(mocks.isLaunchOnlyUser).toHaveBeenCalledWith('student-1');
    expect(payload).toMatchObject({
      needsGitAccount: true,
      repo: null,
      teamHref: null,
      primaryPage: null,
      otherPages: [],
      slideDecks: [],
    });
    expect(mocks.findFirstLinkedByAssignmentIds).not.toHaveBeenCalled();
    expect(mocks.linkedMaterials).not.toHaveBeenCalled();
    expect(JSON.stringify(payload)).not.toContain('github.com');
  });

  it('withholds the team link from a PREPARING row too', async () => {
    mocks.isLaunchOnlyUser.mockResolvedValue(true);
    mocks.listForStudent.mockResolvedValue([
      {
        ...SUBMITTED_ROW,
        status: 'PREPARING',
        repo: undefined,
        teamHref: '/student/cs52-26f/repos/lab-1/team',
      },
    ]);

    const payload = await loadOk();

    expect(payload.teamHref).toBeNull();
    expect(payload.needsGitAccount).toBe(true);
  });

  it('gives a learner with a git account the repository as before', async () => {
    const payload = await loadOk();

    expect(payload.needsGitAccount).toBe(false);
    expect(payload.repo?.repoUrl).toBe('https://github.com/org/lab-1-ada');
  });
});

describe('assignment instructions loader — resolving the page', () => {
  it('hands the view the one resolved PUBLISHED page', async () => {
    mocks.findFirstLinkedByAssignmentIds.mockResolvedValue({
      'a-1': { id: 'p-spec', title: 'Lab 1 spec' },
    });

    const payload = await loadOk();

    expect(payload).toMatchObject({
      primaryPage: { id: 'p-spec', title: 'Lab 1 spec' },
    });
    expect(mocks.findFirstLinkedByAssignmentIds).toHaveBeenCalledWith(
      ['a-1'],
      expect.objectContaining({ classroomId: 'class-1' })
    );
    expect(mocks.findFirstLinkedByAssignmentIds.mock.calls[0][1]).not.toHaveProperty(
      'publishedOnly'
    );
  });

  it('resolves to null — never substituting a different page — when the pick is still a draft', async () => {
    mocks.findFirstLinkedByAssignmentIds.mockResolvedValue({
      'a-1': { id: 'p-spec', title: 'Lab 1 spec', is_draft: true },
    });

    const payload = await loadOk();

    expect(payload.primaryPage).toBeNull();
  });

  it('resolves to null — the fallback card — with no linked page at all', async () => {
    mocks.findFirstLinkedByAssignmentIds.mockResolvedValue({});

    const payload = await loadOk();

    expect(payload.primaryPage).toBeNull();
    expect(payload.repo?.issueUrl).toBe('https://github.com/org/lab-1-ada/issues/3');
  });

  it('resolves to the first of several linked pages, never null — never a dead end', async () => {
    // findFirstLinkedByAssignmentIds already applies the (order, created_at)
    // heuristic; the loader only has to trust and forward its answer.
    mocks.findFirstLinkedByAssignmentIds.mockResolvedValue({
      'a-1': { id: 'p-first', title: 'Linked first' },
    });

    const payload = await loadOk();

    expect(payload.primaryPage).toEqual({ id: 'p-first', title: 'Linked first' });
  });

  it('never looks up a page for a SCHEDULED row: nothing shows but the notice', async () => {
    mocks.listForStudent.mockResolvedValue([
      {
        assignmentId: 'a-1',
        status: 'SCHEDULED',
        opensAt: '2026-11-01T00:00:00.000Z',
        teamHref: null,
        deadline: null,
      },
    ]);

    const payload = await loadOk();

    expect(payload.primaryPage).toBeNull();
    expect(mocks.findFirstLinkedByAssignmentIds).not.toHaveBeenCalled();
  });

  it('never looks up a page for a PREPARING row still waiting on a team', async () => {
    mocks.listForStudent.mockResolvedValue([
      {
        assignmentId: 'a-1',
        status: 'PREPARING',
        opensAt: null,
        teamHref: '/student/cs52-26f/repos/lab-1/team',
        deadline: null,
      },
    ]);

    const payload = await loadOk();

    expect(payload.primaryPage).toBeNull();
    expect(mocks.findFirstLinkedByAssignmentIds).not.toHaveBeenCalled();
  });

  it('still looks up the page for a plain PREPARING row (no repo yet, but no team blocker either): it reads like any other open assignment', async () => {
    mocks.listForStudent.mockResolvedValue([
      { assignmentId: 'a-1', status: 'PREPARING', opensAt: null, teamHref: null, deadline: null },
    ]);
    mocks.findFirstLinkedByAssignmentIds.mockResolvedValue({
      'a-1': { id: 'p-spec', title: 'Lab 1 spec' },
    });

    const payload = await loadOk();

    expect(payload.primaryPage).toEqual({ id: 'p-spec', title: 'Lab 1 spec' });
    expect(mocks.findFirstLinkedByAssignmentIds).toHaveBeenCalledWith(
      ['a-1'],
      expect.objectContaining({ classroomId: 'class-1' })
    );
  });
});

describe('assignment instructions loader — the other linked pages and decks', () => {
  it('excludes the primary page from otherPages, and lists decks separately', async () => {
    mocks.findFirstLinkedByAssignmentIds.mockResolvedValue({
      'a-1': { id: 'p-primary', title: 'Primary' },
    });
    mocks.linkedMaterials.mockResolvedValue(
      new Map([
        [
          'a-1',
          [
            { kind: 'PAGE', id: 'p-primary', title: 'Primary' },
            { kind: 'PAGE', id: 'p-extra', title: 'Extra reading' },
            { kind: 'SLIDE', id: 'd-1', title: 'Slides 1' },
          ],
        ],
      ])
    );

    const payload = await loadOk();

    expect(payload.otherPages).toEqual([
      expect.objectContaining({ kind: 'PAGE', id: 'p-extra', title: 'Extra reading' }),
    ]);
    expect(payload.slideDecks).toEqual([
      expect.objectContaining({ kind: 'SLIDE', id: 'd-1', title: 'Slides 1' }),
    ]);
  });

  it('is empty with nothing else linked', async () => {
    mocks.linkedMaterials.mockResolvedValue(
      new Map([['a-1', [{ kind: 'PAGE', id: 'p-primary', title: 'Primary' }]]])
    );
    mocks.findFirstLinkedByAssignmentIds.mockResolvedValue({
      'a-1': { id: 'p-primary', title: 'Primary' },
    });

    const payload = await loadOk();

    expect(payload.otherPages).toEqual([]);
    expect(payload.slideDecks).toEqual([]);
  });

  it('lists every published page when the pick is a draft — nothing is excluded, since nothing is shown as primary', async () => {
    mocks.findFirstLinkedByAssignmentIds.mockResolvedValue({
      'a-1': { id: 'p-draft-pin', title: 'Draft pin', is_draft: true },
    });
    mocks.linkedMaterials.mockResolvedValue(
      new Map([
        [
          'a-1',
          [
            { kind: 'PAGE', id: 'p-published', title: 'Published reading' },
            { kind: 'SLIDE', id: 'd-1', title: 'Slides 1' },
          ],
        ],
      ])
    );

    const payload = await loadOk();

    expect(payload.primaryPage).toBeNull();
    expect(payload.otherPages).toEqual([
      expect.objectContaining({ kind: 'PAGE', id: 'p-published', title: 'Published reading' }),
    ]);
    expect(payload.slideDecks).toEqual([
      expect.objectContaining({ kind: 'SLIDE', id: 'd-1', title: 'Slides 1' }),
    ]);
  });

  it('never looks it up for a SCHEDULED row', async () => {
    mocks.listForStudent.mockResolvedValue([
      {
        assignmentId: 'a-1',
        status: 'SCHEDULED',
        opensAt: '2026-11-01T00:00:00.000Z',
        teamHref: null,
        deadline: null,
      },
    ]);

    const payload = await loadOk();

    expect(payload.otherPages).toEqual([]);
    expect(payload.slideDecks).toEqual([]);
    expect(mocks.linkedMaterials).not.toHaveBeenCalled();
  });
});

describe('assignment instructions loader — REPO only, scoped by classroom', () => {
  it('redirects a QUIZ assignment back to the Assignments list, untouched', async () => {
    mocks.listPublishedAssignments.mockResolvedValue([{ ...ASSIGNMENT_REPO, type: 'QUIZ' }]);

    const response = await loadRedirect();

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(
      `/student/${CLASS_SLUG}/assignments?assignment=a-1`
    );
  });

  it('redirects a FORM assignment back to the Assignments list, untouched', async () => {
    mocks.listPublishedAssignments.mockResolvedValue([{ ...ASSIGNMENT_REPO, type: 'FORM' }]);

    const response = await loadRedirect();

    expect(response.status).toBe(302);
  });

  it('redirects an id this classroom has no published assignment for', async () => {
    mocks.listPublishedAssignments.mockResolvedValue([]);

    const response = await loadRedirect('other-classroom-id');

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(
      `/student/${CLASS_SLUG}/assignments?assignment=other-classroom-id`
    );
  });

  it('redirects a REPO assignment not yet open to students (repository still a draft)', async () => {
    mocks.listPublishedAssignments.mockResolvedValue([
      { ...ASSIGNMENT_REPO, repository: { ...ASSIGNMENT_REPO.repository, is_published: false } },
    ]);

    const response = await loadRedirect();

    expect(response.status).toBe(302);
  });

  it('scopes listPublishedAssignments to the gate’s own classroom id, never a client-sent one', async () => {
    await loadOk();

    expect(mocks.listPublishedAssignments).toHaveBeenCalledWith('class-1');
  });
});

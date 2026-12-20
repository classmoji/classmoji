/**
 * The assignment page's feedback per row (served under /admin, /teacher and
 * /assistant):
 *
 *   - Where feedback goes In Classmoji, the texts are read in one call, for
 *     the session's user, in the gated classroom, for the submissions on the
 *     page; a row without a submission carries none.
 *   - Under any other place nothing is read: a text left from In Classmoji
 *     never reaches the page.
 *   - The viewer's own submission carries no text while unreleased; once
 *     released it carries the text (read-only on the page: isOwnSubmission).
 *   - Whether the viewer may write it: the classroom takes changes, and they
 *     are not viewing as someone.
 *   - The page's one VIEW row covers the read; nothing else is recorded.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  recordView: vi.fn(),
  findByIdInClassroom: vi.fn(),
  findByRepository: vi.fn(),
  findManyForStaff: vi.fn(),
  addClassroomAuditLog: vi.fn(),
}));

vi.mock('~/utils/viewAudit.server', () => ({
  recordView: (...a: unknown[]) => mocks.recordView(...a),
}));
vi.mock('~/utils/helpers', () => ({
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomTeachingTeam: (...a: unknown[]) => mocks.gate(...a),
  assertClassroomMutationAllowed: vi.fn(),
}));
vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: vi.fn(async () => true),
  quizzesVisibleOrThrow: vi.fn(async () => true),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    assignment: {
      findByIdInClassroom: (...a: unknown[]) => mocks.findByIdInClassroom(...a),
      listForClassroom: vi.fn(async () => []),
    },
    module: {
      findByClassroomSlug: vi.fn(async () => []),
      getCandidateContent: vi.fn(async () => ({ quizzes: [], forms: [] })),
    },
    page: { findFirstLinkedByAssignmentIds: vi.fn(async () => ({})) },
    repository: { findByClassroomId: vi.fn(async () => []) },
    gitRepo: { findByRepository: (...a: unknown[]) => mocks.findByRepository(...a) },
    autogradingTest: { findByRepositoryId: vi.fn(async () => []) },
    autogradingResult: { findLatestByGitRepoIds: vi.fn(async () => new Map()) },
    classroomMembership: { findUsersByRoles: vi.fn(async () => []) },
    gitRepoAssignmentGrader: { findAssignableGraders: vi.fn(async () => []) },
    emojiMapping: { findByClassroomId: vi.fn(async () => []) },
    classroom: { getClassroomSettingsForServer: vi.fn(async () => ({})) },
    submissionFeedback: {
      findManyForStaff: (...a: unknown[]) => mocks.findManyForStaff(...a),
    },
    regradeRequest: {
      openForGradebook: vi.fn(async () => ({ submissions: {}, quizzes: {} })),
      findOpenByGitRepoAssignmentIds: vi.fn(async () => new Map()),
      findLatestByGitRepoAssignmentIds: vi.fn(async () => new Map()),
    },
  },
  HelperService: {},
}));

// Only the loader is under test; the view layer only needs to import.
vi.mock('~/components', () => ({ SearchInput: () => null }));
vi.mock('~/components/features/assignments/AssignmentFormModal', () => ({ default: () => null }));
vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({}) }));
vi.mock('../SubmissionsTable', () => ({ default: () => null, matchesFilter: () => true }));

const route = await import('../route.tsx');

const assignment = (feedback_place: string) => ({
  id: 'asg-1',
  type: 'REPO',
  feedback_place,
  quiz: null,
  form: null,
  repository: { id: 'repo-1', type: 'INDIVIDUAL' },
});

/** Three student repos: two with this assignment's submission, one without. */
const GIT_REPOS = [
  { id: 'gr-ada', name: 'lab-ada', assignments: [{ id: 'sub-ada', assignment_id: 'asg-1' }] },
  { id: 'gr-ta', name: 'lab-ta', assignments: [{ id: 'sub-ta', assignment_id: 'asg-1' }] },
  { id: 'gr-bob', name: 'lab-bob', assignments: [{ id: 'sub-other', assignment_id: 'asg-2' }] },
];

const read = (id: string, overrides: Record<string, unknown> = {}) => ({
  gitRepoAssignmentId: id,
  isOwnSubmission: false,
  withheld: false,
  feedback: {
    gitRepoAssignmentId: id,
    body: `Text for ${id}`,
    author: { id: 'ta-9', name: 'TA Nine' },
    createdAt: new Date('2026-12-01T10:00:00Z'),
    updatedAt: new Date('2026-12-02T15:30:00Z'),
  },
  ...overrides,
});

const load = async (path = '/assistant/cs-1/assignments/asg-1') =>
  (await route.loader({
    params: { class: 'cs-1', id: 'asg-1' },
    request: new Request(`http://localhost${path}`),
  } as unknown as Parameters<typeof route.loader>[0])) as {
    repos: Array<{ id: string; staff_feedback: unknown }>;
    canWriteFeedback: boolean;
  };

const gateAs = (overrides: Record<string, unknown> = {}) =>
  mocks.gate.mockResolvedValue({
    userId: 'ta-9',
    classroom: { id: 'class-1', slug: 'cs-1', status: 'ACTIVE' },
    membership: { role: 'ASSISTANT' },
    impersonatedBy: null,
    ...overrides,
  });

beforeEach(() => {
  vi.clearAllMocks();
  gateAs();
  mocks.findByIdInClassroom.mockResolvedValue(assignment('IN_APP'));
  mocks.findByRepository.mockResolvedValue(GIT_REPOS);
  mocks.findManyForStaff.mockResolvedValue(
    new Map([
      ['sub-ada', read('sub-ada')],
      // The viewer is this repo's student (staff enrolled in their own class).
      ['sub-ta', read('sub-ta', { isOwnSubmission: true })],
    ])
  );
});

const feedbackOf = (data: Awaited<ReturnType<typeof load>>, repoId: string) =>
  data.repos.find(r => r.id === repoId)!.staff_feedback;

describe('assignment page loader — feedback', () => {
  it('In Classmoji: one read of the page’s submissions, for the session user, in the gated classroom', async () => {
    const data = await load();

    expect(mocks.findManyForStaff).toHaveBeenCalledExactlyOnceWith({
      classroomId: 'class-1',
      gitRepoAssignmentIds: ['sub-ada', 'sub-ta'],
      viewerId: 'ta-9',
    });
    expect(feedbackOf(data, 'gr-ada')).toEqual({
      text: 'Text for sub-ada',
      authorName: 'TA Nine',
      updatedAt: '2026-12-02T15:30:00.000Z',
      isOwnSubmission: false,
      withheld: false,
    });
    expect(feedbackOf(data, 'gr-bob')).toBeNull();
  });

  it("carries the viewer's own submission's text once released, marked as theirs", async () => {
    const data = await load();
    expect(feedbackOf(data, 'gr-ta')).toMatchObject({
      text: 'Text for sub-ta',
      isOwnSubmission: true,
      withheld: false,
    });
  });

  it("withholds the viewer's own unreleased submission", async () => {
    mocks.findManyForStaff.mockResolvedValue(
      new Map([
        ['sub-ta', read('sub-ta', { isOwnSubmission: true, withheld: true, feedback: null })],
      ])
    );
    const data = await load();
    expect(feedbackOf(data, 'gr-ta')).toEqual({
      text: null,
      authorName: null,
      updatedAt: null,
      isOwnSubmission: true,
      withheld: true,
    });
  });

  it.each(['ISSUE', 'PULL_REQUEST'])(
    'feedback on the %s: nothing is read, so a leftover text never ships',
    async place => {
      mocks.findByIdInClassroom.mockResolvedValue(assignment(place));
      const data = await load();
      expect(mocks.findManyForStaff).not.toHaveBeenCalled();
      expect(data.repos.every(r => r.staff_feedback === null)).toBe(true);
      expect(JSON.stringify(data)).not.toContain('Text for');
    }
  );

  it('records the page’s one VIEW row and nothing else for the texts', async () => {
    await load();
    expect(mocks.recordView).toHaveBeenCalledTimes(1);
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });
});

describe('assignment page loader — who may write feedback', () => {
  it('the teaching team, where the classroom takes changes', async () => {
    expect((await load()).canWriteFeedback).toBe(true);
  });

  it('not in a LOCKED classroom (but its owner may)', async () => {
    gateAs({ classroom: { id: 'class-1', slug: 'cs-1', status: 'LOCKED' } });
    expect((await load()).canWriteFeedback).toBe(false);
    gateAs({
      classroom: { id: 'class-1', slug: 'cs-1', status: 'LOCKED' },
      membership: { role: 'OWNER' },
    });
    expect((await load('/admin/cs-1/assignments/asg-1')).canWriteFeedback).toBe(true);
  });

  it('not while viewing as someone', async () => {
    gateAs({ impersonatedBy: 'admin-7' });
    expect((await load()).canWriteFeedback).toBe(false);
  });
});

/**
 * The grader pool the assignment page and the repository page return. Both
 * are served to the whole teaching team (the repository page under
 * /assistant; the assignment page under /admin, /teacher and /assistant), and
 * the grader picker reads each grader's id, login and name — which is what
 * the pool holds.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const GRADER_ROW = {
  id: 'ta-1',
  login: 'ta-login',
  name: 'TA Name',
  email: 'ta@example.edu',
  is_grader: true,
  has_accepted_invite: true,
};
/** An owner outside the pool: assignable by hand (#1060). */
const OWNER_ROW = { ...GRADER_ROW, id: 'owner-1', login: 'owner', name: 'Owner', is_grader: false };

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  findUsersByRoles: vi.fn(),
  findAssignableGraders: vi.fn(),
  recordView: vi.fn(),
}));

vi.mock('~/utils/viewAudit.server', () => ({
  recordView: (...a: unknown[]) => mocks.recordView(...a),
}));
vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomTeachingTeam: (...a: unknown[]) => mocks.gate(...a),
  requireClassroomAdmin: (...a: unknown[]) => mocks.gate(...a),
  assertClassroomMutationAllowed: vi.fn(),
}));

vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: vi.fn(async () => true),
  quizzesVisibleOrThrow: vi.fn(async () => true),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    // The late-penalty setting the grading screens read (the one number they send).
    classroom: { getClassroomSettingsForServer: vi.fn(async () => null) },
    // The assignment's instructions page (none here), keyed by assignment id.
    page: { findFirstLinkedByAssignmentIds: vi.fn(async () => ({})) },
    assignment: {
      findByIdInClassroom: vi.fn(async () => ({
        id: 'asg-1',
        type: 'REPO',
        quiz: null,
        form: null,
        repository: { id: 'repo-1' },
      })),
      listForClassroom: vi.fn(async () => []),
    },
    module: {
      findByClassroomSlug: vi.fn(async () => []),
      getCandidateContent: vi.fn(async () => ({ quizzes: [], forms: [] })),
    },
    repository: {
      findByClassroomId: vi.fn(async () => []),
      findBySlugAndTitle: vi.fn(async () => ({ id: 'repo-1', pages: [], assignments: [] })),
    },
    gitRepo: { findByRepository: vi.fn(async () => []) },
    autogradingTest: { findByRepositoryId: vi.fn(async () => []) },
    // The repository page's in-app feedback texts: none here.
    submissionFeedback: { findManyForStaff: vi.fn(async () => new Map()) },
    autogradingResult: { findLatestByGitRepoIds: vi.fn(async () => new Map()) },
    classroomMembership: {
      findUsersByRoles: (...a: unknown[]) => mocks.findUsersByRoles(...a),
    },
    gitRepoAssignmentGrader: {
      findAssignableGraders: (...a: unknown[]) => mocks.findAssignableGraders(...a),
    },
    emojiMapping: { findByClassroomId: vi.fn(async () => []) },
    regradeRequest: {
      openForGradebook: vi.fn(async () => ({ submissions: {}, quizzes: {} })),
      findOpenByGitRepoAssignmentIds: vi.fn(async () => new Map()),
      findLatestByGitRepoAssignmentIds: vi.fn(async () => new Map()),
    },
  },
  HelperService: {},
}));

// Only the loaders are under test; the view layer only needs to import.
vi.mock('~/components', () => ({ SearchInput: () => null }));
vi.mock('~/components/features/assignments/AssignmentFormModal', () => ({ default: () => null }));
vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({}) }));
vi.mock('../SubmissionsTable', () => ({ default: () => null, matchesFilter: () => true }));

const assignmentRoute = await import('../route.tsx');
const { teachingTeamLoader } = await import('../../admin.$class.repos_.$title/loader.server.ts');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.gate.mockResolvedValue({
    userId: 'ta-9',
    classroom: { id: 'class-1', slug: 'cs-1', status: 'ACTIVE' },
    membership: { role: 'ASSISTANT' },
  });
  mocks.findUsersByRoles.mockResolvedValue([]);
  mocks.findAssignableGraders.mockResolvedValue([GRADER_ROW, OWNER_ROW]);
});

const expectGraderNames = (assistants: unknown) => {
  expect(mocks.findAssignableGraders).toHaveBeenCalledWith('class-1');
  expect(assistants).toEqual([
    { id: 'ta-1', login: 'ta-login', name: 'TA Name' },
    { id: 'owner-1', login: 'owner', name: 'Owner' },
  ]);
};

describe('grader pool payload', () => {
  it('the assignment page sends each grader as id, login and name', async () => {
    const data = (await assignmentRoute.loader({
      params: { class: 'cs-1', id: 'asg-1' },
      request: new Request('http://localhost/assistant/cs-1/assignments/asg-1'),
    } as unknown as Parameters<typeof assignmentRoute.loader>[0])) as { assistants: unknown };

    expectGraderNames(data.assistants);
    // The roster of submissions is recorded as viewed, for the gate's caller.
    expect(mocks.recordView).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      expect.objectContaining({
        userId: 'ta-9',
        classroom: expect.objectContaining({ id: 'class-1' }),
      }),
      {
        resourceType: 'GIT_REPO_ASSIGNMENT',
        tool: 'web:assignment.submissions',
        data: { assignment_id: 'asg-1', count: 0 },
      }
    );
  });

  it('the repository page sends each grader as id, login and name', async () => {
    const data = (await teachingTeamLoader({
      params: { class: 'cs-1', title: 'hw-1' },
      request: new Request('http://localhost/assistant/cs-1/repos/hw-1'),
    })) as { assistants: unknown };

    expectGraderNames(data.assistants);
    expect(mocks.recordView).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      expect.objectContaining({ userId: 'ta-9', membership: { role: 'ASSISTANT' } }),
      {
        resourceType: 'GIT_REPO_ASSIGNMENT',
        tool: 'web:repository.submissions',
        data: { repository_id: 'repo-1', count: 0 },
      }
    );
  });
});

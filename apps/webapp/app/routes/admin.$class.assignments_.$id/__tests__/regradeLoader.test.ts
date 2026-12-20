/**
 * The assignment page's `regrade` per row (served under /admin, /teacher
 * and /assistant):
 *
 *   - One bulk read of the page's submissions' latest regrade requests
 *     (regardless of status), keyed by submission id, attached to the
 *     matching row only.
 *   - A row without a submission (or without any request) carries null.
 *
 * Who may resolve a regrade (the classroom's own mutation rule, not ANDed
 * with View as) is decided fresh by `/api/submission-panel` when the
 * "Regrade requested" drawer opens, not carried in this loader's own data —
 * see `api.submission-panel.$class.$submissionId/__tests__`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  findByIdInClassroom: vi.fn(),
  findByRepository: vi.fn(),
  findLatestByGitRepoAssignmentIds: vi.fn(),
}));

vi.mock('~/utils/viewAudit.server', () => ({ recordView: vi.fn() }));
vi.mock('~/utils/helpers', () => ({ addClassroomAuditLog: vi.fn() }));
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
    submissionFeedback: { findManyForStaff: vi.fn(async () => new Map()) },
    regradeRequest: {
      openForGradebook: vi.fn(async () => ({ submissions: {}, quizzes: {} })),
      findLatestByGitRepoAssignmentIds: (...a: unknown[]) =>
        mocks.findLatestByGitRepoAssignmentIds(...a),
    },
  },
  HelperService: {},
}));

vi.mock('~/components', () => ({ SearchInput: () => null }));
vi.mock('~/components/features/assignments/AssignmentFormModal', () => ({ default: () => null }));
vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({}) }));
vi.mock('../SubmissionsTable', () => ({ default: () => null, matchesFilter: () => true }));

const route = await import('../route.tsx');

const assignment = () => ({
  id: 'asg-1',
  type: 'REPO',
  feedback_place: 'ISSUE',
  quiz: null,
  form: null,
  repository: { id: 'repo-1', type: 'INDIVIDUAL' },
});

/** Two student repos, each with this assignment's submission. */
const GIT_REPOS = [
  { id: 'gr-ada', name: 'lab-ada', assignments: [{ id: 'sub-ada', assignment_id: 'asg-1' }] },
  { id: 'gr-bob', name: 'lab-bob', assignments: [{ id: 'sub-bob', assignment_id: 'asg-1' }] },
];

const load = async (path = '/assistant/cs-1/assignments/asg-1') =>
  (await route.loader({
    params: { class: 'cs-1', id: 'asg-1' },
    request: new Request(`http://localhost${path}`),
  } as unknown as Parameters<typeof route.loader>[0])) as {
    // regrade lives on `submission`, matching SubmissionsTable.tsx's own
    // read (`s.regrade`, where `s = repo.submission`) — never on the repo
    // row itself, which is what the table never reads.
    repos: Array<{ id: string; submission: { regrade: unknown } | null }>;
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
  mocks.findByIdInClassroom.mockResolvedValue(assignment());
  mocks.findByRepository.mockResolvedValue(GIT_REPOS);
  mocks.findLatestByGitRepoAssignmentIds.mockResolvedValue(new Map());
});

describe('assignment page loader — regrade requests', () => {
  it('reads the bulk lookup once, for the page’s submission ids', async () => {
    await load();
    expect(mocks.findLatestByGitRepoAssignmentIds).toHaveBeenCalledExactlyOnceWith([
      'sub-ada',
      'sub-bob',
    ]);
  });

  it('attaches the latest request only to the matching row', async () => {
    const info = {
      id: 'req-1',
      student_comment: 'ask',
      previous_grade: [],
      created_at: new Date(),
      status: 'IN_REVIEW',
      resolved_by: null,
      resolved_at: null,
      grader_comment: null,
    };
    mocks.findLatestByGitRepoAssignmentIds.mockResolvedValue(new Map([['sub-ada', info]]));

    const data = await load();
    expect(data.repos.find(r => r.id === 'gr-ada')!.submission!.regrade).toEqual(info);
    expect(data.repos.find(r => r.id === 'gr-bob')!.submission!.regrade).toBeNull();
  });
});

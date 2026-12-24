/**
 * The grading queue's `regrade` per row (served under /assistant, and
 * re-exported for /admin and /teacher):
 *
 *   - One bulk read of every repo assignment id on the page (both lists),
 *     attached to each row by its own id, latest regardless of status.
 *
 * Who may resolve a regrade (the classroom's own mutation rule, not ANDed
 * with View as) is decided fresh by `/api/submission-panel` when the
 * "Regrade requested" drawer opens, not carried in this loader's own data —
 * see `api.submission-panel.$class.$submissionId/__tests__`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  findAssignedByGrader: vi.fn(),
  findByClassroomId: vi.fn(),
  findLatestByGitRepoAssignmentIds: vi.fn(),
}));

vi.mock('~/utils/viewAudit.server', () => ({ recordView: vi.fn() }));
vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomTeachingTeam: (...a: unknown[]) => mocks.gate(...a),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    gitRepoAssignmentGrader: {
      findAssignedByGrader: (...a: unknown[]) => mocks.findAssignedByGrader(...a),
      findAssignableGraders: vi.fn(async () => []),
      findGradersProgress: vi.fn(async () => []),
    },
    gitRepoAssignment: {
      findByClassroomId: (...a: unknown[]) => mocks.findByClassroomId(...a),
      getLateCount: vi.fn(async () => ({ late: 0, total: 0 })),
      latePercentage: vi.fn(() => 0),
    },
    submissionFeedback: { findManyForStaff: vi.fn(async () => new Map()) },
    regradeRequest: {
      findLatestByGitRepoAssignmentIds: (...a: unknown[]) =>
        mocks.findLatestByGitRepoAssignmentIds(...a),
    },
    emojiMapping: { findByClassroomId: vi.fn(async () => []) },
    classroom: { getClassroomSettingsForServer: vi.fn(async () => ({})) },
    helper: { findClassroomGradingProgressPerAssignment: vi.fn(async () => []) },
    dashboard: {
      assignmentHealth: vi.fn(async () => []),
      taOps: vi.fn(async () => []),
      classGradeSummary: vi.fn(async () => null),
    },
  },
}));
vi.mock('./RepositoryAssignmentsTable', () => ({ default: () => null }));

const route = await import('../route.tsx');

const row = (id: string, assignmentId = 'asg-1') => ({
  id,
  assignment_id: assignmentId,
  assignment: { title: 'HW', grader_deadline: null, feedback_place: 'ISSUE' },
  grades: [],
  git_repo: { id: `gr-${id}`, name: `repo-${id}` },
});

const load = async () =>
  (await route.loader({
    params: { class: 'cs-1' },
    request: new Request('http://localhost/assistant/cs-1/grading'),
  } as unknown as Parameters<typeof route.loader>[0])) as {
    allRepositoryAssignments: Array<{ id: string; regrade: unknown }>;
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
  mocks.findAssignedByGrader.mockResolvedValue([]);
  mocks.findByClassroomId.mockResolvedValue([row('sub-a'), row('sub-b')]);
  mocks.findLatestByGitRepoAssignmentIds.mockResolvedValue(new Map());
});

describe('grading queue loader — regrade requests', () => {
  it('reads the bulk lookup once, for every repo assignment id on the page', async () => {
    await load();
    expect(mocks.findLatestByGitRepoAssignmentIds).toHaveBeenCalledExactlyOnceWith([
      'sub-a',
      'sub-b',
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
    mocks.findLatestByGitRepoAssignmentIds.mockResolvedValue(new Map([['sub-a', info]]));

    const data = await load();
    expect(data.allRepositoryAssignments.find(r => r.id === 'sub-a')!.regrade).toEqual(info);
    expect(data.allRepositoryAssignments.find(r => r.id === 'sub-b')!.regrade).toBeNull();
  });
});

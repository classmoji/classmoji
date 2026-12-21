/**
 * Staff screens that show other people's data write one VIEW row per load,
 * the web counterpart of the MCP's `auditRead` (same resource type and data
 * keys as the MCP row for the same data): the roster, teams, one team, the
 * token ledger, the grading queue, one submission and its analytics. The row
 * is the gate's caller in the gate's classroom, carries `impersonated_by`
 * under View as, is not written for HEAD, and a failed write leaves the page
 * as it was. A person's own data (a student's token ledger) writes nothing.
 *
 * The loaders run for real; their gates and services are fakes, and the
 * audit row goes through the real funnel (`addClassroomAuditLog`) and the real
 * `record` rule over a `create` spy.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  auditCreate: vi.fn(),
  findUnique: vi.fn(),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomTeachingTeam: (...a: unknown[]) => mocks.gate(...a),
  requireClassroomAdmin: (...a: unknown[]) => mocks.gate(...a),
  requireStudentAccess: (...a: unknown[]) => mocks.gate(...a),
  assertClassroomAccess: (...a: unknown[]) => mocks.gate(...a),
  assertClassroomMutationAllowed: vi.fn(),
}));

// The student pages read their gate from the helpers module; the real
// funnel (`addClassroomAuditLog`) stays.
vi.mock('~/utils/helpers', async importOriginal => ({
  ...(await importOriginal<object>()),
  requireStudentAccess: (...a: unknown[]) => mocks.gate(...a),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitRepoAssignment: { findUnique: (...a: unknown[]) => mocks.findUnique(...a) },
  }),
  GIT_IDENTITY: {},
}));

const STUDENTS = [
  { id: 'stu-1', name: 'S One', login: 's1', email: 's1@x.test', is_grader: false },
  { id: 'stu-2', name: 'S Two', login: 's2', email: 's2@x.test', is_grader: false },
];

vi.mock('@classmoji/services', () => ({
  buildRemoveUserPayload: vi.fn(),
  TeamServiceError: class extends Error {},
  ClassmojiService: {
    classroomMembership: {
      findUsersByRole: vi.fn(async () => STUDENTS),
      findUsersByRoles: vi.fn(async () => []),
      findStudents: vi.fn(async () => STUDENTS.map(user => ({ user }))),
    },
    classroomInvite: { findInvitesByClassroomId: vi.fn(async () => []) },
    user: { findRegisteredEmails: vi.fn(async () => new Set()) },
    joinLink: { getJoinLink: vi.fn(async () => null) },
    team: {
      findByClassroomId: vi.fn(async () => [{ id: 'team-1' }, { id: 'team-2' }, { id: 'team-3' }]),
      findBySlugAndClassroomId: vi.fn(async () => ({
        id: 'team-1',
        memberships: [{ user: STUDENTS[0] }],
      })),
      findByIdWithRepositories: vi.fn(async () => ({ git_repos: [] })),
    },
    organizationTag: { findByClassroomId: vi.fn(async () => []) },
    token: { findTransactions: vi.fn(async () => [{ id: 't-1' }, { id: 't-2' }]) },
    gitRepoAssignmentGrader: {
      findAssignedByGrader: vi.fn(async () => []),
      findGradersProgress: vi.fn(async () => []),
      findAssignableGraders: vi.fn(async () => []),
    },
    repository: { findByClassroomSlug: vi.fn(async () => []) },
    gitRepoAssignment: {
      findByClassroomId: vi.fn(async () => [
        { id: 'sub-1', assignment_id: 'a-1', assignment: { feedback_place: null } },
      ]),
      getLateCount: vi.fn(async () => ({ late: 0, total: 0 })),
      latePercentage: vi.fn(() => 0),
    },
    submissionFeedback: { findManyForStaff: vi.fn(async () => new Map()) },
    regradeRequest: {
      openForGradebook: vi.fn(async () => ({ submissions: {}, quizzes: {} })),
      findLatestByGitRepoAssignmentIds: vi.fn(async () => new Map()),
    },
    classroom: { getClassroomSettingsForServer: vi.fn(async () => ({})) },
    emojiMapping: { findByClassroomId: vi.fn(async () => []) },
    page: { findFirstLinkedByAssignmentIds: vi.fn(async () => new Map()) },
    helper: { findClassroomGradingProgressPerAssignment: vi.fn(async () => []) },
    dashboard: {
      taOps: vi.fn(async () => []),
      assignmentHealth: vi.fn(async () => []),
      classGradeSummary: vi.fn(async () => null),
    },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      logAuditMiss: vi.fn(),
      record: (row: unknown) =>
        import('../../__tests__/support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
    },
  },
}));

vi.mock('@trigger.dev/sdk', () => ({ tasks: {}, runs: {} }));

const { rememberSessionImpersonator } = await import('@classmoji/auth/request-impersonator');
const { recordView } = await import('~/utils/viewAudit.server');
const students = await import('../admin.$class.students/route.tsx');
const teams = await import('../admin.$class.teams/route.tsx');
const teamEdit = await import('../admin.$class.teams.$slug.edit/route.tsx');
const tokens = await import('../admin.$class.tokens/route.tsx');
const grading = await import('../assistant.$class_.grading/route.tsx');
const { GRADING_STATS } = await import('../assistant.$class_.grading/gradingStats.ts');
const submission = await import('../admin.$class.submissions.$id/route.tsx');
const analytics = await import('../api.repos.$id.analytics/route.ts');
const studentTokens = await import('../student.$class.tokens/route.tsx');

const CLASS_X = { id: 'class-x', slug: 'x', status: 'ACTIVE', git_organization: null };
const CLASS_Y = { id: 'class-y', slug: 'y', status: 'ACTIVE', git_organization: null };

/** A request whose session is the user's own, or a View as one by `admin`. */
function request(
  path: string,
  { method = 'GET', admin }: { method?: string; admin?: string } = {}
) {
  const req = new Request(`http://localhost${path}`, { method });
  rememberSessionImpersonator(
    req,
    admin ? { userId: 'u', session: { session: { impersonatedBy: admin } } } : { userId: 'u' }
  );
  return req;
}

const signedInAs = (userId: string, role: string, classroom = CLASS_X) =>
  mocks.gate.mockResolvedValue({ userId, classroom, membership: { role } });

const rows = () => mocks.auditCreate.mock.calls.map(c => c[0] as Record<string, unknown>);

type AnyLoader = (args: never) => Promise<unknown>;
const load = (loader: AnyLoader, path: string, params: Record<string, string>, opts = {}) =>
  loader({ request: request(path, opts), params } as never);

beforeEach(() => {
  mocks.gate.mockReset();
  mocks.auditCreate.mockReset();
  mocks.auditCreate.mockResolvedValue({ id: 'audit-1' });
  mocks.findUnique.mockReset();
  mocks.findUnique.mockResolvedValue({
    id: 'sub-7',
    assignment: { title: 'HW', student_deadline: null },
    git_repo: { id: 'repo-7', name: 'hw-s1', classroom_id: 'class-x' },
    analytics_snapshot: null,
  });
});

const view = (over: Record<string, unknown>) => ({
  user_id: 'staff-1',
  classroom_id: 'class-x',
  role: 'TEACHER',
  action: 'VIEW',
  resource_id: null,
  ...over,
});

describe('staff screens of other people’s data write one VIEW row', () => {
  it('the roster (STUDENT_ROSTER, the count)', async () => {
    signedInAs('staff-1', 'ASSISTANT');
    await load(students.loader as AnyLoader, '/assistant/x/students', { class: 'x' });
    expect(rows()).toEqual([
      view({
        role: 'ASSISTANT',
        resource_type: 'STUDENT_ROSTER',
        data: { tool: 'web:students.view', count: 2 },
      }),
    ]);
  });

  it('the teams list (TEAMS, the count)', async () => {
    signedInAs('staff-1', 'OWNER');
    await load(teams.loader as AnyLoader, '/admin/x/teams', { class: 'x' });
    expect(rows()).toEqual([
      view({ role: 'OWNER', resource_type: 'TEAMS', data: { tool: 'web:teams.view', count: 3 } }),
    ]);
  });

  it('one team (TEAMS, the team)', async () => {
    signedInAs('staff-1', 'OWNER');
    await load(teamEdit.loader as AnyLoader, '/admin/x/teams/t1/edit', { class: 'x', slug: 't1' });
    expect(rows()).toEqual([
      view({
        role: 'OWNER',
        resource_type: 'TEAMS',
        resource_id: 'team-1',
        data: { tool: 'web:team.view' },
      }),
    ]);
  });

  it('the token ledger (TOKEN_HISTORY, the count)', async () => {
    signedInAs('staff-1', 'OWNER');
    await load(tokens.loader as AnyLoader, '/admin/x/tokens', { class: 'x' });
    expect(rows()).toEqual([
      view({
        role: 'OWNER',
        resource_type: 'TOKEN_HISTORY',
        data: { tool: 'web:tokens.view', count: 2 },
      }),
    ]);
  });

  it('the grading queue (GIT_REPO_ASSIGNMENT, the count, and the stats a teacher reads)', async () => {
    signedInAs('staff-1', 'TEACHER');
    await load(grading.loader as AnyLoader, '/teacher/x/grading', { class: 'x' });
    expect(rows()).toEqual([
      view({
        resource_type: 'GIT_REPO_ASSIGNMENT',
        data: { tool: 'web:grading.view', count: 1, stats: GRADING_STATS.join(',') },
      }),
    ]);
  });

  it('an assistant reads the queue only: no stats on the row', async () => {
    signedInAs('staff-1', 'ASSISTANT');
    await load(grading.loader as AnyLoader, '/assistant/x/grading', { class: 'x' });
    expect(rows()).toEqual([
      view({
        role: 'ASSISTANT',
        resource_type: 'GIT_REPO_ASSIGNMENT',
        data: { tool: 'web:grading.view', count: 1 },
      }),
    ]);
  });

  it('one submission and its analytics (GIT_REPO_ASSIGNMENT, the submission)', async () => {
    signedInAs('staff-1', 'TEACHER');
    await load(submission.loader as AnyLoader, '/teacher/x/submissions/sub-7', {
      class: 'x',
      id: 'sub-7',
    });
    await load(analytics.loader as AnyLoader, '/api/repos/sub-7/analytics', { id: 'sub-7' });
    expect(rows()).toEqual([
      view({
        resource_type: 'GIT_REPO_ASSIGNMENT',
        resource_id: 'sub-7',
        data: { tool: 'web:submission.view' },
      }),
      view({
        resource_type: 'GIT_REPO_ASSIGNMENT',
        resource_id: 'sub-7',
        data: { tool: 'web:submission.analytics' },
      }),
    ]);
  });

  it('a second load is the identical row (the audit service counts it)', async () => {
    signedInAs('staff-1', 'TEACHER');
    await load(grading.loader as AnyLoader, '/teacher/x/grading', { class: 'x' });
    await load(grading.loader as AnyLoader, '/teacher/x/grading', { class: 'x' });
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toEqual(rows()[0]);
  });

  it('is written in the classroom the gate authorized (classroom X vs Y)', async () => {
    signedInAs('staff-1', 'OWNER', CLASS_Y);
    await load(teams.loader as AnyLoader, '/admin/y/teams', { class: 'y' });
    expect(rows()).toEqual([
      view({
        classroom_id: 'class-y',
        role: 'OWNER',
        resource_type: 'TEAMS',
        data: { tool: 'web:teams.view', count: 3 },
      }),
    ]);
  });

  it('under View as, carries the admin', async () => {
    signedInAs('staff-1', 'OWNER');
    await load(tokens.loader as AnyLoader, '/admin/x/tokens', { class: 'x' }, { admin: 'admin-1' });
    expect(rows()).toEqual([
      view({
        role: 'OWNER',
        resource_type: 'TOKEN_HISTORY',
        data: { tool: 'web:tokens.view', count: 2, impersonated_by: 'admin-1' },
      }),
    ]);
  });

  it('writes nothing for HEAD', async () => {
    signedInAs('staff-1', 'OWNER');
    await load(teams.loader as AnyLoader, '/admin/x/teams', { class: 'x' }, { method: 'HEAD' });
    expect(rows()).toEqual([]);
  });

  it('a failed write leaves the page as it was', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    signedInAs('staff-1', 'OWNER');
    const expected = await load(tokens.loader as AnyLoader, '/admin/x/tokens', { class: 'x' });
    mocks.auditCreate.mockRejectedValue(new Error('database away'));
    const page = await load(tokens.loader as AnyLoader, '/admin/x/tokens', { class: 'x' });
    expect(page).toEqual(expected);
    quiet.mockRestore();
  });
});

describe('own data and refusals', () => {
  it("a student's own token ledger writes nothing", async () => {
    signedInAs('stu-1', 'STUDENT');
    await load(studentTokens.loader as AnyLoader, '/student/x/tokens', { class: 'x' });
    expect(rows()).toEqual([]);
  });

  it('a refused gate writes no VIEW row (the gate records the refusal itself)', async () => {
    mocks.gate.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(
      load(students.loader as AnyLoader, '/assistant/x/students', { class: 'x' })
    ).rejects.toBeInstanceOf(Response);
    expect(rows()).toEqual([]);
  });

  it('a submission of another classroom is a 404 and writes nothing', async () => {
    signedInAs('staff-1', 'TEACHER', CLASS_Y);
    await expect(
      load(submission.loader as AnyLoader, '/teacher/y/submissions/sub-7', {
        class: 'y',
        id: 'sub-7',
      })
    ).rejects.toMatchObject({ status: 404 });
    expect(rows()).toEqual([]);
  });
});

describe('recordView', () => {
  it('passes ids and counts only, under the tool it is given', async () => {
    await recordView(
      request('/admin/x/teams'),
      { userId: 'staff-1', classroom: { id: 'class-x' }, membership: { role: 'OWNER' } },
      { resourceType: 'TEAMS', tool: 'web:t.view', data: { count: 1 } }
    );
    expect(rows()).toEqual([
      view({ role: 'OWNER', resource_type: 'TEAMS', data: { tool: 'web:t.view', count: 1 } }),
    ]);
  });
});

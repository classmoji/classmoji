/**
 * The staff dashboards show other people's data, so each load writes one
 * VIEW row once its data is read: the owner's dashboard (every student's grade
 * on the leaderboard, the students, recent submissions, the graders'
 * progress) as GRADES, the MCP leaderboard row's type, under
 * `web:dashboard.view`; the teaching team's (every submission) as
 * GIT_REPO_ASSIGNMENT, the grading queue's type, under
 * `web:dashboard.grading`. Counts only, in the gate's classroom, with
 * `impersonated_by` under View as; nothing for HEAD.
 *
 * The loaders run for real; their gates and services are fakes, and the row
 * goes through the real funnel (`addClassroomAuditLog`) and the real `record`
 * rule over a `create` spy.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  auditCreate: vi.fn(),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomTeachingTeam: (...a: unknown[]) => mocks.gate(...a),
  requireClassroomAdmin: (...a: unknown[]) => mocks.gate(...a),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({ gitRepoAssignment: { count: async () => 4 } }),
  GIT_IDENTITY: {},
}));

const STUDENTS = [{ id: 'stu-1' }, { id: 'stu-2' }, { id: 'stu-3' }];

vi.mock('@classmoji/services', () => ({
  getGitProvider: vi.fn(),
  ClassmojiService: {
    planOwner: { effectivePlanOwnerId: vi.fn(async () => 'someone-else') },
    classroomLifecycle: { allowanceFor: vi.fn() },
    classroomMembership: { findUsersByRole: vi.fn(async () => STUDENTS) },
    helper: {
      calculateClassLeaderboard: vi.fn(async () => [
        { id: 'stu-1', grade: 80 },
        { id: 'stu-2', grade: 90 },
      ]),
      findClassroomGradingProgressPerAssignment: vi.fn(async () => []),
    },
    gitRepoAssignment: {
      getLateCount: vi.fn(async () => ({ total: 4, late: 1 })),
      latePercentage: () => 25,
      getGradingProgress: vi.fn(async () => 50),
      getCompletionProgress: vi.fn(async () => 75),
      findRecentlyClosed: vi.fn(async () => [{ id: 'sub-1' }]),
      findByClassroomId: vi.fn(async () => [{ id: 'sub-1' }, { id: 'sub-2' }]),
    },
    gitRepoAssignmentGrader: {
      findGradersProgress: vi.fn(async () => [{ id: 'ta-1' }]),
      findAssignedByGrader: vi.fn(async () => []),
    },
    dashboard: {
      assignmentHealth: vi.fn(async () => []),
      taOps: vi.fn(async () => []),
      cohortOverview: vi.fn(async () => null),
    },
    taDashboard: {
      overdueQueue: vi.fn(async () => []),
      personalThroughput: vi.fn(async () => []),
      gradingStreak: vi.fn(async () => 0),
      personalGradeDistribution: vi.fn(async () => []),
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

const { rememberSessionImpersonator } = await import('@classmoji/auth/request-impersonator');
const ownerDashboard = await import('../admin.$class.dashboard/route.tsx');
const staffDashboard = await import('../assistant.$class_.dashboard/route.tsx');
const teacherDashboard = await import('../teacher.$class_.dashboard/route.tsx');

const CLASS_X = { id: 'class-x', slug: 'x', status: 'ACTIVE', git_organization: null };
const CLASS_Y = { id: 'class-y', slug: 'y', status: 'ACTIVE', git_organization: null };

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

type Loaded = { data: Promise<unknown> };
type AnyLoader = (args: never) => Promise<unknown>;
/** Load the dashboard and read its deferred data, as the page does. */
async function load(loader: AnyLoader, path: string, opts = {}) {
  const page = (await loader({
    request: request(path, opts),
    params: { class: path.split('/')[2] },
  } as never)) as Loaded;
  return page.data;
}

beforeEach(() => {
  mocks.gate.mockReset();
  mocks.auditCreate.mockReset();
  mocks.auditCreate.mockResolvedValue({ id: 'audit-1' });
});

const OWNER_ROW = {
  user_id: 'owner-1',
  classroom_id: 'class-x',
  role: 'OWNER',
  action: 'VIEW',
  resource_type: 'GRADES',
  resource_id: null,
  data: {
    tool: 'web:dashboard.view',
    students: 3,
    leaderboard: 2,
    recent_submissions: 1,
    graders: 1,
  },
};

describe("the owner's dashboard", () => {
  it('writes one GRADES row with counts, once its data is read', async () => {
    signedInAs('owner-1', 'OWNER');
    const data = (await load(
      ownerDashboard.loader as AnyLoader,
      '/admin/x/dashboard'
    )) as unknown[];
    expect(data).toHaveLength(11);
    expect(rows()).toEqual([OWNER_ROW]);
  });

  it('under View as, carries the admin; in classroom Y, is written in Y', async () => {
    signedInAs('owner-1', 'OWNER');
    await load(ownerDashboard.loader as AnyLoader, '/admin/x/dashboard', { admin: 'admin-1' });
    signedInAs('owner-1', 'OWNER', CLASS_Y);
    await load(ownerDashboard.loader as AnyLoader, '/admin/y/dashboard');
    expect(rows()).toEqual([
      { ...OWNER_ROW, data: { ...OWNER_ROW.data, impersonated_by: 'admin-1' } },
      { ...OWNER_ROW, classroom_id: 'class-y' },
    ]);
  });

  it('writes nothing for HEAD', async () => {
    signedInAs('owner-1', 'OWNER');
    await load(ownerDashboard.loader as AnyLoader, '/admin/x/dashboard', { method: 'HEAD' });
    expect(rows()).toEqual([]);
  });

  it('a failed write leaves the data as it was', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    signedInAs('owner-1', 'OWNER');
    const expected = await load(ownerDashboard.loader as AnyLoader, '/admin/x/dashboard');
    mocks.auditCreate.mockRejectedValue(new Error('database away'));
    expect(await load(ownerDashboard.loader as AnyLoader, '/admin/x/dashboard')).toEqual(expected);
    quiet.mockRestore();
  });
});

describe("the teaching team's dashboard (assistant and teacher)", () => {
  it('writes one GIT_REPO_ASSIGNMENT row with the count of submissions', async () => {
    signedInAs('ta-1', 'ASSISTANT');
    await load(staffDashboard.loader as AnyLoader, '/assistant/x/dashboard');
    signedInAs('teacher-1', 'TEACHER');
    await load(teacherDashboard.loader as AnyLoader, '/teacher/x/dashboard');
    const row = (userId: string, role: string) => ({
      user_id: userId,
      classroom_id: 'class-x',
      role,
      action: 'VIEW',
      resource_type: 'GIT_REPO_ASSIGNMENT',
      resource_id: null,
      data: { tool: 'web:dashboard.grading', count: 2 },
    });
    expect(rows()).toEqual([row('ta-1', 'ASSISTANT'), row('teacher-1', 'TEACHER')]);
  });

  it('a refused gate writes no VIEW row (the gate records the refusal itself)', async () => {
    mocks.gate.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(
      load(staffDashboard.loader as AnyLoader, '/assistant/x/dashboard')
    ).rejects.toBeInstanceOf(Response);
    expect(rows()).toEqual([]);
  });
});

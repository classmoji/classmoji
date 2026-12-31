/**
 * The staff dashboards show other people's data, so each load writes a VIEW
 * row once its data is read: the owner/teacher dashboard (`admin.$class
 * .dashboard`, re-exported by `teacher.$class_.dashboard`) writes a GRADES
 * row (every submission read) under
 * `web:dashboard.view`, an ASSIGNMENT_SUBMISSION row (the file uploads waiting
 * for a grade, when any) under `web:dashboard.handins`, then a REGRADE_REQUEST row under
 * `web:dashboard.regrade_requests`; the assistant dashboard writes a
 * GIT_REPO_ASSIGNMENT row (this grader's own queue) under
 * `web:dashboard.grading`, then the same REGRADE_REQUEST row. Counts only, in
 * the gate's classroom, with `impersonated_by` under View as; nothing for
 * HEAD.
 *
 * The loaders run for real; their gates and services are fakes, and the row
 * goes through the real funnel (`addClassroomAuditLog`) and the real `record`
 * rule over a `create` spy.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { routerUrl } from '../../__tests__/support/routerUrl';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  auditCreate: vi.fn(),
  waitingForStaff: vi.fn(),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomTeachingTeam: (...a: unknown[]) => mocks.gate(...a),
  requireClassroomStaff: (...a: unknown[]) => mocks.gate(...a),
  requireClassroomAdmin: (...a: unknown[]) => mocks.gate(...a),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({ gitRepoAssignment: { count: async () => 4 } }),
  GIT_IDENTITY: {},
}));

vi.mock('@classmoji/services', () => ({
  getGitProvider: vi.fn(),
  ClassmojiService: {
    assignmentSubmission: {
      gradingProgressForStaff: async () => [],
      waitingForStaff: (...a: unknown[]) => mocks.waitingForStaff(...a),
    },
    planOwner: { effectivePlanOwnerId: vi.fn(async () => 'someone-else') },
    classroomLifecycle: { allowanceFor: vi.fn() },
    helper: {
      findClassroomGradingProgressPerAssignment: vi.fn(async () => []),
    },
    // Two submissions: one CLOSED and ungraded (needs attention), one OPEN
    // and already graded (doesn't) — so the loader's own `needsAttention`
    // filtering is exercised while the audit row's count (every submission
    // READ, not the filtered subset) stays 2.
    gitRepoAssignment: {
      findByClassroomId: vi.fn(async () => [
        {
          id: 'sub-1',
          status: 'CLOSED',
          grades: [],
          assignment: { grader_deadline: null },
        },
        {
          id: 'sub-2',
          status: 'OPEN',
          grades: [{ id: 'g-1' }],
          assignment: { grader_deadline: null },
        },
      ]),
    },
    gitRepoAssignmentGrader: {
      findGradersProgress: vi.fn(async () => [{ id: 'ta-1' }]),
      // Two items: a read-but-not-needing-attention one and a needs-attention
      // one, so the queue's own filtering is exercised while the audit
      // row's count (every item READ, not the filtered queue) stays 2.
      findAssignedByGrader: vi.fn(async () => [
        {
          git_repo_assignment: {
            id: 'ra-1',
            status: 'OPEN',
            created_at: new Date('2026-01-01'),
            assignment: { title: 'PS1', grader_deadline: null },
            grades: [],
            git_repo: { student: { name: 'Stu One' }, team: null },
          },
        },
        {
          git_repo_assignment: {
            id: 'ra-2',
            status: 'CLOSED',
            created_at: new Date('2026-01-02'),
            assignment: { title: 'PS2', grader_deadline: null },
            grades: [],
            git_repo: { student: { name: 'Stu Two' }, team: null },
          },
        },
      ]),
    },
    dashboard: {
      cohortOverview: vi.fn(async () => null),
    },
    calendar: {
      getClassroomCalendar: vi.fn(async () => []),
    },
    module: {
      listModuleContentsForClassroom: vi.fn(async () => []),
    },
    assignment: {
      listForClassroom: vi.fn(async () => []),
    },
    regradeRequest: {
      findManyForDisplay: vi.fn(async () => []),
    },
    resourceView: {
      getRecentlyViewedByUser: vi.fn(async () => []),
      getRecentlyEditedByUser: vi.fn(async () => []),
      resourceViewFlags: (
        settings:
          | { recent_viewers_enabled?: boolean | null; recently_viewed_enabled?: boolean | null }
          | null
          | undefined
      ) => ({
        recentViewers: settings?.recent_viewers_enabled ?? true,
        recentlyViewed: settings?.recently_viewed_enabled ?? true,
      }),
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
const { ClassmojiService } = await import('@classmoji/services');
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
    url: routerUrl(`http://localhost${path}`),
  } as never)) as Loaded;
  return page.data;
}

beforeEach(() => {
  mocks.gate.mockReset();
  mocks.auditCreate.mockReset();
  mocks.auditCreate.mockResolvedValue({ id: 'audit-1' });
  mocks.waitingForStaff.mockReset();
  mocks.waitingForStaff.mockResolvedValue([
    { id: 'h-1', title: 'Essay', waiting: 3, oldestSubmittedAt: new Date('2026-01-01') },
  ]);
  vi.mocked(ClassmojiService.resourceView.getRecentlyEditedByUser).mockClear();
});

const gradesRow = (userId: string, role: string, classroomId = 'class-x') => ({
  user_id: userId,
  classroom_id: classroomId,
  role,
  action: 'VIEW',
  resource_type: 'GRADES',
  resource_id: null,
  data: { tool: 'web:dashboard.view', submissions: 2 },
});

/** Only written when file uploads wait for a grade. */
const uploadsRow = (userId: string, role: string, classroomId = 'class-x') => ({
  user_id: userId,
  classroom_id: classroomId,
  role,
  action: 'VIEW',
  resource_type: 'ASSIGNMENT_SUBMISSION',
  resource_id: null,
  data: { tool: 'web:dashboard.handins', count: 3 },
});

const regradeRow = (userId: string, role: string, classroomId = 'class-x') => ({
  user_id: userId,
  classroom_id: classroomId,
  role,
  action: 'VIEW',
  resource_type: 'REGRADE_REQUEST',
  resource_id: null,
  data: { tool: 'web:dashboard.regrade_requests', count: 0 },
});

/** Only written under View as: Recently Viewed is otherwise the caller's own state. */
const recentlyViewedRow = (userId: string, role: string, classroomId = 'class-x') => ({
  user_id: userId,
  classroom_id: classroomId,
  role,
  action: 'VIEW',
  resource_type: 'DASHBOARD',
  resource_id: null,
  data: { tool: 'web:dashboard.recently_viewed', count: 0, edited_count: 0 },
});

describe("the owner's dashboard", () => {
  it('writes a GRADES row with counts, one of the file uploads waiting, then a REGRADE_REQUEST row, once its data is read', async () => {
    signedInAs('owner-1', 'OWNER');
    const data = (await load(ownerDashboard.loader as AnyLoader, '/admin/x/dashboard')) as {
      needsAttentionCount: number;
      regradeRequests: unknown[];
      waitingUploads: unknown[];
    };
    // Of the two submissions read, only the CLOSED/ungraded one needs
    // attention — the shared `needsAttention` rule, not raw ungraded.
    expect(data.needsAttentionCount).toBe(1);
    expect(data.regradeRequests).toEqual([]);
    expect(data.waitingUploads).toEqual([
      expect.objectContaining({ waiting: 3, href: '/admin/x/handins/h-1?from=dashboard' }),
    ]);
    expect(mocks.waitingForStaff).toHaveBeenCalledWith('class-x', 'owner-1');
    expect(rows()).toEqual([
      gradesRow('owner-1', 'OWNER'),
      uploadsRow('owner-1', 'OWNER'),
      regradeRow('owner-1', 'OWNER'),
    ]);
    // The owner-only "Recently edited" tab's own data fetch: pinned here so a
    // regression dropping the loader's `isOwner &&` guard (making it fire for
    // every role, or never for OWNER) is caught at the data-fetch level, not
    // just in the UI.
    expect(ClassmojiService.resourceView.getRecentlyEditedByUser).toHaveBeenCalledTimes(1);
  });

  it('writes no file uploads row when none waits, and says null when they cannot be read', async () => {
    signedInAs('owner-1', 'OWNER');
    const open = async () =>
      (await load(ownerDashboard.loader as AnyLoader, '/admin/x/dashboard')) as {
        waitingUploads: unknown;
      };
    mocks.waitingForStaff.mockResolvedValue([]);
    expect((await open()).waitingUploads).toEqual([]);
    mocks.waitingForStaff.mockRejectedValue(new Error('database away'));
    expect((await open()).waitingUploads).toBeNull();
    const quiet = [gradesRow('owner-1', 'OWNER'), regradeRow('owner-1', 'OWNER')];
    expect(rows()).toEqual([...quiet, ...quiet]);
  });

  it('under View as, carries the admin; in classroom Y, is written in Y', async () => {
    signedInAs('owner-1', 'OWNER');
    await load(ownerDashboard.loader as AnyLoader, '/admin/x/dashboard', { admin: 'admin-1' });
    signedInAs('owner-1', 'OWNER', CLASS_Y);
    await load(ownerDashboard.loader as AnyLoader, '/admin/y/dashboard');
    expect(rows()).toEqual([
      {
        ...gradesRow('owner-1', 'OWNER'),
        data: { ...gradesRow('owner-1', 'OWNER').data, impersonated_by: 'admin-1' },
      },
      {
        ...uploadsRow('owner-1', 'OWNER'),
        data: { ...uploadsRow('owner-1', 'OWNER').data, impersonated_by: 'admin-1' },
      },
      {
        ...recentlyViewedRow('owner-1', 'OWNER'),
        data: { ...recentlyViewedRow('owner-1', 'OWNER').data, impersonated_by: 'admin-1' },
      },
      {
        ...regradeRow('owner-1', 'OWNER'),
        data: { ...regradeRow('owner-1', 'OWNER').data, impersonated_by: 'admin-1' },
      },
      gradesRow('owner-1', 'OWNER', 'class-y'),
      uploadsRow('owner-1', 'OWNER', 'class-y'),
      regradeRow('owner-1', 'OWNER', 'class-y'),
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

describe('the assistant dashboard', () => {
  it('writes a row with the count of submissions, one of the file uploads waiting, then a REGRADE_REQUEST row', async () => {
    signedInAs('ta-1', 'ASSISTANT');
    const data = (await load(staffDashboard.loader as AnyLoader, '/assistant/x/dashboard')) as {
      waitingUploads: unknown[];
    };
    // File uploads waiting for a grade, linked under the viewer's own prefix.
    expect(data.waitingUploads).toEqual([
      expect.objectContaining({
        waiting: 3,
        href: '/assistant/x/handins/h-1?from=dashboard',
      }),
    ]);
    expect(rows()).toEqual([
      {
        user_id: 'ta-1',
        classroom_id: 'class-x',
        role: 'ASSISTANT',
        action: 'VIEW',
        resource_type: 'GIT_REPO_ASSIGNMENT',
        resource_id: null,
        data: { tool: 'web:dashboard.grading', count: 2 },
      },
      {
        user_id: 'ta-1',
        classroom_id: 'class-x',
        role: 'ASSISTANT',
        action: 'VIEW',
        resource_type: 'ASSIGNMENT_SUBMISSION',
        resource_id: null,
        data: { tool: 'web:dashboard.handins', count: 3 },
      },
      regradeRow('ta-1', 'ASSISTANT'),
    ]);
  });

  it('a refused gate writes no VIEW row (the gate records the refusal itself)', async () => {
    mocks.gate.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(
      load(staffDashboard.loader as AnyLoader, '/assistant/x/dashboard')
    ).rejects.toBeInstanceOf(Response);
    expect(rows()).toEqual([]);
  });
});

describe("the teacher's dashboard (re-exports the owner's loader)", () => {
  it('writes the same rows the owner gets, not the assistant shape', async () => {
    signedInAs('teacher-1', 'TEACHER');
    await load(teacherDashboard.loader as AnyLoader, '/teacher/x/dashboard');
    expect(rows()).toEqual([
      gradesRow('teacher-1', 'TEACHER'),
      uploadsRow('teacher-1', 'TEACHER'),
      regradeRow('teacher-1', 'TEACHER'),
    ]);
  });

  it('never fetches the owner-only "Recently edited" data for TEACHER', async () => {
    signedInAs('teacher-1', 'TEACHER');
    await load(teacherDashboard.loader as AnyLoader, '/teacher/x/dashboard');
    expect(ClassmojiService.resourceView.getRecentlyEditedByUser).not.toHaveBeenCalled();
  });
});

/**
 * The routes that name a student by user id (a learner an LMS launch enrolled
 * has no git login), run through the REAL `@classmoji/auth/server` gates with
 * the session and the services faked:
 *
 * - the one-student report by id (`students/id/:userId`, /admin and its
 *   /teacher re-export, requireClassroomStaff): an OWNER and a TEACHER reach
 *   the read, always in the gate's classroom with the id from the path; an
 *   ASSISTANT and a STUDENT are refused before any read, each refusal
 *   recorded, under View as with the admin named; there is no /assistant
 *   route; a TEACHER's save in a LOCKED classroom is refused by the mutation
 *   rule, recorded, before the body is read;
 * - the team edit action's `userIds` / `userId` paths (requireClassroomAdmin):
 *   only the OWNER reaches teamAdmin, in the gate's classroom (never one from
 *   the body), a LOCKED classroom included (read-only for non-owners only),
 *   and a View as actor names the admin.
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  findBySlug: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  rows: [] as Array<Record<string, unknown>>,
  findStudentByIdInClassroom: vi.fn(),
  findStudentByLogin: vi.fn(),
  addTeamMembers: vi.fn(),
  removeTeamMember: vi.fn(),
}));

vi.mock('better-auth', () => ({
  betterAuth: () => ({ api: { getSession: (...a: unknown[]) => mocks.getSession(...a) } }),
}));
vi.mock('better-auth/adapters/prisma', () => ({ prismaAdapter: () => ({}) }));
vi.mock('better-auth/plugins', () => ({
  admin: () => ({}),
  emailOTP: () => ({}),
  jwt: () => ({}),
}));
vi.mock('@better-auth/mcp', () => ({ mcp: () => ({}) }));
vi.mock('@better-auth/cimd', () => ({ cimd: () => ({}) }));
vi.mock('@better-auth/cimd/node', () => ({ fetchClientMetadataResource: () => null }));
vi.mock('@better-auth/oauth-provider', () => ({
  oauthProviderAuthServerMetadata: () => () => new Response(),
  oauthProviderOpenIdConfigMetadata: () => () => new Response(),
}));

const { fromServicesFake } = await vi.hoisted(() => import('~/__tests__/support/servicesFake.ts'));
vi.mock('@classmoji/services/audit', () => fromServicesFake('audit'));
vi.mock('@classmoji/services/auth-email', () => fromServicesFake('authEmail'));
vi.mock('@classmoji/services/classroom', () => fromServicesFake('classroom'));
vi.mock('@classmoji/services/classroom-membership', () => fromServicesFake('classroomMembership'));
vi.mock('@classmoji/services/github-user-token', () => fromServicesFake('githubUserToken'));
vi.mock('@classmoji/services/subscription', () => fromServicesFake('subscription'));
vi.mock('@classmoji/services/gitlab-instance', () => fromServicesFake('gitlabInstance'));
// No database: the gates' side reads (last seen, a Github username) find nothing.
vi.mock('@classmoji/database', async importOriginal => ({
  ...(await importOriginal<object>()),
  default: () => new Proxy({}, { get: () => new Proxy({}, { get: () => async () => null }) }),
}));
vi.mock('@classmoji/services', async () => {
  const record = async (row: Record<string, unknown>) => {
    mocks.rows.push(row);
    return { written: true };
  };
  // The real audit helpers (row shaping), with the writes captured.
  const actualAudit = await vi.importActual<object>('@classmoji/services/audit');
  return {
    ClassmojiService: {
      classroom: {
        findBySlug: (...a: unknown[]) => mocks.findBySlug(...a),
        getClassroomForUI: (c: unknown) => c,
      },
      classroomMembership: {
        findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
        findStudentByIdInClassroom: (...a: unknown[]) => mocks.findStudentByIdInClassroom(...a),
        findStudentByLoginInClassroom: (...a: unknown[]) => mocks.findStudentByLogin(...a),
      },
      audit: {
        ...actualAudit,
        create: record,
        record,
        recordNonMemberRefusal: async () => ({ written: true }),
      },
      githubUserToken: { getGitHubTokenForUser: vi.fn() },
      teamAdmin: {
        addTeamMembers: (...a: unknown[]) => mocks.addTeamMembers(...a),
        removeTeamMember: (...a: unknown[]) => mocks.removeTeamMember(...a),
      },
    },
    TeamServiceError: class TeamServiceError extends Error {},
    describeTeamFailureReason: (reason: string) => reason,
    teamServiceErrorText: () => '',
  };
});

const ROUTES = resolve(dirname(fileURLToPath(import.meta.url)), '..');

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';
const X = { id: 'class-x', slug: 'class-x', status: 'ACTIVE', settings: {} };
const Y_STUDENT = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const LEARNER = '9a8b7c6d-5e4f-4a3b-9c2d-1e0f2a3b4c5d';

/** Sign `userId` in holding `roles` in classroom X; `adminId` views as them. */
function signedIn(roles: Role[], userId = 'user-1', adminId: string | null = null) {
  mocks.getSession.mockResolvedValue({
    user: { id: userId, name: userId },
    session: adminId ? { impersonatedBy: adminId } : {},
  });
  mocks.findByClassroomAndUser.mockImplementation(
    async (_classroomId: unknown, _userId: unknown, requested: unknown) => {
      const wanted = Array.isArray(requested) ? (requested as Role[]) : null;
      const match = wanted ? wanted.find(role => roles.includes(role)) : roles[0];
      return match ? { id: `m-${match}`, role: match, has_accepted_invite: true } : null;
    }
  );
}

const refusals = () => mocks.rows.filter(row => row.action === 'ACCESS_DENIED');

/** What a loader or action threw, as a Response (or rethrown). */
const thrown = async (work: () => unknown): Promise<Response | null> => {
  try {
    await work();
    return null;
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
};

let adminReport: {
  loader: (args: unknown) => Promise<unknown>;
  action: (args: unknown) => Promise<unknown>;
};
let teacherReport: typeof adminReport;
let teamAction: (args: unknown) => Promise<unknown>;

beforeAll(async () => {
  adminReport = (await import('../admin.$class.students_.id.$userId/route.tsx')) as never;
  teacherReport = (await import('../teacher.$class_.students_.id.$userId/route.tsx')) as never;
  teamAction = (await import('../admin.$class.teams.$slug.edit/action')).action as never;
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows.length = 0;
  mocks.findBySlug.mockResolvedValue(X);
  // The read the gate let through: nobody by that id here (a 404), which is
  // all these tests need from it.
  mocks.findStudentByIdInClassroom.mockResolvedValue(null);
  mocks.addTeamMembers.mockResolvedValue({ succeeded: [], failed: [], noGitAccountUserIds: [] });
  mocks.removeTeamMember.mockResolvedValue({ login: null, userId: LEARNER, providerSkipped: null });
});

const reportArgs = (prefix: string, userId: string, init?: RequestInit) => ({
  params: { class: X.slug, userId },
  request: new Request(`http://localhost/${prefix}/${X.slug}/students/id/${userId}`, init),
});

describe('the one-student report by id', () => {
  it('is one module at /admin and /teacher, and has no /assistant route', () => {
    expect(teacherReport.loader).toBe(adminReport.loader);
    expect(teacherReport.action).toBe(adminReport.action);
    expect(existsSync(resolve(ROUTES, 'assistant.$class_.students_.id.$userId'))).toBe(false);
  });

  it.each(['OWNER', 'TEACHER'] as const)(
    'lets a %s read, in the gate classroom, by the id in the path',
    async role => {
      signedIn([role]);
      const response = await thrown(() =>
        adminReport.loader(reportArgs('admin', LEARNER) as never)
      );
      expect(response?.status).toBe(404);
      expect(mocks.findStudentByIdInClassroom).toHaveBeenCalledWith(X.id, LEARNER);
      expect(refusals()).toEqual([]);
    }
  );

  it("never reads another classroom's student: the id is looked up in X only", async () => {
    signedIn(['OWNER']);
    await thrown(() => adminReport.loader(reportArgs('admin', Y_STUDENT) as never));
    expect(mocks.findStudentByIdInClassroom.mock.calls).toEqual([[X.id, Y_STUDENT]]);
  });

  it.each(['ASSISTANT', 'STUDENT'] as const)(
    'refuses a %s before any read, and records it',
    async role => {
      signedIn([role]);
      for (const run of [
        () => adminReport.loader(reportArgs('teacher', LEARNER) as never),
        () =>
          adminReport.action(
            reportArgs('teacher', LEARNER, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ intent: 'update-comment', comment: 'x' }),
            }) as never
          ),
      ]) {
        const response = await thrown(run);
        expect(response?.status).toBe(403);
      }
      expect(mocks.findStudentByIdInClassroom).not.toHaveBeenCalled();
      expect(refusals()).toHaveLength(2);
      expect(refusals()[0]).toMatchObject({ classroom_id: X.id, role });
    }
  );

  it('names the admin on the refusal under View as', async () => {
    signedIn(['ASSISTANT'], 'user-1', 'admin-1');
    const response = await thrown(() => adminReport.loader(reportArgs('admin', LEARNER) as never));
    expect(response?.status).toBe(403);
    expect(refusals()).toHaveLength(1);
    expect(JSON.stringify(refusals()[0])).toContain('admin-1');
  });

  it("refuses a TEACHER's save in a LOCKED classroom, recorded, before the body", async () => {
    mocks.findBySlug.mockResolvedValue({ ...X, status: 'LOCKED' });
    signedIn(['TEACHER']);
    const response = await thrown(() =>
      adminReport.action(
        reportArgs('teacher', LEARNER, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ intent: 'update-comment', comment: 'x' }),
        }) as never
      )
    );
    expect(response?.status).toBe(403);
    expect(mocks.findStudentByIdInClassroom).not.toHaveBeenCalled();
    expect(refusals()).toHaveLength(1);
    expect(refusals()[0]).toMatchObject({ role: 'TEACHER' });
  });
});

describe('the team edit action, by user id', () => {
  const post = (intent: string, body: Record<string, unknown>) =>
    teamAction({
      params: { class: X.slug, slug: 'team-x' },
      request: new Request(`http://localhost/admin/${X.slug}/teams/team-x/edit?/${intent}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });

  it.each(['TEACHER', 'ASSISTANT', 'STUDENT'] as const)(
    'refuses a %s before teamAdmin, recorded',
    async role => {
      signedIn([role]);
      expect((await thrown(() => post('addMembersToTeam', { userIds: [LEARNER] })))?.status).toBe(
        403
      );
      expect((await thrown(() => post('removeMemberFromTeam', { userId: LEARNER })))?.status).toBe(
        403
      );
      expect(mocks.addTeamMembers).not.toHaveBeenCalled();
      expect(mocks.removeTeamMember).not.toHaveBeenCalled();
      expect(refusals()).toHaveLength(2);
    }
  );

  it("adds and removes by id for the OWNER, in the gate's classroom only", async () => {
    signedIn(['OWNER'], 'owner-x');
    await post('addMembersToTeam', { userIds: [LEARNER], classroomId: 'class-y' });
    await post('removeMemberFromTeam', { userId: LEARNER, classroomId: 'class-y' });
    expect(mocks.addTeamMembers).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: X.id, userIds: [LEARNER] })
    );
    expect(mocks.removeTeamMember).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: X.id, userId: LEARNER })
    );
  });

  it('lets the OWNER change a team in a LOCKED classroom, with no refusal recorded', async () => {
    // LOCKED is read-only for everyone but its owners (the mutation rule);
    // every other role is refused by the OWNER gate before it, as above.
    mocks.findBySlug.mockResolvedValue({ ...X, status: 'LOCKED' });
    signedIn(['OWNER'], 'owner-x');
    await post('addMembersToTeam', { userIds: [LEARNER] });
    await post('removeMemberFromTeam', { userId: LEARNER });
    expect(mocks.addTeamMembers).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: X.id, userIds: [LEARNER] })
    );
    expect(mocks.removeTeamMember).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: X.id, userId: LEARNER })
    );
    expect(refusals()).toHaveLength(0);
  });

  it('hands teamAdmin an actor naming the admin under View as', async () => {
    signedIn(['OWNER'], 'owner-x', 'admin-1');
    await post('addMembersToTeam', { userIds: [LEARNER] });
    expect(mocks.addTeamMembers).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: expect.objectContaining({ userId: 'owner-x', impersonatedBy: 'admin-1' }),
      })
    );
  });
});

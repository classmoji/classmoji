/**
 * The picker's Gitlab step: a pending membership in a Gitlab course becomes
 * active once the person has Gitlab connected (there is no second invite to
 * accept there). Each membership the load accepts gets one audit row in its
 * own classroom, for the person as their own actor (CLASSROOM_MEMBERSHIP /
 * UPDATE, `event: 'invite_accepted'`). A membership the write did not accept
 * (another load got there first) gets none, and a HEAD request changes
 * nothing. The Github step (`autoSendGithubInvites`) is told the same: the
 * loader passes it whether the request is HEAD.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  findProviderUsernames: vi.fn(),
  membershipFindMany: vi.fn(),
  updateManyAndReturn: vi.fn(),
  trigger: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  autoSendGithubInvites: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: vi.fn(async () => ({
    userId: 'user-1',
    token: 'ghu_token',
    session: { session: { id: 'sess-1' } },
  })),
  clearRevokedToken: vi.fn(),
}));
vi.mock('@classmoji/auth/client', () => ({ authClient: {} }));
vi.mock('@classmoji/auth/invite-token', () => ({
  verifyInviteToken: vi.fn(() => null),
  verifyStaffInviteToken: vi.fn(() => null),
}));
vi.mock('~/utils/helpers', () => ({
  checkAuth: (fn: unknown) => fn,
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('../autoGithubInvites.server', () => ({
  autoSendGithubInvites: (...a: unknown[]) => mocks.autoSendGithubInvites(...a),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    user: {
      findById: (...a: unknown[]) => mocks.findById(...a),
      findProviderUsernames: (...a: unknown[]) => mocks.findProviderUsernames(...a),
    },
    classroomLifecycle: {
      allowanceFor: vi.fn(async () => ({ limit: 1, active: [], canCreate: true })),
      assertCanCreateActive: vi.fn(async () => {}),
      isActiveClassroomLimitError: () => false,
    },
    classroomInvite: {
      claimPendingInvites: vi.fn(async () => ({ claimed: 0 })),
      claimInviteByToken: vi.fn(async () => ({ claimed: false })),
    },
    staffInvite: { findForAddress: vi.fn(async () => []) },
    audit: { record: vi.fn(async () => ({ written: true })) },
  },
  GitHubProvider: { getUserOctokit: vi.fn() },
  getGitProvider: vi.fn(),
  ensureClassroomTeam: vi.fn(),
  notificationService: { getForBell: vi.fn(async () => ({ items: [], unreadCount: 0 })) },
  pendingSurveyQuestions: vi.fn(async () => []),
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    account: { findMany: vi.fn(async () => [{ provider_id: 'gitlab', email: null }]) },
    classroomMembership: {
      findMany: (...a: unknown[]) => mocks.membershipFindMany(...a),
      updateManyAndReturn: (...a: unknown[]) => mocks.updateManyAndReturn(...a),
    },
  }),
}));
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: (...a: unknown[]) => mocks.trigger(...a) },
}));

vi.mock('antd', () => ({ Modal: () => null, Button: () => null }));
vi.mock('@classmoji/ui-components', () => ({
  useCallout: vi.fn(),
  Button: () => null,
  IconGithub: () => null,
}));
vi.mock('~/hooks', () => ({ useUser: vi.fn(), useDisclosure: vi.fn(), useGlobalFetcher: vi.fn() }));
vi.mock('~/store', () => ({ default: vi.fn() }));
vi.mock('~/components/features/landing', () => ({ ClassroomsLandingScreen: () => null }));
vi.mock('~/components/features/survey', () => ({ SurveyPrompt: () => null }));
vi.mock('~/components', () => ({ BannerDismissButton: () => null }));

const { loader } = await import('../route.tsx');

const runLoader = (method = 'GET') =>
  loader({
    request: new Request('http://localhost/select-organization', { method }),
  } as unknown as Parameters<typeof loader>[0]);

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findById.mockResolvedValue({
    id: 'user-1',
    email: 'student@example.edu',
    emailVerified: true,
    classroom_memberships: [],
    memberships: [],
  });
  mocks.findProviderUsernames.mockResolvedValue(new Map([['user-1', 'gl-student']]));
  mocks.membershipFindMany.mockResolvedValue([
    { id: 'mem-x', classroom: { git_org_id: 'org-x' } },
    { id: 'mem-y', classroom: { git_org_id: 'org-y' } },
  ]);
  // Only X was still pending when the write ran.
  mocks.updateManyAndReturn.mockResolvedValue([
    { id: 'mem-x', classroom_id: 'class-x', role: 'STUDENT' },
  ]);
  mocks.addClassroomAuditLog.mockResolvedValue(undefined);
  mocks.autoSendGithubInvites.mockResolvedValue({});
});

describe('the Gitlab auto-accept', () => {
  it('is for students: a staff member joins the class’s group from their card', async () => {
    await runLoader();
    expect(mocks.membershipFindMany.mock.calls[0][0]).toMatchObject({
      where: { user_id: 'user-1', role: 'STUDENT', has_accepted_invite: false },
    });
  });

  it('accepts the pending memberships and records each one the write accepted', async () => {
    await runLoader();

    expect(mocks.updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: { in: ['mem-x', 'mem-y'] }, has_accepted_invite: false },
      data: { has_accepted_invite: true },
      select: { id: true, classroom_id: true, role: true },
    });
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledWith({
      request: expect.any(Request),
      classroomId: 'class-x',
      userId: 'user-1',
      role: 'STUDENT',
      action: 'UPDATE',
      resourceType: 'CLASSROOM_MEMBERSHIP',
      resourceId: 'user-1',
      metadata: {
        tool: 'web:roster.gitlab_accept',
        event: 'invite_accepted',
        membership_id: 'mem-x',
        role: 'STUDENT',
      },
    });
    // The rest of the step runs as before: one activation per git organization.
    expect(mocks.trigger).toHaveBeenCalledTimes(2);
  });

  it('a membership another load accepted first gets no row from this one', async () => {
    mocks.updateManyAndReturn.mockResolvedValue([]);
    await runLoader();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('a HEAD request accepts nothing and records nothing', async () => {
    await runLoader('HEAD');
    expect(mocks.membershipFindMany).not.toHaveBeenCalled();
    expect(mocks.updateManyAndReturn).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
    expect(mocks.trigger).not.toHaveBeenCalled();
  });
});

describe('the Github step', () => {
  it('is told a page load is not a HEAD request', async () => {
    await runLoader();
    expect(mocks.autoSendGithubInvites).toHaveBeenCalledExactlyOnceWith('user-1', {
      impersonating: false,
      headRequest: false,
    });
  });

  it('is told a HEAD request is one', async () => {
    await runLoader('HEAD');
    expect(mocks.autoSendGithubInvites).toHaveBeenCalledExactlyOnceWith('user-1', {
      impersonating: false,
      headRequest: true,
    });
  });
});

/**
 * The class picker and an LMS learner's confined launch session: the picker
 * reads the session without `allowConfined`, so a confined browser is signed
 * out there. It is sent to `/` (whose root loader sends it on to its
 * classroom) and nothing runs for it: no invite is claimed, by address or by
 * an invite link's token, no Gitlab membership is accepted and no Github
 * invite is sent. It gets no staff invitation's card or dialog, and posting one
 * directly is refused.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  findProviderUsernames: vi.fn(),
  membershipFindMany: vi.fn(),
  updateManyAndReturn: vi.fn(),
  onOwnerAccepted: vi.fn(),
  trigger: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  autoSendGithubInvites: vi.fn(),
  claimPendingInvites: vi.fn(),
  claimInviteByToken: vi.fn(),
  findForAddress: vi.fn(),
  findByLink: vi.fn(),
  acceptStaffInvite: vi.fn(),
}));

// The server's contract (`getAuthSession`, pinned in packages/auth): a
// confined launch session is returned only to a caller that passes
// `allowConfined`; any other caller reads the browser as signed out.
vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: vi.fn(async (_request: Request, options?: { allowConfined?: boolean }) =>
    options?.allowConfined
      ? {
          userId: 'learner-1',
          session: { session: { id: 'sess-1' } },
          confined: { classroomId: 'class-x', classroomSlug: 'x', userId: 'learner-1' },
        }
      : null
  ),
  clearRevokedToken: vi.fn(),
}));
vi.mock('@classmoji/auth/client', () => ({ authClient: {} }));
vi.mock('@classmoji/auth/invite-token', () => ({
  verifyInviteToken: vi.fn(() => ({ email: 'learner@example.edu', classroomId: 'class-x' })),
  verifyStaffInviteToken: vi.fn(() => ({ inviteId: 'i', classroomId: 'class-x' })),
}));
// The real `checkAuth`, which the action's gate is.
vi.mock('~/utils/helpers', async () => ({
  checkAuth: (await vi.importActual<typeof import('~/utils/helpers')>('~/utils/helpers')).checkAuth,
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('~/utils/acceptStaffInvite.server', () => ({
  acceptStaffInvite: (...a: unknown[]) => mocks.acceptStaffInvite(...a),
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
      claimPendingInvites: (...a: unknown[]) => mocks.claimPendingInvites(...a),
      claimInviteByToken: (...a: unknown[]) => mocks.claimInviteByToken(...a),
    },
    staffInvite: {
      findForAddress: (...a: unknown[]) => mocks.findForAddress(...a),
      findByLink: (...a: unknown[]) => mocks.findByLink(...a),
    },
    planOwner: { onOwnerAccepted: (...a: unknown[]) => mocks.onOwnerAccepted(...a) },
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

const { action, loader } = await import('../route.tsx');
const { getAuthSession } = await import('@classmoji/auth/server');

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
});

describe('the picker and a confined launch session', () => {
  // MUTATION: read the session with allowConfined → fails.
  it('reads the session without admitting a confined one', async () => {
    await loader({
      request: new Request('http://localhost/select-organization'),
    } as unknown as Parameters<typeof loader>[0]);
    expect(getAuthSession).toHaveBeenCalledTimes(1);
    expect(vi.mocked(getAuthSession).mock.calls[0]![1]).toBeUndefined();
  });

  it('sends it to / and claims nothing, even with an invite link’s token', async () => {
    const response = (await loader({
      request: new Request('http://localhost/select-organization?invite=signed-token'),
    } as unknown as Parameters<typeof loader>[0])) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/');
    expect(mocks.findById).not.toHaveBeenCalled();
    expect(mocks.claimPendingInvites).not.toHaveBeenCalled();
    expect(mocks.claimInviteByToken).not.toHaveBeenCalled();
    expect(mocks.updateManyAndReturn).not.toHaveBeenCalled();
    expect(mocks.autoSendGithubInvites).not.toHaveBeenCalled();
    expect(mocks.findForAddress).not.toHaveBeenCalled();
    expect(mocks.findByLink).not.toHaveBeenCalled();
  });

  it('answers 403 to a staff invitation posted directly, and accepts nothing', async () => {
    const thrown = await (action as unknown as (args: unknown) => Promise<unknown>)({
      request: new Request('http://localhost/select-organization', {
        method: 'POST',
        body: JSON.stringify({ staff_invite: 'signed-token' }),
      }),
      params: {},
    }).catch((error: unknown) => error);
    expect((thrown as Response).status).toBe(403);
    expect(mocks.acceptStaffInvite).not.toHaveBeenCalled();
  });
});

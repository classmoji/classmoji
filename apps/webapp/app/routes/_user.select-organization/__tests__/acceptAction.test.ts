/**
 * The class picker's Accept for a staff invitation: only for the signed-in
 * person themselves, never while someone views as them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  acceptStaffInvite: vi.fn(),
  joinGitOrganization: vi.fn(),
  membershipFindMany: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({ getAuthSession: vi.fn() }));
vi.mock('@classmoji/auth/client', () => ({ authClient: {} }));
vi.mock('@classmoji/auth/invite-token', () => ({}));
vi.mock('~/utils/helpers', () => ({ checkAuth: (fn: unknown) => fn }));
vi.mock('~/utils/acceptStaffInvite.server', () => ({
  acceptStaffInvite: (...a: unknown[]) => mocks.acceptStaffInvite(...a),
}));
vi.mock('~/utils/joinGitOrganization.server', () => ({
  joinGitOrganization: (...a: unknown[]) => mocks.joinGitOrganization(...a),
}));
vi.mock('@classmoji/services', () => ({ ClassmojiService: {} }));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    classroomMembership: { findMany: (...a: unknown[]) => mocks.membershipFindMany(...a) },
  }),
  GIT_IDENTITY: {},
}));
vi.mock('@trigger.dev/sdk', () => ({ tasks: {} }));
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

const { action } = await import('../route.tsx');

const post = (body: unknown, impersonatedBy: string | null = null) =>
  (action as unknown as (args: unknown) => Promise<Record<string, unknown>>)({
    request: new Request('http://localhost/select-organization', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    user: { userId: 'user-a', session: { session: { id: 's', impersonatedBy } } },
  });

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.membershipFindMany.mockResolvedValue([]);
});

describe('accepting a staff invitation from the class picker', () => {
  it('accepts for the signed-in person and hands back Github’s page', async () => {
    mocks.acceptStaffInvite.mockResolvedValue({
      ok: true,
      outcome: 'invited',
      message: 'Invite sent.',
      invitationUrl: 'https://github.com/orgs/o/invitation',
    });
    expect(await post({ staff_invite: 'tok', user_id: 'someone-else' })).toMatchObject({
      success: 'Invite sent.',
      invitationUrl: 'https://github.com/orgs/o/invitation',
    });
    expect(mocks.acceptStaffInvite).toHaveBeenCalledExactlyOnceWith('user-a', 'tok');
    expect(mocks.joinGitOrganization).not.toHaveBeenCalled();
  });

  it('says a step is left once the membership is theirs, and not before', async () => {
    const failed = { ok: false, reason: 'failed', message: 'Try again.' };
    mocks.acceptStaffInvite.mockResolvedValueOnce({ ...failed, accepted: true });
    expect(await post({ staff_invite: 'tok' })).toMatchObject({
      error: 'Try again.',
      oneStepLeft: true,
    });
    mocks.acceptStaffInvite.mockResolvedValueOnce(failed);
    expect(await post({ staff_invite: 'tok' })).toMatchObject({ oneStepLeft: false });

    // The card's own retry: staff are in the class already, a student is not.
    mocks.joinGitOrganization.mockResolvedValue(failed);
    for (const role of ['TEACHER', 'STUDENT']) {
      mocks.membershipFindMany.mockResolvedValueOnce([
        { id: 'm', role, has_accepted_invite: false, classroom: {} },
      ]);
      expect(await post({ classroom_id: 'class-1' })).toMatchObject({
        oneStepLeft: role !== 'STUDENT',
      });
    }
  });

  it('is refused under View as', async () => {
    expect((await post({ staff_invite: 'tok' }, 'admin-1')).error).toBe(
      'You are viewing as someone else, so you cannot accept.'
    );
    expect(mocks.acceptStaffInvite).not.toHaveBeenCalled();
  });

  it('an invited class id is no membership: the other Accept finds nothing', async () => {
    expect(await post({ classroom_id: 'class-1' })).toMatchObject({ error: 'Classroom not found' });
    expect(await post({ staff_invite: { x: 1 } })).toMatchObject({ error: 'Classroom not found' });
    expect(mocks.acceptStaffInvite).not.toHaveBeenCalled();
    expect(mocks.joinGitOrganization).not.toHaveBeenCalled();
  });
});

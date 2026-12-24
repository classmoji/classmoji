/**
 * Accepting a staff invitation: the git account the class runs on comes first,
 * then the membership, and only then the git side.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  accountFindMany: vi.fn(),
  verify: vi.fn(),
  findByLink: vi.fn(),
  acceptInvite: vi.fn(),
  joinGitOrganization: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({ account: { findMany: (...a: unknown[]) => mocks.accountFindMany(...a) } }),
}));
vi.mock('@classmoji/auth/invite-token', () => ({
  verifyStaffInviteToken: (...a: unknown[]) => mocks.verify(...a),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    staffInvite: {
      findByLink: (...a: unknown[]) => mocks.findByLink(...a),
      acceptInvite: (...a: unknown[]) => mocks.acceptInvite(...a),
    },
  },
}));
vi.mock('~/utils/joinGitOrganization.server', () => ({
  joinGitOrganization: (...a: unknown[]) => mocks.joinGitOrganization(...a),
}));

const { acceptStaffInvite } = await import('../acceptStaffInvite.server');
const { LaunchOnlyRefusal } = await import('@classmoji/services/launch-only');

const LINK = { inviteId: 'inv-1', classroomId: 'class-1', expiresAt: new Date() };
const MEMBERSHIP = { id: 'mem-1', role: 'TEACHER' };
const classroomOn = (provider: 'GITHUB' | 'GITLAB') => ({
  id: 'class-1',
  git_organization: {
    provider,
    gitlab_instance_id: provider === 'GITLAB' ? 'school' : null,
  },
});
const CLOSED = 'This invitation is no longer open. Ask the person who invited you for a new one.';
const accept = () => acceptStaffInvite('user-a', 'tok');

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.verify.mockReturnValue(LINK);
  mocks.findByLink.mockResolvedValue({ classroom: classroomOn('GITHUB') });
  mocks.accountFindMany.mockResolvedValue([{ account_id: '7' }]);
  mocks.acceptInvite.mockResolvedValue(MEMBERSHIP);
  mocks.joinGitOrganization.mockResolvedValue({ ok: true, outcome: 'invited', message: 'sent' });
});

describe('acceptStaffInvite', () => {
  it('makes the membership, then joins the organization with it', async () => {
    expect(await accept()).toMatchObject({ ok: true, outcome: 'invited' });
    expect(mocks.acceptInvite).toHaveBeenCalledExactlyOnceWith(
      'user-a',
      LINK,
      'web:staff.accept_invite'
    );
    expect(mocks.joinGitOrganization).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-a',
      membership: MEMBERSHIP,
      classroom: classroomOn('GITHUB'),
      tool: 'web:staff.accept_invite',
    });
  });

  it.each([
    ['a link that is not ours or has expired', () => mocks.verify.mockReturnValue(null)],
    ['one that is not open any more', () => mocks.findByLink.mockResolvedValue(null)],
    ['one taken or cancelled just before', () => mocks.acceptInvite.mockResolvedValue(null)],
    [
      'an account an LMS launch made',
      () => mocks.acceptInvite.mockRejectedValue(new LaunchOnlyRefusal()),
    ],
  ])('answers closed for %s, and starts nothing on Github', async (_case, arrange) => {
    arrange();
    expect(await accept()).toEqual({ ok: false, reason: 'failed', message: CLOSED });
    expect(mocks.joinGitOrganization).not.toHaveBeenCalled();
  });

  it.each([
    ['GITHUB', [], 'Github'],
    ['GITLAB', [], 'Gitlab'],
    // Theirs is on gitlab.com, the class on its own server.
    ['GITLAB', [{ account_id: '7' }], 'Gitlab'],
  ] as const)('waits for the %s account the class runs on', async (provider, accounts, name) => {
    mocks.findByLink.mockResolvedValue({ classroom: classroomOn(provider) });
    mocks.accountFindMany.mockResolvedValue(accounts);
    expect(await accept()).toEqual({
      ok: false,
      reason: 'needs_connect',
      provider,
      message: `Connect the ${name} account you use for this class first.`,
    });
    expect(mocks.acceptInvite).not.toHaveBeenCalled();
  });

  it('takes an account on the class’s own Gitlab server', async () => {
    mocks.findByLink.mockResolvedValue({ classroom: classroomOn('GITLAB') });
    mocks.accountFindMany.mockResolvedValue([{ account_id: 'school:7' }]);
    expect(await accept()).toMatchObject({ ok: true });
  });

  it('keeps the membership when the git side fails, and says a step is left', async () => {
    mocks.joinGitOrganization.mockResolvedValue({
      ok: false,
      reason: 'failed',
      message: 'Try again.',
    });
    expect(await accept()).toEqual({
      ok: false,
      reason: 'failed',
      message: 'Try again.',
      accepted: true,
    });
  });

  it('says so to someone who has the role already, and starts nothing', async () => {
    mocks.acceptInvite.mockResolvedValue('already_held');
    expect(await accept()).toEqual({
      ok: false,
      reason: 'failed',
      message: 'You already have this role in this class.',
    });
    expect(mocks.joinGitOrganization).not.toHaveBeenCalled();
  });
});

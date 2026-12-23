import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The class picker sends a pending member's Github org invite on its own.
 * Pins: only the signed-in user's own pending memberships (every role, owners
 * included) in active Github classes are touched, nothing runs while
 * impersonating or for a HEAD request, the cards get Github's accept page per
 * classroom, and a failure is not retried (and re-audited) on every load.
 */

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  joinGitOrganization: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({ classroomMembership: { findMany: (...a: unknown[]) => mocks.findMany(...a) } }),
}));

vi.mock('~/utils/joinGitOrganization.server', () => ({
  joinGitOrganization: (...a: unknown[]) => mocks.joinGitOrganization(...a),
}));

const { autoSendGithubInvites } = await import('../autoGithubInvites.server');

const membership = (id: string, classroomId: string, role = 'STUDENT') => ({
  id,
  role,
  classroom: { id: classroomId, slug: classroomId, name: classroomId, git_organization: {} },
});

/** A page load by the user themselves. */
const LOAD = { impersonating: false, headRequest: false };

beforeEach(() => {
  mocks.findMany.mockReset();
  mocks.joinGitOrganization.mockReset();
});

describe('autoSendGithubInvites', () => {
  it('does nothing while impersonating', async () => {
    expect(await autoSendGithubInvites('user-a', { ...LOAD, impersonating: true })).toEqual({});
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it('does nothing for a HEAD request, and looks for a page load', async () => {
    expect(
      await autoSendGithubInvites('user-a', { impersonating: false, headRequest: true })
    ).toEqual({});
    expect(mocks.findMany).not.toHaveBeenCalled();

    mocks.findMany.mockResolvedValue([]);
    await autoSendGithubInvites('user-a', { impersonating: false, headRequest: false });
    expect(mocks.findMany).toHaveBeenCalledTimes(1);
  });

  it("asks only for the user's own pending memberships in Github classes: a student’s once the class is open", async () => {
    mocks.findMany.mockResolvedValue([]);
    await autoSendGithubInvites('user-a', LOAD);
    expect(mocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          user_id: 'user-a',
          role: { in: ['STUDENT', 'TEACHER', 'ASSISTANT', 'OWNER'] },
          has_accepted_invite: false,
          OR: [{ role: { not: 'STUDENT' } }, { classroom: { status: 'ACTIVE' } }],
          // Never a student of a class whose students need no git account.
          NOT: { role: 'STUDENT', classroom: { students_use_git: false } },
          classroom: {
            is_archived: false,
            is_example: false,
            git_organization: { provider: 'GITHUB' },
          },
        },
      })
    );
  });

  it('returns the accept page per classroom for sent or open invites', async () => {
    mocks.findMany.mockResolvedValue([membership('m1', 'class-x'), membership('m2', 'class-y')]);
    mocks.joinGitOrganization
      .mockResolvedValueOnce({ ok: true, outcome: 'invited', invitationUrl: 'https://x' })
      .mockResolvedValueOnce({ ok: true, outcome: 'added_to_team' });

    const urls = await autoSendGithubInvites('user-a', LOAD);

    expect(urls).toEqual({ 'class-x': 'https://x' });
    expect(mocks.joinGitOrganization).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-a',
        membership: { id: 'm1', role: 'STUDENT' },
        tool: 'select-organization:auto',
      })
    );
  });

  it("sends a co-owner's invite in their own class only, with their role", async () => {
    // The lookup is bound to the signed-in user's id; only her rows come back.
    mocks.findMany.mockResolvedValue([membership('m-owner', 'class-x', 'OWNER')]);
    mocks.joinGitOrganization.mockResolvedValue({
      ok: true,
      outcome: 'invited',
      invitationUrl: 'https://github.com/orgs/x/invitation',
    });

    const urls = await autoSendGithubInvites('user-a', LOAD);

    expect(mocks.findMany.mock.calls[0][0].where.user_id).toBe('user-a');
    expect(mocks.joinGitOrganization).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: 'user-a',
        membership: { id: 'm-owner', role: 'OWNER' },
        tool: 'select-organization:auto',
      })
    );
    expect(urls).toEqual({ 'class-x': 'https://github.com/orgs/x/invitation' });
  });

  it('does not retry a failed invite on the next load', async () => {
    mocks.findMany.mockResolvedValue([membership('m-fail', 'class-z')]);
    mocks.joinGitOrganization.mockResolvedValue({ ok: false, reason: 'failed', message: 'x' });

    await autoSendGithubInvites('user-b', LOAD);
    await autoSendGithubInvites('user-b', LOAD);

    expect(mocks.joinGitOrganization).toHaveBeenCalledTimes(1);
  });

  it('never breaks the picker when the lookup fails', async () => {
    mocks.findMany.mockRejectedValue(new Error('db down'));
    expect(await autoSendGithubInvites('user-c', LOAD)).toEqual({});
  });
});

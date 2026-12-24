import getPrisma from '@classmoji/database';
import { verifyStaffInviteToken } from '@classmoji/auth/invite-token';
import { ClassmojiService } from '@classmoji/services';
import { LaunchOnlyRefusal } from '@classmoji/services/launch-only';
import { parseGitlabId } from '@classmoji/utils';
import { joinGitOrganization, type GitJoinResult } from '~/utils/joinGitOrganization.server';

/**
 * Whether a person has the git account a class runs on: `other_gitlab` when
 * theirs is on another Gitlab server than the class's (an account holds one).
 */
export type StaffGitAccount = 'ready' | 'missing' | 'other_gitlab';

export const staffGitAccount = async (
  userId: string,
  org: { provider: string; gitlab_instance_id: string | null }
): Promise<StaffGitAccount> => {
  const isGitLab = org.provider === 'GITLAB';
  const accounts = await getPrisma().account.findMany({
    where: {
      user_id: userId,
      provider_id: isGitLab ? 'gitlab' : 'github',
      username: { not: null },
    },
    select: { account_id: true },
  });
  if (accounts.length === 0) return 'missing';
  return !isGitLab ||
    accounts.some(a => parseGitlabId(a.account_id).instanceId === org.gitlab_instance_id)
    ? 'ready'
    : 'other_gitlab';
};

const TOOL = 'web:staff.accept_invite';

/**
 * Accept the staff invitation a link is for, as the signed-in person: they
 * become a member, and only then does the git side start
 * (`joinGitOrganization`), which the class card tries again if it fails.
 * Without the git account the class runs on, nothing changes. `accepted` says
 * the membership is theirs, whatever became of the git side.
 * The caller refuses View as.
 */
export const acceptStaffInvite = async (
  userId: string,
  token: string
): Promise<GitJoinResult & { accepted?: boolean }> => {
  const closed = {
    ok: false,
    reason: 'failed',
    message: 'This invitation is no longer open. Ask the person who invited you for a new one.',
  } as const;
  const link = verifyStaffInviteToken(token);
  const invite = link && (await ClassmojiService.staffInvite.findByLink(link));
  if (!invite) return closed;

  const { classroom } = invite;
  if ((await staffGitAccount(userId, classroom.git_organization)) !== 'ready') {
    const provider = classroom.git_organization.provider === 'GITLAB' ? 'GITLAB' : 'GITHUB';
    return {
      ok: false,
      reason: 'needs_connect',
      provider,
      message: `Connect the ${provider === 'GITLAB' ? 'Gitlab' : 'Github'} account you use for this class first.`,
    };
  }
  const membership = await ClassmojiService.staffInvite
    .acceptInvite(userId, link, TOOL)
    .catch((error: unknown) => {
      // An account an LMS launch made takes no role; the invitation stays open.
      if (error instanceof LaunchOnlyRefusal) return null;
      throw error;
    });
  if (membership === 'already_held') {
    return { ok: false, reason: 'failed', message: 'You already have this role in this class.' };
  }
  if (!membership) return closed;
  const joined = await joinGitOrganization({ userId, membership, classroom, tool: TOOL });
  return { ...joined, accepted: true };
};

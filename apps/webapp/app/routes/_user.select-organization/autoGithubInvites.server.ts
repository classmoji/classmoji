import getPrisma from '@classmoji/database';
import { joinGitOrganization } from '~/utils/joinGitOrganization.server';

/** A failed automatic invite is not retried on every load, which would audit each one. */
const AUTO_INVITE_RETRY_MS = 10 * 60 * 1000;
const autoInviteFailedAt = new Map<string, number>();

/**
 * Send or find the Github org invite for each of the user's pending
 * memberships in a Github class (an active one, for a student), or accept the membership when they
 * are already in the organization. Every role: a co-owner added through Staff
 * is pending until they join the organization, like the rest of the staff,
 * though the picker always shows them as an owner. Returns classroom id →
 * Github's accept page, for the cards and the notice above them. Never
 * throws: the picker must render regardless. Not while impersonating (an
 * admin must not join on the user's behalf) nor for a HEAD request (only a
 * page load changes memberships and writes their rows).
 */
export async function autoSendGithubInvites(
  userId: string,
  { impersonating, headRequest }: { impersonating: boolean; headRequest: boolean }
): Promise<Record<string, string>> {
  if (impersonating || headRequest) return {};
  try {
    const pending = await getPrisma().classroomMembership.findMany({
      where: {
        user_id: userId,
        // Every role, on purpose: owners added through Staff are pending too.
        role: { in: ['STUDENT', 'TEACHER', 'ASSISTANT', 'OWNER'] },
        has_accepted_invite: false,
        // Students wait for the class to open; staff finish joining before it does.
        OR: [{ role: { not: 'STUDENT' } }, { classroom: { status: 'ACTIVE' } }],
        // A student of a class whose students need no git account is never
        // invited to its organization.
        NOT: { role: 'STUDENT', classroom: { students_use_git: false } },
        classroom: {
          is_archived: false,
          is_example: false,
          git_organization: { provider: 'GITHUB' },
        },
      },
      select: { id: true, role: true, classroom: { include: { git_organization: true } } },
    });
    const now = Date.now();
    const results = await Promise.all(
      pending
        .filter(m => now - (autoInviteFailedAt.get(m.id) ?? 0) > AUTO_INVITE_RETRY_MS)
        .map(async m => {
          const result = await joinGitOrganization({
            userId,
            membership: { id: m.id, role: m.role },
            classroom: m.classroom,
            tool: 'select-organization:auto',
          });
          if (!result.ok && result.reason === 'failed') autoInviteFailedAt.set(m.id, now);
          return [m.classroom.id, result.ok ? result.invitationUrl : undefined] as const;
        })
    );
    return Object.fromEntries(results.filter((r): r is readonly [string, string] => !!r[1]));
  } catch (error) {
    console.error('Failed to send Github org invites automatically:', error);
    return {};
  }
}

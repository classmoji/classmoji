import { redirect, useFetcher, useLocation, useNavigate, useSearchParams } from 'react-router';
import { fallbackMode } from '~/utils/sessionMode.server';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Button as AntdButton } from 'antd';
import { Button, IconGithub, useCallout } from '@classmoji/ui-components';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import { BannerDismissButton, InlineNotice } from '~/components';
import ActiveClassLimitNotice, {
  isOverActiveClassLimit,
} from '~/components/features/plan/ActiveClassLimitNotice';

import { useUser, useDisclosure } from '~/hooks';
import { getAuthSession } from '@classmoji/auth/server';
import {
  signStaffInviteToken,
  verifyInviteToken,
  verifyStaffInviteToken,
} from '@classmoji/auth/invite-token';
import GitHubIcon from '../_index/github.svg';
import { addClassroomAuditLog, checkAuth } from '~/utils/helpers';
import { hashHue } from '~/utils/hue';
import { connectGithub, connectGitlabAt, isGithubConnectError } from '~/utils/connectGitAccount';
import {
  GITHUB_ON_ANOTHER_ACCOUNT,
  GithubAccountMerge,
} from '~/components/features/account/GithubAccountMerge';

import { ClassmojiService, notificationService, pendingSurveyQuestions } from '@classmoji/services';
import { ActionTypes, roleSettings } from '~/constants';
import { onePerClass, pickClassMembership } from '~/utils/classMemberships';
import useStore from '~/store';
import getPrisma from '@classmoji/database';
import { tasks } from '@trigger.dev/sdk';
import { joinGitOrganization } from '~/utils/joinGitOrganization.server';
import { studentsWithoutGit } from '@classmoji/utils';
import { acceptStaffInvite, staffGitAccount } from '~/utils/acceptStaffInvite.server';
import { STAFF_ROLE_NOUN } from '@classmoji/utils';
import { StaffInviteDialog, staffInvitePath, type OpenStaffInvite } from './StaffInviteDialog';
import { autoSendGithubInvites } from './autoGithubInvites.server';
import type { Route } from './+types/route';
import { sessionImpersonator } from '@classmoji/auth/request-impersonator';
import { recordRefusal } from '@classmoji/auth/refusal-audit';
import type { AppUser, MembershipOrganization, MembershipWithOrganization } from '~/types';
import {
  ClassroomsLandingScreen,
  type LandingClass,
  type LandingRole,
} from '~/components/features/landing';
import type { NotificationRole } from '~/components/features/notifications';
import { SurveyPrompt } from '~/components/features/survey';

interface SelectOrganizationMembership extends MembershipWithOrganization {
  has_accepted_invite: boolean;
  organization: MembershipOrganization & {
    status?: 'ACTIVE' | 'LOCKED' | 'UNPUBLISHED';
    is_archived?: boolean;
  };
}

/** A membership as this page sends it to the browser (see toLandingMembership). */
type LandingMembership = Pick<
  SelectOrganizationMembership,
  'id' | 'role' | 'has_accepted_invite' | 'organization'
> & { pin_order: number | null };

/**
 * What the landing screen reads of a membership: its id, role, invite state
 * and pin, and its classroom's own fields (but `join_code`, `plan_owner_id`
 * and `created_by`) with the git organization's id, provider, login and avatar.
 */
const toLandingMembership = (m: SelectOrganizationMembership): LandingMembership => {
  // Not sent: the other members, the invite link's code (owner only, and not
  // read here), the plan owner's and the creator's id.
  const {
    memberships: _otherMemberships,
    git_organization: gitOrganization,
    join_code: _joinCode,
    plan_owner_id: _planOwnerId,
    created_by: _createdBy,
    ...classroom
  } = m.organization as SelectOrganizationMembership['organization'] & {
    memberships?: unknown;
    join_code?: unknown;
    plan_owner_id?: unknown;
    created_by?: unknown;
    git_organization: MembershipOrganization['git_organization'] & {
      avatar_url?: string | null;
      base_url?: string | null;
    };
  };
  return {
    id: m.id,
    role: m.role,
    has_accepted_invite: m.has_accepted_invite,
    pin_order: (m as { pin_order?: number | null }).pin_order ?? null,
    organization: {
      ...classroom,
      git_organization: {
        id: gitOrganization.id,
        provider: gitOrganization.provider,
        provider_id: gitOrganization.provider_id,
        login: gitOrganization.login,
        avatar_url: gitOrganization.avatar_url ?? null,
        // Which Gitlab a student connects to join: empty means gitlab.com.
        base_url: (gitOrganization as { base_url?: string | null }).base_url ?? null,
      },
    } as SelectOrganizationMembership['organization'],
  };
};

const LINK_ERRORS: Record<string, string> = {
  account_already_linked_to_different_user:
    'That account already belongs to another Classmoji account. Sign out and sign in with it to use it.',
  // A Github account, which an empty old account can hand over (GithubAccountMerge).
  github_on_another_account:
    'That Github account is connected to another Classmoji account. If that account is yours and empty, you can move Github to this one: the class list and Settings, Connections, show how.',
  gitlab_already_connected: 'Your Classmoji account already has another Gitlab connected.',
};

export const loader = async ({ request }: Route.LoaderArgs) => {
  const authData = await getAuthSession(request);

  // Set by the roster invite link (#343): a signed token naming the invited
  // address. Anything that does not verify is treated as absent.
  const inviteToken = new URL(request.url).searchParams.get('invite');
  const invite = inviteToken ? verifyInviteToken(inviteToken) : null;
  const inviteEmail = invite?.email ?? null;

  if (!authData?.userId) return redirect('/');
  let user = await ClassmojiService.user.findById(authData.userId, { includeMemberships: true });
  if (!user) return redirect('/');

  // The root loader runs this check too, but in parallel with this one, so it
  // is repeated here: nothing below (the invite claim especially) may run for
  // an account that has not confirmed an email.
  if (!user.email || !user.emailVerified) {
    // Hand the token to registration: it prefills the address and stands in
    // for the verification code.
    // `next` brings the link back here, whatever address they register.
    if (!inviteToken) return redirect('/registration');
    const token = encodeURIComponent(inviteToken);
    const next = encodeURIComponent(`/select-organization?invite=${token}`);
    return redirect(`/registration?invite=${token}&next=${next}`);
  }
  const gitAccounts = await getPrisma().account.findMany({
    where: { user_id: user.id, provider_id: { in: ['github', 'gitlab'] }, username: { not: null } },
    select: { provider_id: true },
  });
  // No Github or Gitlab connected yet: the classrooms they were invited to are
  // still listed (joining one asks for the account it needs); with none, the
  // page only asks them to connect.
  const needsGitAccount = gitAccounts.length === 0;
  const linkParams = new URL(request.url).searchParams;
  // Gitlab's refusal carries the same code: only a Github connect is marked.
  const githubElsewhere = isGithubConnectError(linkParams, GITHUB_ON_ANOTHER_ACCOUNT);
  const linkErrorCode = githubElsewhere ? 'github_on_another_account' : linkParams.get('error');
  const linkError = linkErrorCode
    ? (LINK_ERRORS[linkErrorCode] ?? 'Connecting your account failed. Please try again.')
    : null;

  if (user) {
    let typedUser = user as AppUser;
    // Surface ALL memberships — including archived classrooms — so the
    // landing screen can show them in the Archived section.
    typedUser.memberships = (typedUser.memberships ?? []) as SelectOrganizationMembership[];

    // Claim any classroom invite addressed to this user before the page renders.
    // This is the post-login seam: it is the default OAuth callbackURL, `email`
    // is guaranteed above, and the claim is idempotent — so a student invited at
    // an address they did not register with is picked up on their next sign-in
    // instead of being stranded forever (#307). Never let it block the picker.
    try {
      // Each membership the claim creates is recorded for this person (and the
      // admin viewing as them, if any).
      const { claimed } = await ClassmojiService.classroomInvite.claimPendingInvites(typedUser.id, {
        tool: 'web:roster.invite_email',
        impersonatedBy: sessionImpersonator(authData),
      });
      if (claimed > 0) {
        const refreshedUser = await ClassmojiService.user.findById(typedUser.id, {
          includeMemberships: true,
        });
        if (refreshedUser) {
          user = refreshedUser;
          typedUser = user as AppUser;
          typedUser.memberships = (typedUser.memberships ?? []) as SelectOrganizationMembership[];
        }
      }
    } catch (error) {
      console.error('Failed to claim pending classroom invites:', error);
    }

    // An invite link whose address is not one of theirs (they registered
    // first, with another address): the signed token proves they read the
    // invited inbox, as it does at registration, so claim the one invite it
    // names (#849). Only while that invite still exists (revoked or claimed
    // means nothing happens), and never while viewing as someone.
    const impersonatingForInvite = !!(
      authData.session as { session?: { impersonatedBy?: string | null } } | undefined
    )?.session?.impersonatedBy;
    if (invite && !impersonatingForInvite) {
      try {
        const result = await ClassmojiService.classroomInvite.claimInviteByToken(
          typedUser.id,
          invite
        );
        if (result.claimed) {
          // The claim is saved: a failed write is reported (`audit_miss`), and
          // the list below still shows the new class.
          await ClassmojiService.audit.record({
            user_id: typedUser.id,
            classroom_id: result.classroomId,
            role: 'STUDENT',
            action: 'CREATE',
            resource_type: 'CLASSROOM_MEMBERSHIP',
            // The person, by user id; their new membership beside it.
            resource_id: typedUser.id,
            data: { tool: 'web:roster.invite_token', membership_id: result.membershipId },
          });
          // The invite was the staff adding them back: the claim lifted their
          // removal block there, recorded for them as the claim is.
          if (result.blocksLifted > 0) {
            await ClassmojiService.ltiBlock.recordLift(
              { userId: typedUser.id, role: 'STUDENT', tool: 'web:roster.invite_token' },
              { classroomId: result.classroomId, userId: typedUser.id, rows: result.blocksLifted }
            );
          }
          const refreshedUser = await ClassmojiService.user.findById(typedUser.id, {
            includeMemberships: true,
          });
          if (refreshedUser) {
            user = refreshedUser;
            typedUser = user as AppUser;
            typedUser.memberships = (typedUser.memberships ?? []) as SelectOrganizationMembership[];
          }
        }
      } catch (error) {
        console.error('Failed to claim the invite link:', error);
      }
    }

    // GitLab courses have no second invite to accept (on Github, "pending"
    // means the Github org invite is still open), so a pending GitLab-course
    // membership becomes active as soon as the student has GitLab connected.
    // Flipped here first so a reload never re-triggers; the task then creates
    // their projects. Runs after the invite claim so a just-claimed invite
    // counts. Not during impersonation: an admin must not enroll on the user's
    // behalf. Not for a HEAD request either: only a page load changes the
    // memberships (and writes their rows).
    try {
      const impersonatingNow = !!(
        authData.session as { session?: { impersonatedBy?: string | null } } | undefined
      )?.session?.impersonatedBy;
      const pendingGitLab =
        impersonatingNow || request.method === 'HEAD'
          ? []
          : await getPrisma().classroomMembership.findMany({
              where: {
                user_id: typedUser.id,
                // Staff are put in the class's group first: their card does it.
                role: 'STUDENT',
                has_accepted_invite: false,
                // Where students need no git account, Accept is theirs to click.
                classroom: { students_use_git: true, git_organization: { provider: 'GITLAB' } },
              },
              select: { id: true, classroom: { select: { git_org_id: true } } },
            });
      const gitlabUsername =
        pendingGitLab.length > 0
          ? (await ClassmojiService.user.findProviderUsernames([typedUser.id], 'GITLAB')).get(
              typedUser.id
            )
          : undefined;
      if (gitlabUsername) {
        const accepted = await getPrisma().classroomMembership.updateManyAndReturn({
          where: { id: { in: pendingGitLab.map(m => m.id) }, has_accepted_invite: false },
          data: { has_accepted_invite: true },
          select: { id: true, classroom_id: true, role: true },
        });
        for (const gitOrganizationId of new Set(pendingGitLab.map(m => m.classroom.git_org_id))) {
          await tasks.trigger('activate_membership', { login: gitlabUsername, gitOrganizationId });
        }
        // One row per membership this load accepted, in its own classroom,
        // for the person as their own actor (a membership another load
        // accepted first is not this one's), once the activation runs are
        // queued.
        for (const membership of accepted) {
          await addClassroomAuditLog({
            request,
            classroomId: membership.classroom_id,
            userId: typedUser.id,
            role: membership.role,
            action: 'UPDATE',
            resourceType: 'CLASSROOM_MEMBERSHIP',
            resourceId: typedUser.id,
            metadata: {
              tool: 'web:roster.gitlab_accept',
              event: 'invite_accepted',
              membership_id: membership.id,
              role: membership.role,
            },
          });
        }
        const refreshedUser = await ClassmojiService.user.findById(typedUser.id, {
          includeMemberships: true,
        });
        if (refreshedUser) {
          user = refreshedUser;
          typedUser = user as AppUser;
          typedUser.memberships = (typedUser.memberships ?? []) as SelectOrganizationMembership[];
        }
      }
    } catch (error) {
      console.error('Failed to activate Gitlab course memberships:', error);
    }

    // A pending student of a class whose students need no git account is
    // never accepted here: the person accepts with the card's Accept (the
    // action), as joining a class is their own decision.

    // Github classes this person was added to as a student (roster, or an
    // invite link they did not finish) or as staff, owners included: send the
    // org invite without a click, or find the one Github still holds, so each
    // card can link straight to Github's accept page; someone already in the
    // organization is accepted. Github is asked each load (no stored flag),
    // which also re-sends an invitation that expired. Not during impersonation
    // nor for a HEAD request, like the Gitlab step.
    const acceptUrls = await autoSendGithubInvites(typedUser.id, {
      impersonating: !!(
        authData.session as { session?: { impersonatedBy?: string | null } } | undefined
      )?.session?.impersonatedBy,
      headRequest: request.method === 'HEAD',
    });

    // Runs after the invite claim above so a freshly-claimed student membership
    // counts toward the audience filter. Never asked during impersonation: a
    // platform admin must not answer on the user's behalf.
    const impersonating = !!(
      authData.session as { session?: { impersonatedBy?: string | null } } | undefined
    )?.session?.impersonatedBy;
    const [{ items, unreadCount }, surveyQuestions] = await Promise.all([
      notificationService.getForBell(typedUser.id),
      impersonating
        ? []
        : pendingSurveyQuestions(typedUser.id).catch(error => {
            console.error('Failed to load survey questions:', error);
            return [];
          }),
    ]);
    const notifications = items.map(n => ({
      id: n.id,
      type: n.type,
      title: n.title,
      resource_type: n.resource_type,
      resource_id: n.resource_id,
      read_at: n.read_at ? n.read_at.toISOString() : null,
      created_at: n.created_at.toISOString(),
      classroom: n.classroom,
      metadata: (n.metadata ?? null) as Record<string, unknown> | null,
    }));

    // Every classroom is listed, Github and Gitlab alike, whichever way the
    // person signed in. Outside a classroom, Github's words apply when they
    // have it connected (e.g. Github Classroom import), else Gitlab's.
    const gitMode = fallbackMode({
      has_github: gitAccounts.some(a => a.provider_id === 'github'),
      has_gitlab: gitAccounts.some(a => a.provider_id === 'gitlab'),
    });

    const membershipRoles: Record<string, NotificationRole[]> = {};
    for (const m of typedUser.memberships ?? []) {
      const orgId = (m as SelectOrganizationMembership).organization?.id;
      const role = m.role as NotificationRole;
      if (orgId && !membershipRoles[orgId]?.includes(role)) {
        membershipRoles[orgId] = [...(membershipRoles[orgId] ?? []), role];
      }
    }

    // Staff invitations (`staffInvite.service.ts`): a card for each sent to this
    // person's confirmed address, and the one a link is for, opened. Reading
    // them changes nothing. None while viewing as someone: a card carries the
    // link that accepts it.
    const staffLink = impersonatingForInvite ? null : verifyStaffInviteToken(inviteToken);
    const [addressed, linked] = await Promise.all([
      impersonatingForInvite ? [] : ClassmojiService.staffInvite.findForAddress(typedUser.id),
      staffLink && ClassmojiService.staffInvite.findByLink(staffLink),
    ]);
    const isStaffOf = (classroomId: string | undefined, role?: string) =>
      (typedUser.memberships ?? []).some(
        m => m.organization?.id === classroomId && (role ? m.role === role : m.role !== 'STUDENT')
      );
    const staffInvites = addressed.map(({ id, role, expires_at, invited_by, classroom }) => {
      const { memberships: _own, ...organization } = classroom;
      const card = { id, role, has_accepted_invite: false, organization };
      return {
        membership: toLandingMembership({
          ...card,
          organization: { ...organization, login: classroom.slug },
        } as unknown as SelectOrganizationMembership),
        invitedBy: invited_by?.name ?? null,
        token:
          expires_at > new Date()
            ? signStaffInviteToken({
                inviteId: id,
                classroomId: classroom.id,
                expiresAt: expires_at,
              })
            : null,
      };
    });
    const openInvite: OpenStaffInvite | null =
      linked && inviteToken && !isStaffOf(linked.classroom.id, linked.role)
        ? {
            token: inviteToken,
            role: linked.role as OpenStaffInvite['role'],
            invitedBy: linked.invited_by?.name ?? null,
            className: linked.classroom.name,
            provider: linked.classroom.git_organization.provider === 'GITLAB' ? 'GITLAB' : 'GITHUB',
            gitlabHost: linked.classroom.git_organization.base_url,
            gitAccount: await staffGitAccount(typedUser.id, linked.classroom.git_organization),
            notOpenYet: linked.classroom.status === 'UNPUBLISHED' && linked.role !== 'OWNER',
          }
        : null;
    // A link that opens nothing (expired, cancelled, accepted, sent again),
    // whatever else is on the page: `member` for someone on that staff already.
    const inviteClosed =
      !inviteToken || invite || impersonatingForInvite || openInvite
        ? null
        : isStaffOf(staffLink?.classroomId)
          ? ('member' as const)
          : ('closed' as const);

    // A registered user arriving from an invite link whose address is not one
    // of theirs, and whose token claimed nothing (expired, revoked, claimed by
    // someone else, or viewing as): tell them why and where to fix it.
    const sameAddress = (a: string | null | undefined) =>
      !!a && !!inviteEmail && a.toLowerCase() === inviteEmail.toLowerCase();
    // Not for a member of the invite's classroom: that invite is done (this
    // load just claimed it, or an earlier one did).
    const inviteEmailMismatch =
      inviteEmail &&
      !(typedUser.memberships ?? []).some(m => m.organization?.id === invite?.classroomId) &&
      !sameAddress(typedUser.email)
        ? inviteEmail
        : null;

    if (
      needsGitAccount &&
      (typedUser.memberships ?? []).length === 0 &&
      staffInvites.length === 0 &&
      !openInvite
    ) {
      return { needsGithub: true as const, linkError, githubElsewhere, inviteClosed };
    }

    // The viewer's own Free-plan allowance, for the over-limit notice. Their
    // own classes only; empty for a Pro user.
    const allowance = await ClassmojiService.classroomLifecycle.allowanceFor(typedUser.id);

    return {
      activeClassAllowance: { limit: allowance.limit, active: allowance.active },
      // The signed-in user comes from the root loader (useUser), not from here:
      // the service user carries whole membership and organization rows.
      gitMode,
      memberships: (typedUser.memberships as SelectOrganizationMembership[]).map(
        toLandingMembership
      ),
      githubAppName: process.env.GITHUB_APP_NAME,
      notifications,
      unreadCount,
      membershipRoles,
      surveyQuestions,
      inviteEmailMismatch,
      staffInvites,
      openInvite,
      inviteClosed,
      linkError,
      githubElsewhere,
      acceptUrls,
    };
  } else {
    return redirect('/registration');
  }
};

// ───────── helpers ─────────

const INVITE_CLOSED = {
  closed:
    'This invitation link no longer works. If you still need it, ask the person who invited you for a new one.',
  member:
    'You are already on the staff of this class, and this invitation link adds nothing. If you expected another role, ask the person who invited you for a new one.',
};

function deriveRole(role: string, hasAcceptedInvite: boolean, isGitLab = false): LandingRole {
  // On Gitlab the card is where a new co-owner finishes joining, too.
  if (!hasAcceptedInvite && (role !== 'OWNER' || isGitLab)) return 'PENDING INVITE';
  if (role === 'OWNER') return 'OWNER';
  // TEACHER used to fold into the OWNER card, which sent teachers to
  // /admin/:class/dashboard — a prefix their membership cannot open. It carries
  // its own landing role so the card routes to /teacher.
  if (role === 'TEACHER') return 'TEACHER';
  if (role === 'ASSISTANT') return 'ASSISTANT';
  return 'STUDENT';
}

function formatUpdated(d: Date | string | null | undefined): string {
  if (!d) return '—';
  const date = typeof d === 'string' ? new Date(d) : d;
  if (Number.isNaN(date.getTime())) return '—';
  const diffMs = Date.now() - date.getTime();
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  const years = Math.floor(months / 12);
  return `${years}y ago`;
}

function buildLandingClasses(allMemberships: LandingMembership[]): LandingClass[] {
  // One card per class for the roles accepted there, at the highest of them (a
  // class creator holds every role plus a test student). A pending invite keeps
  // its own card: it is where the person accepts it. Pinning acts on the card's
  // own row, so its pin is that row's.
  const classIdOf = (m: LandingMembership) => String(m.organization.id);
  const memberships = [
    ...onePerClass(
      allMemberships.filter(m => m.has_accepted_invite),
      classIdOf
    ),
    ...allMemberships.filter(m => !m.has_accepted_invite),
  ];
  const items = memberships.map(m => {
    const org = m.organization as LandingMembership['organization'] & {
      updated_at?: Date | string | null;
    };
    const orgLogin = org.login;
    const gitLogin = org.git_organization?.login ?? orgLogin;

    const status = (org.status ?? 'ACTIVE') as 'ACTIVE' | 'LOCKED' | 'UNPUBLISHED';
    const archived = org.is_archived === true;
    const isExample = (org as { is_example?: boolean }).is_example === true;
    const updatedAt =
      org.settings?.updated_at ?? (org as { updated_at?: Date | string | null }).updated_at;
    const createdAt = (org as { created_at?: Date | string | null }).created_at;
    const createdTs = createdAt ? new Date(createdAt as string | Date).getTime() || 0 : 0;
    const pinOrder = m.pin_order ?? null;

    return {
      landing: {
        id: `${org.id}:${m.role}`,
        classroomId: org.id,
        membershipRole: m.role,
        name: org.name ?? orgLogin,
        subtitle: '',
        slug: `@${gitLogin}/${orgLogin}`,
        githubOrg: gitLogin,
        provider: org.git_organization?.provider === 'GITLAB' ? 'GITLAB' : 'GITHUB',
        noGit: studentsWithoutGit(org),
        role: deriveRole(
          m.role,
          m.has_accepted_invite,
          org.git_organization?.provider === 'GITLAB'
        ),
        hue: hashHue(org.id),
        avatar:
          (org.git_organization as { avatar_url?: string | null } | undefined)?.avatar_url ?? null,
        updated: archived ? 'archived' : formatUpdated(updatedAt),
        archived,
        pin_order: pinOrder,
        status,
        is_archived: archived,
        is_example: isExample,
        updated_at: (updatedAt as string | Date | null) ?? new Date(0),
        organization: { id: org.id, login: orgLogin, name: org.name },
        hasAcceptedInvite: m.has_accepted_invite,
      } satisfies LandingClass,
      createdTs,
      pinOrder,
    };
  });

  // Sort: pin_order ASC NULLS LAST, then newest classroom first
  items.sort((a, b) => {
    const ap = a.pinOrder;
    const bp = b.pinOrder;
    if (ap != null && bp != null && ap !== bp) return ap - bp;
    if (ap != null && bp == null) return -1;
    if (ap == null && bp != null) return 1;
    return b.createdTs - a.createdTs;
  });
  return items.map(i => i.landing);
}

// ───────── component ─────────

/** Shown instead of the classrooms until the account has a Github or Gitlab account connected. */
const ConnectGithubPrompt = ({
  error,
  githubElsewhere,
  inviteClosed,
}: {
  error: string | null;
  /** The Github account is on another Classmoji account: the merge is offered. */
  githubElsewhere: boolean;
  inviteClosed: keyof typeof INVITE_CLOSED | null;
}) => {
  const [busy, setBusy] = useState(false);
  // Said below: the dead link has nothing more to do in the address bar.
  useEffect(() => {
    if (inviteClosed) window.history.replaceState(window.history.state, '', '/select-organization');
  }, [inviteClosed]);

  const connect = async () => {
    setBusy(true);
    await connectGithub('/select-organization');
  };

  return (
    <div className="min-h-[60vh] flex items-center justify-center">
      <div className="w-full max-w-sm flex flex-col items-center text-center">
        <h1 className="text-xl font-semibold text-ink-0 mb-2">You have no classes yet</h1>
        <p className="text-sm text-ink-2 mb-6">
          Joining a class? Open the invite link your instructor sent you, or ask them to add this
          email address.
        </p>
        {inviteClosed && (
          <InlineNotice tone="warning" className="w-full mb-4">
            {INVITE_CLOSED[inviteClosed]}
          </InlineNotice>
        )}
        {error && !githubElsewhere && (
          <InlineNotice tone="error" className="w-full mb-4">
            {error}
          </InlineNotice>
        )}
        <GithubAccountMerge
          from="picker"
          offer={githubElsewhere}
          className="w-full mb-4 text-left"
        />
        <p className="text-sm text-ink-3 mb-3">
          Teaching a class, or your class uses Github? Connect your account.
        </p>
        <Button onClick={connect} disabled={busy}>
          <img src={GitHubIcon} alt="" className="w-5 h-5" />
          {busy ? 'Redirecting to Github…' : 'Connect Github'}
        </Button>
        <a href="/settings/connections" className="mt-3 text-sm text-ink-2 hover:underline">
          Use Gitlab instead
        </a>
      </div>
    </div>
  );
};

const SelectOrganizationPage = (props: Route.ComponentProps) =>
  'needsGithub' in props.loaderData ? (
    <ConnectGithubPrompt
      error={props.loaderData.linkError ?? null}
      githubElsewhere={props.loaderData.githubElsewhere}
      inviteClosed={props.loaderData.inviteClosed}
    />
  ) : (
    <SelectOrganization loaderData={props.loaderData} />
  );

const SelectOrganization = ({
  loaderData,
}: {
  loaderData: Exclude<Route.ComponentProps['loaderData'], { needsGithub: true }>;
}) => {
  const {
    memberships,
    notifications,
    unreadCount,
    membershipRoles,
    surveyQuestions,
    inviteEmailMismatch,
    staffInvites,
    openInvite,
    inviteClosed,
    linkError,
    githubElsewhere,
    acceptUrls,
  } = loaderData;
  const { user } = useUser();
  const { classroom, setClassroom } = useStore();
  // Joining uses its own fetcher, not the global one: the global fetcher turns
  // every `{ error }` into a toast, and a failed join belongs above the cards.
  const joinFetcher = useFetcher<{
    success?: string;
    error?: string;
    oneStepLeft?: boolean;
    invitationUrl?: string | null;
  }>();
  const joinCalloutId = useRef<string | null>(null);
  const joinClassName = useRef('');
  const [joinFailure, setJoinFailure] = useState<{ title: string; message: string } | null>(null);
  const { show, close, visible } = useDisclosure();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const callout = useCallout();
  const [pendingMembership, setPendingMembership] = useState<LandingMembership | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  // The merge offer stays once shown: the effects below clear what brought it
  // (`?error=`), and it has its own answer to give when the merge is done.
  const wantsMerge = githubElsewhere || searchParams.has('merge');
  const [mergeShown, setMergeShown] = useState(wantsMerge);
  useEffect(() => {
    if (wantsMerge) setMergeShown(true);
  }, [wantsMerge]);

  useEffect(() => {
    setClassroom(null);
  }, [setClassroom]);

  // Settle the progress callout once the join comes back: success stays a
  // short toast, a failure moves into the banner above the cards.
  useEffect(() => {
    if (joinFetcher.state !== 'idle' || !joinFetcher.data) return;
    const id = joinCalloutId.current;
    if (!id) return;
    joinCalloutId.current = null;
    const { success, error, oneStepLeft, invitationUrl } = joinFetcher.data;
    if (error) {
      callout.dismiss(id);
      const name = joinClassName.current;
      setJoinFailure({
        title: oneStepLeft ? `One step is left to join ${name}` : `Could not join ${name}`,
        message: error,
      });
    } else if (invitationUrl) {
      // Accept on Github now, rather than in whichever inbox Github emailed.
      callout.update(id, { variant: 'progress', title: 'Opening your Github invitation...' });
      window.location.assign(invitationUrl);
    } else if (success) {
      callout.update(id, {
        variant: 'success',
        title: success,
        persistent: false,
        autoDismissMs: 2000,
      });
    } else {
      callout.dismiss(id);
    }
    // `callout` is stable per CalloutProvider; see the removed-toast effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joinFetcher.state, joinFetcher.data]);

  // Classroom delete confirmation. The danger-zone action REDIRECTS here on success
  // rather than returning data, because the shared global fetcher consumes and nulls
  // an action payload before the submitting route can read it. The outcome therefore
  // travels in the URL, and this is the only place it gets toasted.
  useEffect(() => {
    const removed = searchParams.get('removed');
    if (!removed) return;
    const cleanup = searchParams.get('cleanup');
    callout.show({
      variant: 'success',
      title: `Classroom ${removed} deleted.${cleanup ? ` ${cleanup}` : ''}`,
      autoDismissMs: 5000,
    });
    // Drop only our own params so a refresh cannot re-toast.
    const next = new URLSearchParams(searchParams);
    next.delete('removed');
    next.delete('cleanup');
    setSearchParams(next, { replace: true });
    // `callout` is stable per CalloutProvider (memoized handle), so it is not a dep.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, setSearchParams]);

  // Connecting a git account came back with an error (?error=…).
  useEffect(() => {
    if (!linkError) return;
    if (openInvite) setConnectError(linkError);
    // A Github account on another account gets the merge offer above the classes.
    else if (!githubElsewhere) {
      callout.show({ variant: 'error', title: linkError, autoDismissMs: 8000 });
    }
    const next = new URLSearchParams(searchParams);
    next.delete('error');
    next.delete('connect');
    setSearchParams(next, { replace: true });
    // `callout` is stable per CalloutProvider; see the removed-toast effect above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkError]);

  // Invite link for an address this account does not have (#343). Shown once,
  // then the param is dropped so a refresh does not repeat it.
  useEffect(() => {
    if (!inviteEmailMismatch) return;
    callout.show({
      variant: 'info',
      title: `This invitation was sent to ${inviteEmailMismatch}.`,
      message:
        'Your account uses a different email, so the classroom cannot be added yet. Change your email in settings to the invited address and it will be picked up.',
      persistent: true,
      action: { label: 'Change email', onClick: () => navigate('/settings/general') },
    });
    const next = new URLSearchParams(searchParams);
    next.delete('invite');
    setSearchParams(next, { replace: true });
    // `callout` is stable per CalloutProvider; see the removed-toast effect above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inviteEmailMismatch]);

  /** Close the staff invitation the address opened (its link stays good). */
  const leaveInvite = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('invite');
    setSearchParams(next, { replace: true });
    setConnectError(null);
  };
  // The link is a credential: once read, it leaves the address bar and this
  // entry of the history. The router still holds it, for the page's own loads.
  const location = useLocation();
  useEffect(() => {
    if (openInvite) window.history.replaceState(window.history.state, '', location.pathname);
  }, [openInvite, location]);
  useEffect(() => {
    if (!inviteClosed) return;
    // Used up by the accept just made here: its own answer says what happened.
    if (!joinFetcher.data) {
      callout.show({ variant: 'info', title: INVITE_CLOSED[inviteClosed], persistent: true });
    }
    leaveInvite();
    // Once per link; `callout` is stable (see the removed-toast effect above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inviteClosed]);

  const memberList = memberships as LandingMembership[];
  const classes = useMemo(
    () => [
      // Invitations first: they are waiting for this person.
      ...staffInvites.map(({ membership, token, invitedBy }): LandingClass => ({
        ...buildLandingClasses([membership])[0],
        id: membership.id,
        role: 'PENDING INVITE',
        staffInvite: {
          label: token
            ? `Invited as ${STAFF_ROLE_NOUN[membership.role as OpenStaffInvite['role']].replace(/^an? /, '')}`
            : 'Invitation expired',
          token,
          invitedBy,
        },
      })),
      ...buildLandingClasses(memberList),
    ],
    [memberList, staffInvites]
  );

  const providerOf = (organization: MembershipOrganization | null | undefined) =>
    organization?.git_organization?.provider === 'GITLAB' ? 'GITLAB' : 'GITHUB';
  // A class whose students need no git account asks none of someone who is
  // only a student there.
  const needsNoGit = (organization: MembershipOrganization | null | undefined) => {
    const mine = memberList.filter(m => m.organization?.id === organization?.id);
    return (
      studentsWithoutGit(organization) && mine.length > 0 && mine.every(m => m.role === 'STUDENT')
    );
  };
  // The username a class needs is the one on its own provider: a Github-only
  // account invited to a Gitlab class still has to connect Gitlab to join.
  const hasLoginFor = (organization: MembershipOrganization | null | undefined) =>
    needsNoGit(organization) || !!user?.logins?.[providerOf(organization)];

  const connectFor = async (
    provider: 'GITHUB' | 'GITLAB',
    gitlabHost: string | null | undefined,
    returnTo = '/select-organization'
  ) => {
    setConnecting(true);
    setConnectError(null);
    const error =
      provider === 'GITLAB'
        ? await connectGitlabAt(gitlabHost, returnTo)
        : await connectGithub(returnTo);
    if (error) {
      setConnectError(error);
      setConnecting(false);
      // Outside a dialog (the notice and Gitlab cards connect straight away).
      if (!visible && !openInvite)
        callout.show({ variant: 'error', title: error, autoDismissMs: 8000 });
    }
  };

  const connectForClass = (organization: MembershipOrganization | null | undefined) =>
    connectFor(
      providerOf(organization),
      (organization?.git_organization as { base_url?: string | null } | undefined)?.base_url
    );

  // Classes waiting on an account this person has not connected yet: one
  // notice says which, with the way to connect it.
  const waitingOn = memberList.filter(
    m => !m.has_accepted_invite && m.role !== 'OWNER' && !hasLoginFor(m.organization)
  );

  if (!user) return null;

  // One banner per provider still to connect, naming the classes it unlocks.
  const connectNotice =
    waitingOn.length > 0 ? (
      <div className="flex flex-col gap-2">
        {(['GITHUB', 'GITLAB'] as const).map(provider => {
          const classesHere = waitingOn.filter(m => providerOf(m.organization) === provider);
          if (classesHere.length === 0) return null;
          const platform = provider === 'GITLAB' ? 'Gitlab' : 'Github';
          const verb = provider === 'GITLAB' ? 'open' : 'join';
          const target =
            classesHere.length === 1
              ? classesHere[0].organization.name || classesHere[0].organization.login
              : `${classesHere.length} classes`;
          return (
            <div
              key={provider}
              className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-panel ring-1 ring-line px-4 py-2.5"
            >
              <span className="inline-flex text-ink-0">
                {provider === 'GITLAB' ? <GitlabLogo size={18} /> : <IconGithub size={18} />}
              </span>
              <div className="flex-1 min-w-[12rem]">
                <div className="text-sm font-medium text-ink-0">
                  Connect your {platform} account to {verb} {target}
                </div>
              </div>
              <Button
                className="btn-sm"
                disabled={connecting}
                onClick={() => void connectForClass(classesHere[0].organization)}
              >
                Connect {platform}
              </Button>
            </div>
          );
        })}
      </div>
    ) : null;

  // A failed join is often a long explanation with something to act on, so it
  // stays above the cards until dismissed instead of in a corner toast.
  const joinFailureBanner = joinFailure ? (
    <InlineNotice
      tone="error"
      role="alert"
      className="flex items-start gap-3"
      padding="0.75rem 1rem"
    >
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium text-red-800 dark:text-red-200">
          {joinFailure.title}
        </div>
        <div className="mt-0.5 text-sm text-red-700 dark:text-red-300">{joinFailure.message}</div>
      </div>
      <BannerDismissButton
        onClick={() => setJoinFailure(null)}
        className="text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-200"
      />
    </InlineNotice>
  ) : null;

  const allowance = 'activeClassAllowance' in loaderData ? loaderData.activeClassAllowance : null;
  const limitNotice =
    allowance && isOverActiveClassLimit(allowance) ? (
      <ActiveClassLimitNotice allowance={allowance} />
    ) : null;

  // Github invites already sent (by the loader) and still to accept: say so up
  // top, with the one action, so nobody has to guess the card is clickable.
  const toAccept = Array.from(
    new Map(
      memberList
        .filter(m => !m.has_accepted_invite && acceptUrls?.[m.organization.id])
        .map(m => [m.organization.id, m.organization] as const)
    ).values()
  );
  const acceptNotice =
    toAccept.length > 0 ? (
      <div className="flex flex-col gap-2">
        {toAccept.map(org => (
          <div
            key={org.id}
            className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-panel ring-1 ring-line px-4 py-2.5"
          >
            <span className="inline-flex text-ink-0">
              <IconGithub size={18} />
            </span>
            <div className="flex-1 min-w-[12rem] text-sm font-medium text-ink-0">
              Accept your Github invite to finish joining {org.name || org.login}
            </div>
            <a href={acceptUrls![org.id]} className="btn btn-primary btn-sm no-underline">
              Accept on Github
            </a>
          </div>
        ))}
      </div>
    ) : null;

  const notice =
    mergeShown || joinFailureBanner || acceptNotice || connectNotice || limitNotice ? (
      <div className="flex flex-col gap-2">
        {mergeShown && <GithubAccountMerge from="picker" offer={githubElsewhere} />}
        {joinFailureBanner}
        {acceptNotice}
        {limitNotice}
        {connectNotice}
      </div>
    ) : null;

  const join = (
    className: string,
    isGitLab: boolean,
    body: { classroom_id: string } | { staff_invite: string }
  ) => {
    setJoinFailure(null);
    joinClassName.current = className;
    joinCalloutId.current = callout.show({
      variant: 'progress',
      title: isGitLab ? 'Joining the class...' : 'Sending you Github invite...',
      persistent: true,
    });
    joinFetcher.submit(body, {
      method: 'post',
      encType: 'application/json',
      action: '/select-organization',
    });
  };

  const acceptInvite = (organization: MembershipOrganization | null) => {
    // A student who needs no git account may have no login.
    const noGit = needsNoGit(organization);
    if (!organization || (!user.login && !noGit)) return;
    // Like Gitlab, there is no Github invite to send then.
    join(organization.name || organization.login, noGit || providerOf(organization) === 'GITLAB', {
      classroom_id: organization.id,
    });
    close();
  };

  const onOpenClass = (c: LandingClass) => {
    if (c.staffInvite) {
      const { token, invitedBy } = c.staffInvite;
      if (token) navigate(staffInvitePath(token));
      else {
        callout.show({
          variant: 'info',
          title: `This invitation has expired. Ask ${invitedBy ?? 'the person who invited you'} for a new one.`,
        });
      }
      return;
    }
    // A Gitlab class waiting on Gitlab: connect, and the page lets them in on
    // the way back.
    if (c.needsConnect && c.provider === 'GITLAB') {
      const membership = memberList.find(
        m => m.organization.id === c.organization.id && !m.has_accepted_invite
      );
      void connectForClass(membership?.organization);
      return;
    }
    // Use the card's own role — looking up membership by org id is ambiguous
    // when a user has multiple memberships for the same classroom (e.g. OWNER
    // + STUDENT in a dev sandbox), and would always pick the first match.
    if (c.role === 'PENDING INVITE') {
      // The Github invite is already out (sent by the loader): the card goes
      // straight to Github to accept it, no dialog in between.
      if (c.acceptUrl) {
        window.location.assign(c.acceptUrl);
        return;
      }
      // The one the action takes: the highest role among the waiting ones.
      const membership = pickClassMembership(
        memberList.filter(m => m.organization.id === c.organization.id && !m.has_accepted_invite)
      );
      if (!membership) return;
      setPendingMembership(membership);
      setClassroom(membership.organization);
      show();
      return;
    }
    const suffix = c.role === 'STUDENT' ? '' : '/dashboard';
    navigate(`${roleSettings[c.role].path}/${c.organization.login}${suffix}`);
  };

  const modalClassroom = pendingMembership?.organization ?? classroom;
  const modalName = modalClassroom?.name || modalClassroom?.login;
  // Staff accepted already; only the git side is left.
  const finishing = !!pendingMembership && pendingMembership.role !== 'STUDENT';
  const modalNeedsConnect = !hasLoginFor(modalClassroom);
  const modalPlatform = providerOf(modalClassroom) === 'GITLAB' ? 'Gitlab' : 'Github';

  return (
    <>
      {/* Asked once per user. */}
      {surveyQuestions.length > 0 && !openInvite && <SurveyPrompt questions={surveyQuestions} />}

      {openInvite && joinFetcher.state === 'idle' && (
        <StaffInviteDialog
          invite={openInvite}
          email={user.email}
          error={connectError}
          connecting={connecting}
          onAccept={() =>
            join(openInvite.className, openInvite.provider === 'GITLAB', {
              staff_invite: openInvite.token,
            })
          }
          onConnect={() =>
            void connectFor(
              openInvite.provider,
              openInvite.gitlabHost,
              staffInvitePath(openInvite.token)
            )
          }
          onClose={leaveInvite}
        />
      )}

      <Modal
        open={visible}
        onOk={() => acceptInvite(modalClassroom)}
        onCancel={close}
        title={finishing ? `Finish joining ${modalName}` : `Join ${modalName}`}
        okText="Accept"
        width={425}
        footer={[
          <AntdButton key="cancel" onClick={close}>
            Cancel
          </AntdButton>,
          modalNeedsConnect ? (
            <AntdButton
              key="connect"
              type="primary"
              loading={connecting}
              onClick={() => connectForClass(modalClassroom)}
            >
              Connect {modalPlatform}
            </AntdButton>
          ) : (
            <AntdButton key="ok" type="primary" onClick={() => acceptInvite(modalClassroom)}>
              {finishing ? 'Finish joining' : 'Accept'}
            </AntdButton>
          ),
        ]}
      >
        <p>
          {finishing ? 'You are on the staff of' : 'You have been invited to join'}{' '}
          <span className="underline">{modalName}</span>.{' '}
          {needsNoGit(modalClassroom)
            ? 'Once you accept, you can open the class right away.'
            : modalNeedsConnect
              ? `This class runs on ${modalPlatform}. Connect your ${modalPlatform} account first, then come back here to ${finishing ? 'finish joining' : 'accept'}.`
              : modalPlatform === 'Gitlab'
                ? finishing
                  ? 'One step is left: adding you to the class group on Gitlab.'
                  : 'Once you accept, you will get your Gitlab repositories right away.'
                : finishing
                  ? 'One step is left: Github opens your invitation to join the organization.'
                  : 'Once you accept, Github opens your invitation to join the organization.'}
        </p>
        {connectError && (
          <InlineNotice tone="error" className="mt-3">
            {connectError}
          </InlineNotice>
        )}
      </Modal>

      <ClassroomsLandingScreen
        notice={notice}
        user={
          user
            ? {
                name: user.name ?? null,
                login: user.login ?? null,
                avatar_url: user.avatar_url ?? null,
              }
            : null
        }
        classes={classes
          .filter(c => !c.is_example)
          .map(c => {
            if (c.role !== 'PENDING INVITE' || c.staffInvite) return c;
            // The Github invite went out on its own (loader): one click to Github.
            const acceptUrl = acceptUrls?.[c.classroomId];
            if (acceptUrl) return { ...c, acceptUrl };
            // A student who needs no git account: never "No access yet".
            if (
              needsNoGit(memberList.find(m => m.organization.id === c.classroomId)?.organization) ||
              user.logins?.[c.provider]
            ) {
              return c;
            }
            // Gitlab has no invite to accept: connecting Gitlab is what lets
            // them in, so the card shows their real role, not "Pending invite".
            return c.provider === 'GITLAB'
              ? { ...c, role: deriveRole(c.membershipRole, true), needsConnect: true }
              : { ...c, needsConnect: true };
          })}
        onOpenClass={onOpenClass}
        notifications={notifications}
        unreadCount={unreadCount}
        membershipRoles={membershipRoles}
      />
    </>
  );
};

export const action = checkAuth(
  async ({ request, user }: { request: Request; user: { userId: string } }) => {
    const { classroom_id, staff_invite } = (await request.json()) as {
      classroom_id?: unknown;
      staff_invite?: unknown;
    };

    if (typeof staff_invite === 'string') {
      // Nobody takes a staff role in someone else's name.
      const accepted = sessionImpersonator(user)
        ? { ok: false as const, message: 'You are viewing as someone else, so you cannot accept.' }
        : await acceptStaffInvite(user.userId, staff_invite);
      return accepted.ok
        ? {
            success: accepted.message,
            invitationUrl: accepted.invitationUrl ?? null,
            action: ActionTypes.SEND_INVITATION,
          }
        : {
            error: accepted.message,
            oneStepLeft: 'accepted' in accepted && !!accepted.accepted,
            action: ActionTypes.SEND_INVITATION,
          };
    }

    if (typeof classroom_id !== 'string' || !classroom_id) {
      return { error: 'Classroom not found' };
    }

    // The row being accepted: a pending one first, the highest role among them,
    // so the Github team matches the invite (a person can hold several rows).

    const rows = await getPrisma().classroomMembership.findMany({
      where: { classroom_id, user_id: user.userId },
      include: { classroom: { include: { git_organization: true } } },
    });
    const pending = rows.filter(r => !r.has_accepted_invite);
    const membership = pickClassMembership(pending.length ? pending : rows);

    if (!membership) {
      return { error: 'Classroom not found' };
    }

    // A student of a class whose students need no git account: Accept is how
    // a pending membership (a roster invite) becomes one, so it is the
    // person's own act. Only their own pending student row, and only in a
    // class that takes members, as the invite link.
    if (membership.role === 'STUDENT' && studentsWithoutGit(membership.classroom)) {
      const impersonatedBy = sessionImpersonator(user);
      const { classroom } = membership;
      // A member refused: one ACCESS_DENIED row, as every web refusal.
      const refused = {
        userId: user.userId,
        classroom,
        role: membership.role,
        impersonatedBy: impersonatedBy ?? null,
      };
      if (impersonatedBy) {
        await recordRefusal(request, refused, {
          tool: 'web:select-organization.accept',
          reason: 'impersonating',
        });
        return {
          error: 'Only the person invited can accept this class. Stop viewing as them first.',
          action: ActionTypes.SEND_INVITATION,
        };
      }
      if (classroom.status !== 'ACTIVE' || classroom.is_archived) {
        // An archived class is read-only, as a locked one is: the closest reason.
        await recordRefusal(request, refused, {
          tool: 'web:select-organization.accept',
          reason: classroom.status === 'UNPUBLISHED' ? 'classroom_unpublished' : 'classroom_locked',
        });
        return {
          error: 'This class is not active. Ask your instructor.',
          action: ActionTypes.SEND_INVITATION,
        };
      }
      const pending = await getPrisma().classroomMembership.findMany({
        where: {
          classroom_id,
          user_id: user.userId,
          role: 'STUDENT',
          has_accepted_invite: false,
        },
        select: { id: true, role: true },
      });
      let joined = false;
      for (const row of pending) {
        const result = await joinGitOrganization({
          userId: user.userId,
          membership: row,
          classroom,
          tool: 'select-organization',
        });
        if (!result.ok) return { error: result.message, action: ActionTypes.SEND_INVITATION };
        if (result.outcome === 'joined') joined = true;
      }
      return {
        success: joined ? "You're in." : "You're already in this class.",
        invitationUrl: null,
        action: ActionTypes.SEND_INVITATION,
      };
    }

    const result = await joinGitOrganization({
      userId: user.userId,
      membership,
      classroom: membership.classroom,
      tool: 'select-organization',
      // `user` is the session checkAuth read (getAuthSession).
      impersonatedBy: sessionImpersonator(user),
    });
    if (!result.ok) {
      return {
        error: result.message,
        oneStepLeft: membership.role !== 'STUDENT',
        action: ActionTypes.SEND_INVITATION,
      };
    }
    return {
      success: result.message,
      invitationUrl: result.invitationUrl ?? null,
      action: ActionTypes.SEND_INVITATION,
    };
  }
);

export default SelectOrganizationPage;

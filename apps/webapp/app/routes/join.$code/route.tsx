import { data, Form, redirect, useNavigation } from 'react-router';
import { useState } from 'react';

import { ClassmojiService } from '@classmoji/services';
import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import { gitUsername, studentsWithoutGit } from '@classmoji/utils';
import { Button, IconGithub } from '@classmoji/ui-components';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import InlineNotice from '~/components/ui/feedback/InlineNotice';
import { connectGithub, connectGitlabAt } from '~/utils/connectGitAccount';
import { joinGitOrganization } from '~/utils/joinGitOrganization.server';
import { allowJoinLinkAttempt } from '~/utils/joinLinkRate.server';
import { accountSession } from '~/utils/confinedSession.server';
import type { Route } from './+types/route';

/**
 * The shareable class invite link (`/join/<code>`), the Github Classroom way of
 * filling a roster. Open to anyone: signed out, it shows the class and a sign
 * in button that comes back here; signed in, one click joins as a STUDENT and,
 * on Github, goes straight to Github's page to accept the org invitation.
 *
 * The page is public, but it shows only the class name and its platform, and
 * only for a link that is on. Every refusal reads the same, so a code says
 * nothing about a classroom it does not let you into. The root loader sends a
 * signed-in account with no verified email through registration first, with
 * `next` pointing back here.
 */

const NO_STORE = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } as const;

export const headers = () => NO_STORE;

/**
 * The sign-in page, coming back to this link. A class whose students need no
 * git account asks it to offer email first (`email_first`, a layout hint only).
 */
const signInUrlFor = (code: string, noGit: boolean) =>
  `/?redirect=${encodeURIComponent(`/join/${code}`)}${noGit ? '&email_first=1' : ''}`;

const isImpersonating = (authData: Awaited<ReturnType<typeof accountSession>>) =>
  !!(authData?.session as { session?: { impersonatedBy?: string | null } } | undefined)?.session
    ?.impersonatedBy;

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const code = params.code ?? '';
  const lookup = await ClassmojiService.joinLink.findJoinableClassroom(code);
  if (!lookup.ok) return data({ state: 'inactive' as const }, { status: 404, headers: NO_STORE });

  const { classroom } = lookup;
  const provider: 'GITHUB' | 'GITLAB' =
    classroom.git_organization.provider === 'GITLAB' ? 'GITLAB' : 'GITHUB';
  const shown = {
    name: classroom.name,
    organization: classroom.git_organization.login,
    provider,
    gitlabHost: provider === 'GITLAB' ? (classroom.git_organization.base_url ?? null) : null,
    // Students of this class join with their Classmoji account alone.
    noGit: studentsWithoutGit(classroom),
  };

  const authData = await accountSession(request);
  if (!authData?.userId) {
    return data(
      {
        state: 'signed_out' as const,
        classroom: shown,
        signInUrl: signInUrlFor(code, shown.noGit),
      },
      { headers: NO_STORE }
    );
  }

  const [memberships, identity] = await Promise.all([
    getPrisma().classroomMembership.findMany({
      where: { classroom_id: classroom.id, user_id: authData.userId },
      select: { role: true, has_accepted_invite: true },
    }),
    getPrisma().user.findUnique({ where: { id: authData.userId }, select: GIT_IDENTITY }),
  ]);
  // A pending student (org invite not accepted yet) may join again: that is
  // how they get back to the Github invitation.
  const settled = memberships.some(m => m.role !== 'STUDENT' || m.has_accepted_invite);
  if (settled) return redirect('/select-organization', { headers: NO_STORE });

  return data(
    {
      state: 'ready' as const,
      classroom: shown,
      pending: memberships.length > 0,
      needsConnect: !shown.noGit && !gitUsername(identity, provider),
      impersonating: isImpersonating(authData),
    },
    { headers: NO_STORE }
  );
};

export const action = async ({ params, request }: Route.ActionArgs) => {
  const code = params.code ?? '';
  const authData = await accountSession(request);
  if (!authData?.userId) {
    const lookup = await ClassmojiService.joinLink.findJoinableClassroom(code);
    return redirect(signInUrlFor(code, lookup.ok && studentsWithoutGit(lookup.classroom)));
  }
  const userId = authData.userId;
  // Staff viewing as someone are looking, not joining.
  if (isImpersonating(authData)) {
    return data({ error: 'You cannot join a class while viewing as someone else.' }, 403);
  }
  if (!allowJoinLinkAttempt(userId)) {
    return data({ error: 'Too many attempts. Wait a few minutes and try again.' }, 429);
  }

  const result = await ClassmojiService.joinLink.joinByCode({
    userId,
    code,
    // A roster invite for another class matched on the way is recorded as
    // their claim; this class's membership is the join row below.
    inviteClaim: { tool: 'web:roster.invite_email' },
  });
  if (result.status === 'inactive') {
    return data({ error: 'This invite link is no longer active. Ask your instructor.' }, 404);
  }
  if (result.status === 'needs_email') {
    return redirect(`/registration?next=${encodeURIComponent(`/join/${code}`)}`);
  }

  const classroom = await ClassmojiService.classroom.findById(result.classroom.id);
  if (!classroom?.git_organization) {
    return data({ error: 'This class is not set up yet. Ask your instructor.' }, 409);
  }

  let membershipId: string;
  if (result.status === 'joined') {
    membershipId = result.membershipId;
    // The join is saved: a failed write is reported (`audit_miss`), and the
    // student goes on to the git step as they would have.
    await ClassmojiService.audit.record({
      user_id: userId,
      classroom_id: classroom.id,
      role: 'STUDENT',
      action: 'CREATE',
      resource_type: 'CLASSROOM_MEMBERSHIP',
      // The person, by user id; their new membership beside it.
      resource_id: userId,
      data: {
        tool: 'web:roster.join_link',
        membership_id: membershipId,
        matched_roster_invite: result.matchedRosterInvite,
      },
    });
  } else {
    // Already here. Only a pending student goes on to the git step again.
    const pending = await getPrisma().classroomMembership.findFirst({
      where: {
        classroom_id: classroom.id,
        user_id: userId,
        role: 'STUDENT',
        has_accepted_invite: false,
      },
      select: { id: true },
    });
    if (!pending || result.roles.some(role => role !== 'STUDENT')) {
      return redirect('/select-organization');
    }
    membershipId = pending.id;
  }

  const git = await joinGitOrganization({
    userId,
    membership: { id: membershipId, role: 'STUDENT' },
    classroom: { ...classroom, git_organization: classroom.git_organization },
    tool: 'web:roster.join_link',
  });
  if (!git.ok) {
    // The membership stays; the picker shows the class as waiting, and
    // opening this link again retries.
    return data({ error: git.message, needsConnect: git.reason === 'needs_connect' }, 200);
  }
  // Github: accept the org invitation now, on Github, rather than in
  // whichever inbox Github emailed it to.
  if (git.invitationUrl) return redirect(git.invitationUrl);
  return redirect('/select-organization');
};

const JoinPage = ({ loaderData, actionData }: Route.ComponentProps) => {
  const navigation = useNavigation();
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);

  if (loaderData.state === 'inactive') {
    return (
      <Shell>
        <h1 className="text-base font-semibold text-ink-1">This invite link is not active</h1>
        <p className="mt-2 text-sm text-ink-3">
          It may have been turned off or replaced. Ask your instructor for the current link.
        </p>
      </Shell>
    );
  }

  const { classroom } = loaderData;
  const platform = classroom.provider === 'GITLAB' ? 'Gitlab' : 'Github';
  const PlatformIcon = () =>
    classroom.provider === 'GITLAB' ? <GitlabLogo size={18} /> : <IconGithub size={18} />;
  const error = connectError ?? actionData?.error ?? null;
  const submitting = navigation.state !== 'idle';

  const connect = async () => {
    setConnecting(true);
    setConnectError(null);
    const callbackURL = window.location.pathname;
    const failure =
      classroom.provider === 'GITLAB'
        ? await connectGitlabAt(classroom.gitlabHost, callbackURL)
        : await connectGithub(callbackURL);
    if (failure) {
      setConnectError(failure);
      setConnecting(false);
    }
  };

  return (
    <Shell>
      <p className="text-sm text-ink-3">You are invited to join</p>
      <h1 className="mt-1 text-lg font-semibold text-ink-0">{classroom.name}</h1>
      <p className="mt-1 flex items-center justify-center gap-1.5 text-sm text-ink-3">
        <PlatformIcon />
        {classroom.organization}
      </p>

      <div className="mt-6">
        {loaderData.state === 'signed_out' ? (
          <a href={loaderData.signInUrl} className="btn btn-primary w-full justify-center">
            Sign in to join
          </a>
        ) : loaderData.impersonating ? (
          <p className="text-sm text-ink-3">
            You are viewing as someone else, so you cannot join from here.
          </p>
        ) : loaderData.needsConnect ||
          (actionData && 'needsConnect' in actionData && actionData.needsConnect) ? (
          <Button
            variant="primary"
            className="w-full justify-center"
            disabled={connecting}
            onClick={connect}
          >
            <PlatformIcon />
            Connect {platform} to join
          </Button>
        ) : (
          <Form method="post">
            <Button
              type="submit"
              variant="primary"
              className="w-full justify-center"
              disabled={submitting}
            >
              {submitting
                ? 'Joining...'
                : loaderData.pending && !classroom.noGit
                  ? `Continue to ${platform}`
                  : 'Join class'}
            </Button>
          </Form>
        )}
      </div>

      {error && (
        <InlineNotice tone="error" role="alert" className="mt-4">
          {error}
        </InlineNotice>
      )}

      <p className="mt-6 text-xs text-ink-3">
        {classroom.noGit
          ? `You don't need a ${platform} account for this class. You can open it as soon as you join.`
          : classroom.provider === 'GITLAB'
            ? 'Your Gitlab repositories are created as soon as you join.'
            : 'After joining, Github asks you to accept the class organization. Accept it there and come back.'}
      </p>
    </Shell>
  );
};

const Shell = ({ children }: { children: React.ReactNode }) => (
  <div className="flex min-h-screen items-center justify-center bg-[var(--bg-page)] p-4">
    <div className="w-full max-w-sm rounded-2xl bg-panel p-8 text-center ring-1 ring-line">
      {children}
    </div>
  </div>
);

export default JoinPage;

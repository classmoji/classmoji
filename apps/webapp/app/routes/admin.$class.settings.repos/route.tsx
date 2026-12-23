import { redirectWithoutRepos } from '~/utils/noRepos.server';
import { Select, Switch, Alert, Button } from 'antd';
import { useParams } from 'react-router';
import { useNotifiedFetcher } from '~/hooks';

import {
  addClassroomAuditLog,
  assertClassroomAccess,
  assertClassroomMutationAllowed,
} from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import { clearRevokedToken, getAuthSession } from '@classmoji/auth/server';
import { ClassmojiService, getGitProvider, OrgRepoSettingsError } from '@classmoji/services';
import {
  isImpersonatingSession,
  ORG_SETTINGS_IMPERSONATION_MESSAGE,
} from '~/utils/impersonationSession';
import Tasks from '@classmoji/tasks';
import InstallAppBanner from '~/components/features/InstallAppBanner';
import { useGitWeb } from '~/hooks/useGitWeb';
import { GITLAB_UNSUPPORTED, isGitLabClassroom } from '~/utils/gitlabGuard.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

/** Why the controls are off when the settings themselves loaded fine. */
type EditBlockedReason = 'impersonating' | 'not_owner' | null;

export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  // Get classroom with git_organization to find the GitHub org login
  const { classroom } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER'],
    resourceType: 'REPO_SETTINGS',
    attemptedAction: 'view',
  });
  redirectWithoutRepos(classroom, url, 'settings/general');

  const gitOrgLogin = classroom.git_organization?.login ?? null;

  // Everything the install banner needs, on EVERY branch below. The page's
  // "the App isn't installed" message was already correct and already dead:
  // it named the fix and offered no way to run it. Same fields, same condition
  // as the dashboard, so an owner meets one repair path rather than two.
  const install = {
    appInstalled: Boolean(classroom.git_organization?.github_installation_id),
    isExample: classroom.is_example,
    gitProvider: classroom.git_organization?.provider ?? null,
    githubAppName: process.env.GITHUB_APP_NAME,
  };

  const isGitLab = isGitLabClassroom(classroom);

  if (!gitOrgLogin) {
    return {
      githubOrganization: null,
      gitOrgLogin: null,
      ...install,
      isGitLab,
      canEdit: false,
      editBlockedReason: null,
      error: isGitLab
        ? 'This classroom is not connected to a Gitlab group.'
        : 'This classroom is not connected to a Github organization.',
    };
  }

  // Gitlab: no org-level permission settings, only webhook upkeep.
  if (isGitLab) {
    return {
      githubOrganization: null,
      gitOrgLogin,
      ...install,
      isGitLab,
      canEdit: false,
      editBlockedReason: null,
      error: null,
    };
  }

  if (!classroom.git_organization?.github_installation_id) {
    return {
      githubOrganization: null,
      gitOrgLogin,
      ...install,
      isGitLab,
      canEdit: false,
      editBlockedReason: null,
      error: `The Classmoji Github App isn't installed on "${gitOrgLogin}". Install it to manage repository settings.`,
    };
  }

  // Changes run with the viewer's own GitHub account. While viewing as another
  // user that account is theirs, so changes are off and GitHub is not asked.
  const authData = await getAuthSession(request);
  const impersonating = isImpersonatingSession(authData);

  // In parallel: the current values (display only, read with the App
  // installation) and the viewer's own membership role in the organization.
  // The membership check never throws; when it cannot answer (no token, GitHub
  // error or timeout) the controls stay on and GitHub decides on submit.
  const [organizationResult, ownerStatus] = await Promise.all([
    Promise.resolve()
      .then(() => getGitProvider(classroom.git_organization).getOrganization(gitOrgLogin))
      .then(
        data => ({ ok: true as const, data }),
        (err: unknown) => ({ ok: false as const, err })
      ),
    impersonating
      ? Promise.resolve('unknown' as const)
      : ClassmojiService.orgRepoSettings.getOrgOwnerStatus(gitOrgLogin, authData?.token ?? null),
  ]);

  if (!organizationResult.ok) {
    const err = organizationResult.err;
    const status =
      err && typeof err === 'object' && 'status' in err
        ? Number((err as { status: unknown }).status)
        : null;
    const msg = err instanceof Error ? err.message : 'Unknown error';
    console.error('Failed to load GitHub org for repo settings:', msg);
    return {
      githubOrganization: null,
      gitOrgLogin,
      ...install,
      isGitLab,
      canEdit: false,
      editBlockedReason: null,
      error:
        status === 404
          ? `GitHub couldn't find the "${gitOrgLogin}" organization or the Classmoji App installation. The App may have been uninstalled or the org renamed.`
          : `Couldn't reach GitHub to load repository settings (${msg}).`,
    };
  }

  const editBlockedReason: EditBlockedReason = impersonating
    ? 'impersonating'
    : ownerStatus === 'not_owner'
      ? 'not_owner'
      : null;

  return {
    githubOrganization: organizationResult.data,
    gitOrgLogin,
    ...install,
    isGitLab,
    canEdit: editBlockedReason === null,
    editBlockedReason,
    error: null,
  };
};

const Section = ({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children: React.ReactNode;
}) => (
  <div className="flex items-start gap-4">
    <div className="">
      <h1 className="font-bold mb-1">{title}</h1>
      <p className="text-ink-2 text-sm w-[400px]">{subtitle}</p>
    </div>
    {children}
  </div>
);

const SettingsRepos = ({ loaderData }: Route.ComponentProps) => {
  const {
    githubOrganization,
    error,
    gitOrgLogin,
    appInstalled,
    isExample,
    gitProvider,
    githubAppName,
    isGitLab,
    canEdit,
    editBlockedReason,
  } = loaderData;
  const { class: classSlug } = useParams();
  const { fetcher } = useNotifiedFetcher();
  const { terms } = useGitWeb();

  if (isGitLab && !error) {
    return (
      <div className="flex flex-col gap-14 pt-4">
        <Section
          title="Webhooks"
          subtitle="Gitlab tells Classmoji about pushes and closed issues through a webhook on each repository. If submissions stop showing up, repair them: every student and content repository gets one working Classmoji webhook again. This also runs every night."
        >
          <Button
            loading={fetcher.state !== 'idle'}
            onClick={() =>
              fetcher.submit(
                { intent: 'repairWebhooks' },
                { method: 'post', encType: 'application/json' }
              )
            }
          >
            Repair webhooks
          </Button>
        </Section>
      </div>
    );
  }

  const showInstallBanner =
    !appInstalled && !isExample && Boolean(gitOrgLogin) && gitProvider === 'GITHUB';

  if (error || !githubOrganization) {
    return (
      <div className="flex flex-col gap-4 pt-4">
        {showInstallBanner && (
          <InstallAppBanner
            orgLogin={gitOrgLogin!}
            githubAppName={githubAppName}
            classSlug={classSlug!}
          />
        )}
        {/* Suppressed behind the banner: the banner says the same thing and
            offers the fix, so showing both repeats the diagnosis in vaguer
            words underneath the cure. */}
        {!showInstallBanner && (
          <Alert title={error ?? `${terms.Repo} settings unavailable.`} type="warning" showIcon />
        )}
      </div>
    );
  }

  const updateOrganization = async (updates: Record<string, unknown>) => {
    fetcher.submit(updates as Record<string, string>, {
      method: 'post',
      encType: 'application/json',
    });
  };

  const permissionExplanations: Record<string, string> = {
    none: `Students are only able to view their personal or team ${terms.repos}.`,
    read: `Students are able to read other students ${terms.repos}.`,
    write: `Students are able to read and write to other students ${terms.repos}.`,
  };
  return (
    <div className="flex flex-col gap-14 pt-4">
      {editBlockedReason === 'impersonating' && (
        <p className="text-sm text-ink-2 max-w-[640px]" data-testid="org-settings-edit-notice">
          {ORG_SETTINGS_IMPERSONATION_MESSAGE}
        </p>
      )}
      {editBlockedReason === 'not_owner' && (
        <p className="text-sm text-ink-2 max-w-[640px]" data-testid="org-settings-edit-notice">
          Only GitHub organization owners can change these settings. Changes here run with your own
          GitHub account, which is not an owner of <span className="font-mono">{gitOrgLogin}</span>.
        </p>
      )}
      <Section
        title="Base permissions"
        subtitle={`Default permissions for when student ${terms.repos} are created.`}
      >
        <div>
          <Select
            className="w-[200px]"
            disabled={!canEdit}
            value={githubOrganization.default_repository_permission}
            onChange={value =>
              updateOrganization({
                default_repository_permission: value,
              })
            }
            options={[
              { value: 'none', label: 'No permission' },
              { value: 'read', label: 'Read' },
              { value: 'write', label: 'Write' },
            ]}
          />
          {githubOrganization.default_repository_permission && (
            <Alert
              title={permissionExplanations[githubOrganization.default_repository_permission]}
              type="warning"
              showIcon={true}
              style={{ marginTop: '10px' }}
            />
          )}
        </div>
      </Section>
      <Section
        title={`${terms.Repo} creation`}
        subtitle={`Allow students to create ${terms.repos}.`}
      >
        <Switch
          disabled={!canEdit}
          checked={githubOrganization.members_can_create_repositories}
          onChange={value =>
            updateOrganization({
              members_can_create_repositories: value,
            })
          }
        />
      </Section>
    </div>
  );
};

const UPDATE_ACTION = 'UPDATE_MEMBER_PERMISSIONS';

export const action = async ({ params, request }: Route.ActionArgs) => {
  const classSlug = params.class!;

  // Get classroom with git_organization to find the GitHub org login
  const gate = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER'],
    resourceType: 'REPO_SETTINGS',
    attemptedAction: 'modify',
  });
  const { userId, classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.settings.repos'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return { error: 'Expected the settings to change as JSON.', action: UPDATE_ACTION };
  }

  // Gitlab: no organization permission settings, only webhook upkeep.
  if (isGitLabClassroom(classroom)) {
    if ((input as { intent?: unknown } | null)?.intent === 'repairWebhooks') {
      await Tasks.repairGitlabWebhooksTask.trigger({ classroomId: classroom.id });
      // One row per repair, once its run is queued: how many projects it
      // checks (the student and team projects, and the content project).
      const projects = await ClassmojiService.gitRepo
        .countInClassroom(classroom.id, 'GITLAB')
        .then(count => count + (classroom.content_repo ? 1 : 0))
        .catch((error: unknown) => {
          console.error('[repairWebhooks] Could not count the projects for the audit row:', error);
          return null;
        });
      await addClassroomAuditLog({
        request,
        classroomId: classroom.id,
        userId,
        role: membership!.role,
        action: 'UPDATE',
        resourceType: 'REPO_SETTINGS',
        resourceId: classroom.id,
        metadata: { tool: 'web:settings.repos.repair_webhooks', projects },
      });
      return {
        success: 'Repairing webhooks. Every repository will be fixed within a few minutes.',
        action: 'REPAIR_GITLAB_WEBHOOKS',
      };
    }
    throw new Response(GITLAB_UNSUPPORTED, { status: 400 });
  }

  // The requesting owner's own GitHub token, the same way the classroom delete
  // cleanup gets it: GitHub applies this person's organization role to the
  // change, so only an organization owner can make it.
  const authData = await getAuthSession(request);

  // While viewing as another user, that token is theirs: refuse.
  if (isImpersonatingSession(authData)) {
    return { error: ORG_SETTINGS_IMPERSONATION_MESSAGE, action: UPDATE_ACTION };
  }

  const actor = await auditActor(request, gate, 'web:settings.repos');
  try {
    // Applies only the settings this page edits, to the classroom's own
    // organization (never one named in the request), and records the change.
    await ClassmojiService.orgRepoSettings.updateOrgRepoSettings({
      gitOrganization: classroom.git_organization,
      userToken: authData?.token ?? null,
      input,
      classroomId: classroom.id,
      actor,
    });
  } catch (error: unknown) {
    // Every refusal of the input and every failure of the GitHub read or
    // update arrives as an OrgRepoSettingsError, with the message to show.
    // Anything else (the audit row's own check of its input, outside
    // production) is not a failed GitHub update and is not reported as one.
    if (!(error instanceof OrgRepoSettingsError)) throw error;
    // GitHub no longer accepts the token: drop the cached copy (memory, and
    // the database if it still holds that same token) so the next request
    // refreshes or asks for a new sign-in, as the classroom creation and
    // organization pages do. A failure here is logged; the sign-in message
    // still goes back.
    const refusedToken = authData?.token;
    if (error.code === 'NO_GITHUB_TOKEN' && error.status === 401 && refusedToken) {
      try {
        await clearRevokedToken(userId, refusedToken);
      } catch (clearError: unknown) {
        console.error('Failed to clear a GitHub token GitHub no longer accepts:', clearError);
      }
    }
    return { error: error.message, action: UPDATE_ACTION };
  }

  return {
    success: 'Permissions updated',
    action: UPDATE_ACTION,
  };
};

export default SettingsRepos;

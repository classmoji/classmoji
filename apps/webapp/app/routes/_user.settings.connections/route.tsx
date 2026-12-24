import { useState } from 'react';
import { GITLAB_ANTD_BUTTON } from '~/components/ui/gitlabButton';
import { data, useFetcher, useSearchParams } from 'react-router';
import { Alert, App, Button, Input } from 'antd';
import { Button as AppButton } from '@classmoji/ui-components';
import TextLink from '~/components/ui/links/TextLink';
import { GithubOutlined } from '@ant-design/icons';
import { IconSchool } from '@tabler/icons-react';

import { requireAccountSession } from '~/utils/confinedSession.server';
import { isViewingAsAnotherUser } from '@classmoji/auth/server';
import getPrisma from '@classmoji/database';
import { ClassmojiService } from '@classmoji/services';
import { parseGitlabId } from '@classmoji/utils';
import {
  GITHUB_ON_ANOTHER_ACCOUNT,
  GithubAccountMerge,
} from '~/components/features/account/GithubAccountMerge';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import {
  connectDefaultGitlab,
  connectGithub as startGithubConnect,
  connectGitlabInstance,
  isGithubConnectError,
} from '~/utils/connectGitAccount';
import type { Route } from './+types/route';

const CALLBACK_URL = '/settings/connections';

/** The signed-in user's git accounts, and whether Gitlab can be connected here. */
export const loader = async ({ request }: Route.LoaderArgs) => {
  const { userId } = await requireAccountSession(request);
  const accounts = await getPrisma().account.findMany({
    where: { user_id: userId, provider_id: { in: ['github', 'gitlab'] } },
    select: { provider_id: true, username: true, account_id: true },
  });
  const instances = ClassmojiService.gitlabInstance;
  const gitlabAccount = accounts.find(a => a.provider_id === 'gitlab');
  // A self-managed Gitlab account names its server; gitlab.com's doesn't.
  const instanceId = gitlabAccount ? parseGitlabId(gitlabAccount.account_id).instanceId : null;
  const instanceHost = instanceId ? await instances.hostFor(instanceId).catch(() => null) : null;

  // Gitlab can be connected through gitlab.com (when configured) or any
  // self-managed instance set up at /gitlab/setup and approved.
  const gitlabDefaultHost = instances.defaultConfigured() ? instances.defaultHost() : null;
  const hasInstances =
    (await getPrisma().gitLabInstance.count({
      where: { disabled_at: null, approved_at: { not: null } },
    })) > 0;

  return {
    github: accounts.find(a => a.provider_id === 'github')?.username ?? null,
    gitlab: gitlabAccount
      ? {
          username: gitlabAccount.username,
          host: instanceHost ? new URL(instanceHost).host : null,
        }
      : null,
    gitlabAvailable: Boolean(gitlabDefaultHost) || hasInstances,
    gitlabDefaultHost,
    // The LMS accounts linked to this account (a Classmoji-accounts class's
    // link screen): platform and classrooms only, never the LMS user key.
    lmsIdentities: await ClassmojiService.ltiPairing.linkedIdentitiesForUser(userId),
    viewingAs: await isViewingAsAnotherUser(request.headers),
  };
};

const VIEW_AS_MESSAGE = "Unlinking an LMS account isn't available while viewing as another user.";

/**
 * "This isn't me" on one of the user's own linked LMS accounts: the
 * account's row id is looked up among the user's own (never taken as a key),
 * then `reportEverywhere` unlinks it in every class it opens, tells those
 * classes' owners and records each. Refused while viewing as someone.
 */
export const action = async ({ request }: Route.ActionArgs) => {
  const { userId } = await requireAccountSession(request);
  if (await isViewingAsAnotherUser(request.headers)) {
    return data({ error: VIEW_AS_MESSAGE }, { status: 403 });
  }
  const form = await request.formData();
  const intent = form.get('intent');
  if (intent === 'report-lti-identity') {
    const accountId = form.get('account_id');
    const userKey =
      typeof accountId === 'string' && accountId
        ? await ClassmojiService.ltiPairing.linkedKeyOf(userId, accountId)
        : null;
    if (!userKey) return data({ error: 'That LMS account is not linked to you.' }, { status: 404 });
    try {
      await ClassmojiService.ltiPairing.reportEverywhere({
        userId,
        userKey,
        tool: 'web:settings.lti_report',
      });
    } catch (error) {
      if (error instanceof ClassmojiService.ltiPairing.LtiPairingRefusal) {
        return data({ error: error.message }, { status: 409 });
      }
      throw error;
    }
    return { reported: true };
  }
  return data({ error: 'Unknown action.' }, { status: 400 });
};

/**
 * better-auth's link errors (its callback appends `?error=`), in plain words.
 * A Github account that is on another Classmoji account gets the merge offer
 * instead (GithubAccountMerge); a Gitlab one this line.
 */
const LINK_ERRORS: Record<string, string> = {
  account_already_linked_to_different_user:
    'That account already belongs to another Classmoji account.',
  gitlab_already_connected: 'This account already has a Gitlab account connected.',
  gitlab_instance_unavailable: 'That Gitlab is no longer available.',
  unable_to_link_account: 'We could not connect that account. Please try again.',
  access_denied: 'Connection cancelled.',
};

/** One connected provider: icon, name and status on the left, its action on the right. */
const ConnectionRow = ({
  icon,
  name,
  status,
  children,
}: {
  icon: React.ReactNode;
  name: string;
  status: string;
  children?: React.ReactNode;
}) => (
  <div className="flex items-center justify-between gap-4 py-5">
    <div className="flex items-center gap-3">
      <span className="text-lg text-ink-3">{icon}</span>
      <div>
        <p className="text-sm font-medium text-ink-1">{name}</p>
        <p className="text-sm text-ink-3">{status}</p>
      </div>
    </div>
    {children}
  </div>
);

/**
 * Which Gitlab to connect: gitlab.com, or a school's own address (the same
 * choice as the sign-in page). A self-managed one links through the
 * gitlab-instance plugin; gitlab.com through better-auth's own provider.
 */
const GitLabConnectChooser = ({
  defaultHost,
  onCancel,
}: {
  defaultHost: string | null;
  onCancel: () => void;
}) => {
  const [host, setHost] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // A Gitlab Classmoji doesn't know yet: offer to set it up.
  const [unknownHost, setUnknownHost] = useState<string | null>(null);

  const linkInstance = async (instanceId: string) => {
    const error = await connectGitlabInstance(instanceId, CALLBACK_URL);
    if (error) {
      setMessage(error);
      setBusy(false);
    }
  };

  const connectDefault = async () => {
    setBusy(true);
    await connectDefaultGitlab(CALLBACK_URL);
  };

  const connectHost = async () => {
    if (!host.trim()) return;
    setBusy(true);
    setMessage(null);
    setUnknownHost(null);
    const response = await fetch(
      `/api/gitlab-instances/lookup?host=${encodeURIComponent(host.trim())}`
    );
    const body = (await response.json().catch(() => null)) as
      | { status: 'ok'; instance: { id: string | null; host: string } }
      | { status: 'unknown' | 'disabled' | 'pending'; host: string }
      | { status: 'invalid' }
      | null;
    if (body?.status === 'ok') {
      if (body.instance.id === null) await connectDefault();
      else await linkInstance(body.instance.id);
      return;
    }
    setBusy(false);
    if (body?.status === 'unknown') {
      setUnknownHost(body.host);
      return;
    }
    setMessage(
      body?.status === 'pending'
        ? `${new URL(body.host).host} is waiting for Classmoji's approval. You can connect it once it is approved.`
        : body?.status === 'disabled'
          ? 'Sign-in with that Gitlab is turned off.'
          : 'Enter your Gitlab address, like gitlab.school.edu'
    );
  };

  return (
    <div className="pb-5 flex flex-col gap-2">
      {defaultHost && (
        <AppButton onClick={connectDefault} disabled={busy} className="self-start">
          {new URL(defaultHost).host}
        </AppButton>
      )}
      <div className="flex gap-2">
        <Input
          value={host}
          onChange={e => setHost(e.target.value)}
          onPressEnter={connectHost}
          placeholder="Self-hosted Gitlab address, e.g. gitlab.school.edu"
        />
        <Button type="primary" onClick={connectHost} loading={busy}>
          Connect
        </Button>
        <AppButton onClick={onCancel} disabled={busy}>
          Cancel
        </AppButton>
      </div>
      {message && <p className="text-xs text-red-600 dark:text-red-400">{message}</p>}
      {unknownHost && (
        <p className="text-xs text-ink-3">
          {new URL(unknownHost).host} isn&apos;t connected to Classmoji yet.{' '}
          <TextLink
            href={`/gitlab/setup?host=${encodeURIComponent(unknownHost)}`}
            className="font-medium"
            important
          >
            Set it up
          </TextLink>
        </p>
      )}
    </div>
  );
};

type LmsIdentity = Route.ComponentProps['loaderData']['lmsIdentities'][number];

/**
 * The LMS accounts linked to this account, each with "This isn't me": for an
 * LMS account that is not the user's, which a class's link screen tied to
 * them. Asks first in the app's own dialog.
 */
const LmsIdentities = ({
  identities,
  viewingAs,
}: {
  identities: LmsIdentity[];
  viewingAs: boolean;
}) => {
  const { modal } = App.useApp();
  const fetcher = useFetcher<typeof action>();
  const result = fetcher.data as { error?: string; reported?: boolean } | undefined;
  if (identities.length === 0 && !result?.reported) return null;

  const confirm = (identity: LmsIdentity) =>
    modal.confirm({
      title: "This LMS account isn't yours?",
      content: `Classmoji unlinks the ${identity.platformName ?? 'LMS'} account from yours${
        identity.classrooms.length > 0 ? ` in ${identity.classrooms.join(', ')}` : ''
      }, and tells those classes' owners. Your work and grades stay with your account.`,
      okText: 'Unlink',
      okButtonProps: { danger: true },
      onOk: () =>
        fetcher.submit(
          { intent: 'report-lti-identity', account_id: identity.id },
          { method: 'post' }
        ),
    });

  return (
    <div className="mt-8">
      <h2 className="text-base font-semibold text-ink-0 mb-1">LMS accounts</h2>
      <p className="text-sm text-ink-3 mb-4">
        Accounts in a learning management system (such as Canvas or Coursera) that open your classes
        as you.
      </p>
      {viewingAs && <p className="text-sm text-ink-3 mb-2">{VIEW_AS_MESSAGE}</p>}
      {result?.error && (
        <Alert type="error" showIcon style={{ marginBottom: 8 }} title={result.error} />
      )}
      {result?.reported && (
        <Alert
          type="success"
          showIcon
          style={{ marginBottom: 8 }}
          title="Unlinked. The class's owners have been told."
        />
      )}
      <div className="divide-y divide-line">
        {identities.map(identity => (
          <ConnectionRow
            key={identity.id}
            icon={<IconSchool size={18} strokeWidth={1.75} />}
            name={identity.platformName ?? 'LMS'}
            status={
              identity.classrooms.length > 0
                ? `Opens ${identity.classrooms.join(', ')}`
                : `Linked ${new Date(identity.since).toLocaleDateString()}`
            }
          >
            <AppButton
              onClick={() => confirm(identity)}
              disabled={viewingAs || fetcher.state !== 'idle'}
            >
              This isn&apos;t me
            </AppButton>
          </ConnectionRow>
        ))}
      </div>
    </div>
  );
};

const SettingsConnections = ({ loaderData }: Route.ComponentProps) => {
  const { github, gitlab, gitlabAvailable, gitlabDefaultHost, lmsIdentities, viewingAs } =
    loaderData;
  const [searchParams] = useSearchParams();
  const linkError = searchParams.get('error');
  // Gitlab's refusal carries the same code: only a Github connect is marked.
  const githubElsewhere = isGithubConnectError(searchParams, GITHUB_ON_ANOTHER_ACCOUNT);
  const [error, setError] = useState<string | null>(
    linkError && !githubElsewhere
      ? (LINK_ERRORS[linkError] ?? 'Connecting that account failed.')
      : null
  );
  const [choosingGitLab, setChoosingGitLab] = useState(false);

  const connectGithub = () => startGithubConnect(CALLBACK_URL);

  const gitlabStatus = gitlab
    ? `Connected as @${gitlab.username ?? 'unknown'}${gitlab.host ? ` on ${gitlab.host}` : ''}`
    : gitlabAvailable
      ? 'Connect a gitlab.com or self-hosted Gitlab account.'
      : 'Not available on this Classmoji.';

  return (
    <div className="max-w-2xl">
      <h2 className="text-base font-semibold text-ink-0 mb-1">Connected accounts</h2>
      <p className="text-sm text-ink-3 mb-4">
        Git accounts your classrooms run on. You can also sign in with them.
      </p>

      {error && (
        <Alert
          type="error"
          showIcon
          closable={{ onClose: () => setError(null) }}
          style={{ marginBottom: 8 }}
          title={error}
        />
      )}
      <GithubAccountMerge from="settings" offer={githubElsewhere} className="mb-2" />

      <div className="divide-y divide-line">
        <ConnectionRow
          icon={<GithubOutlined className="text-ink-0" />}
          name="Github"
          status={github ? `Connected as @${github}` : 'Not connected'}
        >
          {!github && (
            <AppButton variant="primary" onClick={connectGithub}>
              Connect Github
            </AppButton>
          )}
        </ConnectionRow>

        <div>
          <ConnectionRow icon={<GitlabLogo size={18} />} name="Gitlab" status={gitlabStatus}>
            {!gitlab && gitlabAvailable && (
              <AppButton
                className={GITLAB_ANTD_BUTTON}
                onClick={() => setChoosingGitLab(true)}
                disabled={choosingGitLab}
              >
                Connect Gitlab
              </AppButton>
            )}
          </ConnectionRow>
          {!gitlab && choosingGitLab && (
            <GitLabConnectChooser
              defaultHost={gitlabDefaultHost}
              onCancel={() => setChoosingGitLab(false)}
            />
          )}
        </div>
      </div>

      <LmsIdentities identities={lmsIdentities} viewingAs={viewingAs} />
    </div>
  );
};

export default SettingsConnections;

import { Modal, Button as AntdButton } from 'antd';
import { STAFF_ROLE_NOUN } from '@classmoji/utils';
import { InlineNotice } from '~/components';
import { useSignOut } from '~/hooks';

/** The invitation a link is for, as the class picker's loader sends it. */
export interface OpenStaffInvite {
  /** The link's own token: what Accept posts, and what brings anyone back here. */
  token: string;
  role: keyof typeof STAFF_ROLE_NOUN;
  invitedBy: string | null;
  className: string;
  provider: 'GITHUB' | 'GITLAB';
  /** The class's Gitlab, as a person names it; null for Github. */
  gitlabHost: string | null;
  gitAccount: 'ready' | 'missing' | 'other_gitlab';
  /** The class is not published, so its staff cannot open it yet. */
  notOpenYet: boolean;
}

/** The page this invitation opens on, for a round trip that comes back to it. */
export const staffInvitePath = (token: string) =>
  `/select-organization?invite=${encodeURIComponent(token)}`;

/** Whoever is signed in may accept here; nothing happens until they do. */
export const StaffInviteDialog = ({
  invite,
  email,
  error,
  connecting,
  onAccept,
  onConnect,
  onClose,
}: {
  invite: OpenStaffInvite;
  email: string | null | undefined;
  error: string | null;
  connecting: boolean;
  onAccept: () => void;
  onConnect: () => void;
  onClose: () => void;
}) => {
  const platform = invite.provider === 'GITLAB' ? (invite.gitlabHost ?? 'Gitlab') : 'Github';
  const role = STAFF_ROLE_NOUN[invite.role];
  const next = {
    missing: `This class runs on ${platform}. Connect your account there first, then accept.`,
    other_gitlab: `This class runs on ${platform}, and your Classmoji account has another Gitlab connected. Sign in to Classmoji with your ${platform} account instead: the invitation will be waiting.`,
    ready:
      invite.provider === 'GITHUB'
        ? 'Once you accept, Github asks you to join the class organization, if you are not in it yet.'
        : '',
  }[invite.gitAccount];

  const { signOut, signingOut } = useSignOut();
  const switchAccount = () =>
    signOut(`/?redirect=${encodeURIComponent(staffInvitePath(invite.token))}`);

  return (
    <Modal
      open
      onCancel={onClose}
      title={`Join ${invite.className} as ${role}`}
      width={425}
      footer={[
        <AntdButton key="close" onClick={onClose}>
          Not now
        </AntdButton>,
        invite.gitAccount === 'ready' && (
          <AntdButton key="accept" type="primary" onClick={onAccept}>
            Accept
          </AntdButton>
        ),
        invite.gitAccount === 'missing' && (
          <AntdButton key="connect" type="primary" loading={connecting} onClick={onConnect}>
            Connect {invite.provider === 'GITLAB' ? 'Gitlab' : 'Github'}
          </AntdButton>
        ),
      ]}
    >
      <p>
        {invite.invitedBy ?? 'The owner'} invited you to join {invite.className} as {role}. {next}
        {invite.notOpenYet && ' The class is not open yet: you get in once it is published.'}
      </p>
      <p className="mt-2 text-sm text-ink-3">
        {email && `You are signed in as ${email}. `}
        <button
          type="button"
          onClick={() => void switchAccount()}
          disabled={signingOut}
          className="text-accent enabled:hover:underline cursor-pointer disabled:cursor-default disabled:opacity-60"
        >
          {signingOut ? 'Signing out…' : 'Use another account'}
        </button>
      </p>
      {error && (
        <InlineNotice tone="error" className="mt-3">
          {error}
        </InlineNotice>
      )}
    </Modal>
  );
};

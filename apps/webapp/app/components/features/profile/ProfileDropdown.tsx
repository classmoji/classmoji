import { Popover, Avatar } from 'antd';
import { Link, useNavigate } from 'react-router';
import { IconLogout } from '@tabler/icons-react';

import { useSignOut, useUser } from '~/hooks';
import { ReportAccountButton, useLaunchAccount } from './LaunchAccount';

import type { TooltipPlacement } from 'antd/es/tooltip';

interface ProfileDropdownProps {
  children: React.ReactNode;
  placement?: TooltipPlacement;
}

const ProfileDropdown = ({ children, placement = 'bottomRight' }: ProfileDropdownProps) => {
  const { user } = useUser();
  const { signOut, signingOut } = useSignOut();
  const _navigate = useNavigate();
  // A launch session (an LMS learner's): the account it opened, masked; its
  // account pages are not open to it, so they are not offered.
  const launchAccount = useLaunchAccount();

  const MenuItem = ({ label, path }: { label: string; path: string }) => (
    <Link
      to={path}
      className="block w-full text-sm text-ink-1 hover:text-ink-0 hover:bg-nav-hover rounded-md py-1.5 px-2.5 no-underline transition-colors"
    >
      {label}
    </Link>
  );

  const dropdownContent = (
    <div className="w-[220px]">
      <div className="flex items-center gap-2.5 px-3 py-2.5 border-b border-line">
        <Avatar src={user?.avatar_url} className="border border-line flex-shrink-0" size={40} />
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-sm text-ink-0 truncate">{user?.name}</div>
          {launchAccount?.masked && (
            <div className="text-xs text-ink-3 truncate">{launchAccount.masked}</div>
          )}
        </div>
      </div>

      {launchAccount ? (
        !launchAccount.launchOnly && (
          <div className="flex flex-col gap-0.5 p-1.5">
            <ReportAccountButton masked={launchAccount.masked} className="w-full" />
          </div>
        )
      ) : (
        <div className="flex flex-col gap-0.5 p-1.5">
          <MenuItem label="Account Settings" path="/settings/general" />
          <MenuItem label="Usage & Billing" path="/settings/billing" />
        </div>
      )}

      <div className="border-t border-line p-1.5">
        <button
          type="button"
          onClick={() => void signOut()}
          disabled={signingOut}
          className="flex items-center gap-2 w-full text-sm text-ink-1 enabled:hover:text-red-600 dark:enabled:hover:text-red-400 enabled:hover:bg-red-50 dark:enabled:hover:bg-red-900/20 rounded-md py-1.5 px-2.5 transition-colors cursor-pointer disabled:cursor-default disabled:opacity-60 border-none bg-transparent"
        >
          <IconLogout size={15} strokeWidth={1.75} />
          {signingOut ? 'Signing out…' : 'Log out'}
        </button>
      </div>
    </div>
  );

  return (
    <Popover
      content={dropdownContent}
      trigger={['hover']}
      placement={placement}
      classNames={{ root: 'z-50' }}
    >
      {children}
    </Popover>
  );
};

export default ProfileDropdown;

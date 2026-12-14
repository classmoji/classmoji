import { Popover, Avatar } from 'antd';
import { Link, useNavigate } from 'react-router';
import { IconLogout } from '@tabler/icons-react';
import { signOut } from '@classmoji/auth/client';

import { useUser } from '~/hooks';
import { ReportAccountButton, useLaunchAccount } from './LaunchAccount';

import type { TooltipPlacement } from 'antd/es/tooltip';

interface ProfileDropdownProps {
  children: React.ReactNode;
  placement?: TooltipPlacement;
}

const ProfileDropdown = ({ children, placement = 'bottomRight' }: ProfileDropdownProps) => {
  const { user } = useUser();
  const _navigate = useNavigate();
  // A launch session (an LMS learner's): the account it opened, masked; its
  // account pages are not open to it, so they are not offered.
  const launchAccount = useLaunchAccount();

  const MenuItem = ({ label, path }: { label: string; path: string }) => (
    <Link
      to={path}
      className="block w-full text-sm text-ink-1 hover:text-gray-900 dark:hover:text-gray-100 hover:bg-gray-100 dark:hover:bg-neutral-700 rounded-md py-1.5 px-2.5 no-underline transition-colors"
    >
      {label}
    </Link>
  );

  const dropdownContent = (
    <div className="w-[220px]">
      <div className="flex items-center gap-2.5 px-3 py-2.5 border-b border-line">
        <Avatar
          src={user?.avatar_url}
          className="border border-gray-300 dark:border-gray-600 flex-shrink-0"
          size={40}
        />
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
          onClick={async () => {
            await signOut();
            window.location.href = window.location.origin;
          }}
          className="flex items-center gap-2 w-full text-sm text-ink-1 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-md py-1.5 px-2.5 transition-colors cursor-pointer border-none bg-transparent"
        >
          <IconLogout size={15} strokeWidth={1.75} />
          Log out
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

import { useEffect, useState } from 'react';
import { Link, useRouteLoaderData } from 'react-router';
import { useUser } from '~/hooks';
import { Button, Logo, IconDocs } from '@classmoji/ui-components';
import ProfileDropdown from '~/components/features/profile/ProfileDropdown';
import NavIconButton from './NavIconButton';
import ProfilePillTrigger from './ProfilePillTrigger';
import SupportModal from '~/components/features/support/SupportModal';
import {
  NotificationBell,
  type BellNotification,
  type NotificationRole,
} from '~/components/features/notifications';
import { getInitials } from '~/utils/hue';

interface UserLayoutData {
  notifications: BellNotification[];
  unreadCount: number;
  membershipRoles: Record<string, NotificationRole[]>;
}

const UserHeader = () => {
  const { user } = useUser();
  const initials = getInitials(user?.name, user?.login);
  const layoutData = useRouteLoaderData('routes/_user') as UserLayoutData | undefined;
  // The same Help & Feedback dialog the classroom sidebar opens.
  const [supportOpen, setSupportOpen] = useState(false);

  // This header is sticky, so a callout at its default offset would land on
  // top of it. The card is 52px under ~30px of padding (pt-7 at a 17px root
  // font), so its bottom edge sits near 82px: push callouts clear of it for as
  // long as this layout is mounted.
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--callout-top', '96px');
    return () => {
      root.style.removeProperty('--callout-top');
    };
  }, []);

  return (
    <div className="sticky top-0 z-50 pt-3 sm:pt-7 pb-4">
      <div className="max-w-[1280px] mx-auto px-4 sm:px-8">
        <div className="flex items-center justify-between h-[52px] px-3 sm:px-6 rounded-2xl bg-panel/80 backdrop-blur-xl ring-1 ring-line shadow-sm">
          <Link
            to="/select-organization"
            className="flex items-center gap-2 no-underline text-[#0d0d10] dark:text-white"
          >
            <Logo variant="full" size={28} theme="current" />
          </Link>

          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              onClick={() => setSupportOpen(true)}
              className="btn-sm whitespace-nowrap"
            >
              Help & Feedback
            </Button>
            <NavIconButton
              icon={IconDocs}
              title="Help & docs"
              onClick={() =>
                window.open('https://classmoji.io/docs', '_blank', 'noopener,noreferrer')
              }
            />
            <span data-onboarding="bell" className="inline-flex">
              <NotificationBell
                initialItems={layoutData?.notifications ?? []}
                initialUnreadCount={layoutData?.unreadCount ?? 0}
                membershipRoles={layoutData?.membershipRoles ?? {}}
              />
            </span>

            <ProfileDropdown>
              <ProfilePillTrigger
                avatarUrl={user?.avatar_url}
                avatarAlt={user?.name ?? user?.login ?? 'User'}
                initials={initials}
                dataOnboarding="profile"
              />
            </ProfileDropdown>
          </div>
        </div>
      </div>
      <SupportModal open={supportOpen} onClose={() => setSupportOpen(false)} />
    </div>
  );
};

export default UserHeader;

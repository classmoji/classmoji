import { Link } from 'react-router';
import { Logo, IconDocs } from '@classmoji/ui-components';
import ProfileDropdown from '~/components/features/profile/ProfileDropdown';
import NavIconButton from '~/components/layout/navigation/NavIconButton';
import ProfilePillTrigger from '~/components/layout/navigation/ProfilePillTrigger';
import { getInitials } from '~/utils/hue';
import {
  NotificationBell,
  type BellNotification,
  type NotificationRole,
} from '~/components/features/notifications';

interface AppBarProps {
  user: { name?: string | null; login?: string | null; avatar_url?: string | null } | null;
  notifications?: BellNotification[];
  unreadCount?: number;
  membershipRoles?: Record<string, NotificationRole[]>;
}

export function AppBar({ user, notifications, unreadCount, membershipRoles }: AppBarProps) {
  const initials = getInitials(user?.name, user?.login);
  return (
    <div className="sticky top-0 z-10 pt-3 max-w-[1280px] mx-auto px-8">
      <header className="flex items-center justify-between h-[52px] px-6 rounded-2xl bg-white/80 dark:bg-neutral-900/80 backdrop-blur-xl ring-1 ring-line shadow-sm">
        <Link
          to="/select-organization"
          className="flex items-center gap-2 text-[#0d0d10] dark:text-white"
        >
          <Logo variant="full" size={28} theme="current" />
        </Link>

        <div className="flex items-center gap-1.5">
          <NavIconButton
            icon={IconDocs}
            title="Help & docs"
            ariaLabel="Help and docs"
            onClick={() =>
              window.open('https://classmoji.io/docs', '_blank', 'noopener,noreferrer')
            }
          />
          <NotificationBell
            initialItems={notifications ?? []}
            initialUnreadCount={unreadCount ?? 0}
            membershipRoles={membershipRoles ?? {}}
          />

          <ProfileDropdown>
            <ProfilePillTrigger
              avatarUrl={user?.avatar_url}
              avatarAlt={user?.name ?? user?.login ?? 'User'}
              initials={initials}
              ariaLabel="Open profile menu"
              hoverClassName="hover:bg-nav-hover"
            />
          </ProfileDropdown>
        </div>
      </header>
    </div>
  );
}

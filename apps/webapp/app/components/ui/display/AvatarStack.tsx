import { Tooltip } from 'antd';
import { Avatar, avatarSeed } from '@classmoji/ui-components';

export interface AvatarStackUser {
  id: string;
  login?: string | null;
  name?: string | null;
  avatarUrl?: string | null;
  /** Defaults to name, then login. */
  tooltip?: string;
}

export interface AvatarStackProps {
  users: AvatarStackUser[];
  /** Count beyond `users` shown as a trailing "+N" circle. */
  overflow?: number;
  /** Each avatar's diameter in px; the overflow circle and ring match it. */
  size?: number;
}

/**
 * A row of overlapping avatars with hover-to-front and a trailing "+N"
 * overflow circle — AvatarGroup.tsx and RecentViewers.tsx each built this
 * exact shell independently before extraction.
 */
const AvatarStack = ({ users, overflow = 0, size = 28 }: AvatarStackProps) => (
  <div className="flex -space-x-2">
    {users.map((user, index) => (
      // The Tooltip wraps the plain div, not Avatar: antd attaches its hover
      // handlers and ref to its child, and Avatar doesn't take either.
      <Tooltip key={user.id} title={user.tooltip || user.name || user.login || undefined}>
        <div
          className="relative hover:z-10 transition-transform hover:scale-110"
          style={{ zIndex: users.length - index }}
        >
          <Avatar
            login={user.login}
            name={user.name}
            // A learner with no login is coloured by their id, so two of one
            // name on a team differ.
            seed={avatarSeed(user)}
            image={user.avatarUrl}
            size={size}
            className="border-2 border-white dark:border-gray-900 shadow-sm"
          />
        </div>
      </Tooltip>
    ))}
    {overflow > 0 && (
      <div
        className="rounded-full bg-gray-200 dark:bg-neutral-700 text-gray-600 dark:text-gray-300 flex items-center justify-center text-xs font-medium border-2 border-white dark:border-gray-900"
        style={{ width: size, height: size, zIndex: 0 }}
      >
        +{overflow}
      </div>
    )}
  </div>
);

export default AvatarStack;

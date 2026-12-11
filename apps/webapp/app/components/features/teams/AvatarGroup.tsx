import { Tooltip } from 'antd';
import { Avatar } from '@classmoji/ui-components';

interface AvatarGroupUser {
  login: string | null;
  name?: string | null;
  avatar_url?: string | null;
  avatarUrl?: string | null;
  [key: string]: unknown;
}

interface AvatarGroupProps {
  users: AvatarGroupUser[];
}

const AvatarGroup = ({ users }: AvatarGroupProps) => {
  const slicedUsers = users.length > 20 ? users.slice(0, 20) : users;
  const overflow = users.length - slicedUsers.length;

  return (
    <div className="flex -space-x-2">
      {slicedUsers.map((user, index) => (
        <div
          key={user.login}
          className="relative hover:z-10 transition-transform hover:scale-110"
          style={{ zIndex: slicedUsers.length - index }}
        >
          <Tooltip title={`@${user.login}`}>
            <Avatar
              login={user.login}
              name={user.name}
              image={user.avatar_url || user.avatarUrl}
              size={40}
              className="border-2 border-white dark:border-gray-900 shadow-sm"
            />
          </Tooltip>
        </div>
      ))}
      {overflow > 0 && (
        <div
          className="w-[40px] h-[40px] rounded-full bg-gray-200 dark:bg-neutral-700 text-gray-600 dark:text-gray-300 flex items-center justify-center text-xs font-medium border-2 border-white dark:border-gray-900"
          style={{ zIndex: 0 }}
        >
          +{overflow}
        </div>
      )}
    </div>
  );
};

export default AvatarGroup;

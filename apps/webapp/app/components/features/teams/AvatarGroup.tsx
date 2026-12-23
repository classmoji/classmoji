import AvatarStack from '~/components/ui/display/AvatarStack';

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
    <AvatarStack
      size={40}
      overflow={overflow}
      users={slicedUsers.map((user, index) => ({
        id: String(user.id ?? user.login ?? index),
        login: user.login,
        name: user.name,
        avatarUrl: user.avatar_url || user.avatarUrl,
        // A student who needs no git account may have no username: show their name.
        tooltip: user.login ? `@${user.login}` : String(user.name ?? ''),
      }))}
    />
  );
};

export default AvatarGroup;

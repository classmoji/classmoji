import AvatarStack from '~/components/ui/display/AvatarStack';

interface AvatarGroupUser {
  id?: string;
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
        // By user id: a learner an LMS launch enrolled has no login.
        id: user.id ?? user.login ?? String(index),
        login: user.login,
        name: user.name,
        avatarUrl: user.avatar_url || user.avatarUrl,
        tooltip: user.login ? `@${user.login}` : (user.name ?? 'Unnamed student'),
      }))}
    />
  );
};

export default AvatarGroup;

import { Tooltip, Avatar } from 'antd';

interface AvatarGroupUser {
  login: string | null;
  avatar_url?: string | null;
  avatarUrl?: string | null;
  [key: string]: unknown;
}

interface AvatarGroupProps {
  users: AvatarGroupUser[];
}

const AvatarGroup = ({ users }: AvatarGroupProps) => {
  const slicedUsers = users.length > 20 ? users.slice(0, 20) : users;

  const tooltips = slicedUsers.map((user, i) => {
    // A git-less classroom's members have no username: show their name.
    const label = user.login ? `@${user.login}` : String(user.name ?? '');
    const key = String(user.id ?? user.login ?? i);
    return (
      <Tooltip title={label} key={key}>
        <Avatar
          src={user.avatar_url || user.avatarUrl}
          shape="circle"
          className="w-[40px] h-[40px] relative"
        />
      </Tooltip>
    );
  });

  if (users.length > 20) {
    tooltips.push(
      <Avatar shape="circle" className="w-[40px] h-[40px]">
        +{users.length - 20}
      </Avatar>
    );
  }

  return <div className="">{tooltips}</div>;
};

export default AvatarGroup;

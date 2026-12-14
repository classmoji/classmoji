import { Avatar } from '@classmoji/ui-components';
import { rowClickProps } from '~/components/ui/links/RowTitleLink';

interface UserThumbnailViewProps {
  user?: {
    /** Seeds the initials colour of someone with no login (a learner an LMS
     * launch enrolled), so two learners of one name are told apart. */
    id?: string | null;
    avatar_url?: string | null;
    name?: string | null;
    login?: string | null;
    slug?: string | null;
  };
  truncate?: boolean;
  /** When passed, the whole thumbnail acts as the row's View action (the
   * name reads as a link) instead of plain text. */
  onClick?: () => void;
}

const UserThumbnailView = ({ user, truncate = false, onClick }: UserThumbnailViewProps) => {
  return (
    <div
      className={`flex items-center gap-3 ${truncate ? 'min-w-0 flex-1' : 'w-full'} ${onClick ? 'cursor-pointer' : ''}`}
      {...(onClick && { ...rowClickProps(onClick), 'data-testid': 'user-thumbnail-view' })}
    >
      <Avatar
        image={user?.avatar_url}
        name={user?.name}
        login={user?.login || user?.slug}
        seed={user?.login || user?.slug ? null : user?.id}
        size={40}
      />

      <div className={`flex flex-col gap-[2px] ${truncate ? 'min-w-0 flex-1' : ''}`}>
        <div
          className={`text-xs font-bold dark:text-gray-200 ${truncate ? 'truncate' : ''}`}
          title={truncate ? (user?.name ?? undefined) : undefined}
        >
          {user?.name}
        </div>
        {(user?.login || user?.slug) && (
          <div className="text-mist dark:text-gray-500 text-xs flex gap-6">
            <div
              className={`text-xs ${truncate ? 'truncate' : ''}`}
              title={truncate ? ((user?.login || user?.slug) ?? undefined) : undefined}
            >
              @{user?.login || user?.slug}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default UserThumbnailView;

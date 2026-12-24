import { useState } from 'react';
import _ from 'lodash';
import { isPlaceholderAvatar } from '@classmoji/utils';
import { rowClickProps } from '~/components/ui/links/RowTitleLink';

interface TeamThumbnailViewProps {
  team: {
    avatar_url?: string | null;
    name: string;
    /** When present, the members are listed under the name instead of a handle. */
    memberships?: Array<{ user: { name?: string | null; login?: string | null } }>;
  };
  /** When passed, the whole thumbnail acts as the row's View action (the name
   * reads as a link) instead of plain text. */
  onClick?: () => void;
}

const SHOWN_MEMBERS = 2;

const TeamThumbnailView = ({ team, onClick }: TeamThumbnailViewProps) => {
  const { avatar_url, name, memberships } = team;
  // The team's initial stands in for a missing, generic or unloadable picture.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = isPlaceholderAvatar(avatar_url) ? null : avatar_url;
  const members = memberships?.map(m => m.user.name || m.user.login).filter(Boolean) ?? [];
  // Two names and a count, the full list on hover: a team of eight would
  // otherwise stretch the table column it sits in.
  const shown = members.slice(0, SHOWN_MEMBERS).join(', ');
  const more = members.length - SHOWN_MEMBERS;
  return (
    <div
      className={`flex items-center gap-3 min-w-0 max-w-[18rem] ${onClick ? 'cursor-pointer' : ''}`}
      {...(onClick && { ...rowClickProps(onClick), 'data-testid': 'team-thumbnail-view' })}
    >
      {src && failedSrc !== src ? (
        <img
          className="w-10 h-10 rounded-full shrink-0"
          src={src}
          alt=""
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <div
          aria-hidden
          className="w-10 h-10 rounded-full shrink-0 flex items-center justify-center bg-chip-neutral-bg text-chip-neutral-ink ring-1 ring-chip-neutral-border text-sm font-semibold"
        >
          {name.trim().charAt(0).toUpperCase()}
        </div>
      )}

      {/* The same two lines, at the same sizes, as UserThumbnailView: the two
          share a column in the submissions tables. */}
      <div className="flex flex-col gap-[2px] min-w-0">
        <div className="text-xs font-bold text-ink-0">{_.capitalize(name)}</div>
        {memberships ? (
          <div className="text-xs text-ink-3 truncate" title={members.join(', ')}>
            {members.length ? (more > 0 ? `${shown} +${more} more` : shown) : 'No members'}
          </div>
        ) : (
          <div className="text-xs text-ink-3">@{name}</div>
        )}
      </div>
    </div>
  );
};

export default TeamThumbnailView;

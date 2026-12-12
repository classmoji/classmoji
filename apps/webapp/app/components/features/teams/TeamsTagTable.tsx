import { useMemo, useState } from 'react';
import { Table } from 'antd';
import { IconHash } from '@tabler/icons-react';
import { compareNatural } from '@classmoji/utils';
import { Pill } from '@classmoji/ui-components';

import AvatarGroup from './AvatarGroup';
import TeamThumbnailView from './TeamThumbnailView';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';
import TreeExpandIcon from '~/components/ui/tables/TreeExpandIcon';
import { useProportionalTable } from '~/hooks';

export interface TeamsTagTableMember {
  name?: string | null;
  login: string | null;
  avatar_url?: string | null;
  [key: string]: unknown;
}

export interface TeamsTagTableTeam {
  id: string;
  name: string;
  slug: string;
  avatar_url?: string | null;
  tags: Array<{ id: string; tag: { name: string } }>;
  memberships: Array<{ user: TeamsTagTableMember }>;
}

interface TeamsTagTableProps {
  teams: TeamsTagTableTeam[];
  /**
   * The search text `teams` was filtered with (pass the same value, so the cap
   * is never lifted for an unfiltered list). While it has any, every tag is
   * uncapped and starts open.
   */
  query?: string;
  emptyText: React.ReactNode;
  onView: (team: TeamsTagTableTeam) => void;
  onDelete: (team: TeamsTagTableTeam) => void;
}

interface TreeNode {
  key: string;
  kind: 'tag' | 'team' | 'more';
  name: string;
  /** Tag rows: the teams under it. */
  teamCount?: number;
  team?: TeamsTagTableTeam;
  /** "Show all" / "Show fewer" rows: the tag row they belong to. */
  tagKey?: string;
  /** "Show all" / "Show fewer" rows: the button's accessible name, with the tag. */
  label?: string;
  /** "Show all" / "Show fewer" rows: whether every team of the tag is listed. */
  showingAll?: boolean;
  children?: TreeNode[];
}

const NO_TAG = '__no_tag__';

/** A tag lists this many of its teams until its "Show all" row is clicked. */
export const TEAMS_PER_TAG = 10;

const plural = (n: number) => `${n} ${n === 1 ? 'team' : 'teams'}`;

type TeamsColumnKey = 'name' | 'tags' | 'members' | 'actions';

/** Weighted proportional to each column's own min (below), at a consistent
 * ~1:100 scale, so every column's min/weight ratio is equal and the table's
 * floor (`proportionalTableMinWidth`) comes out to exactly the sum of the
 * mins — the lowest it can possibly be. */
const TEAMS_COLUMN_WEIGHTS: Record<TeamsColumnKey, number> = {
  name: 2.6,
  tags: 1.5,
  members: 1.3,
  actions: 1.0,
};
/** Each column's realistic minimum pixel width, below which the table
 * switches to a real horizontal scroll (no column stays pinned — see the
 * `--no-sticky` modifier in global.css). */
const TEAMS_COLUMN_MINS: Record<TeamsColumnKey, number> = {
  name: 260,
  // A team can carry more than one tag pill, wrapped.
  tags: 150,
  // The avatar group plus its "(N)" count.
  members: 130,
  // Delete, the one action here.
  actions: 100,
};

const TeamsTagTable = ({ teams, query = '', emptyText, onView, onDelete }: TeamsTagTableProps) => {
  const searching = query.length > 0;

  const groups = useMemo(() => {
    const byTag = new Map<string, TeamsTagTableTeam[]>();
    for (const team of teams) {
      // A team with several tags sits under each of them; one with none goes
      // in the last group.
      const names = team.tags.length ? team.tags.map(t => t.tag.name) : [NO_TAG];
      for (const name of new Set(names)) {
        byTag.set(name, [...(byTag.get(name) ?? []), team]);
      }
    }

    // Human order (project-2 before project-10), untagged teams last.
    const names = [...byTag.keys()].sort((a, b) => {
      if (a === NO_TAG) return 1;
      if (b === NO_TAG) return -1;
      return compareNatural(a, b);
    });

    return names.map(tagName => ({
      tagName,
      key: `tag-${tagName}`,
      name: tagName === NO_TAG ? 'No tags' : tagName,
      teams: byTag.get(tagName)!,
    }));
  }, [teams]);

  // Tags whose "Show all" row was clicked.
  const [showAll, setShowAll] = useState<Set<string>>(new Set());
  const toggleShowAll = (key: string) =>
    setShowAll(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const treeData: TreeNode[] = useMemo(
    () =>
      groups.map(group => {
        // A search shows every match: the cap applies only without one.
        const capped = !searching && group.teams.length > TEAMS_PER_TAG;
        const all = showAll.has(group.key);
        const shown = capped && !all ? group.teams.slice(0, TEAMS_PER_TAG) : group.teams;
        const children: TreeNode[] = shown.map(team => ({
          // The same team can appear under several tags, so the tag is in its key.
          key: `team-${group.tagName}-${team.id}`,
          kind: 'team' as const,
          name: team.name,
          team,
        }));
        if (capped) {
          children.push({
            key: `more-${group.tagName}`,
            kind: 'more',
            name: all ? 'Show fewer' : `Show all ${plural(group.teams.length)}`,
            tagKey: group.key,
            label: all
              ? `Show fewer teams in ${group.name}`
              : `Show all ${plural(group.teams.length)} in ${group.name}`,
            showingAll: all,
          });
        }
        return {
          key: group.key,
          kind: 'tag' as const,
          name: group.name,
          teamCount: group.teams.length,
          children,
        };
      }),
    [groups, searching, showAll]
  );

  // Tag rows open by default, the way the Repositories page reads best; what
  // the user collapses stays collapsed, and a tag added later arrives open.
  // A search starts with every tag open, so no match hides under a collapsed
  // one. What is collapsed during it is kept apart and dropped when the search
  // ends, so the collapsed set from before the search comes back as it was.
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [searchCollapsed, setSearchCollapsed] = useState<Set<string>>(new Set());
  const [wasSearching, setWasSearching] = useState(searching);
  if (wasSearching !== searching) {
    // A search starting or ending: either way the search-time set starts empty.
    setWasSearching(searching);
    setSearchCollapsed(new Set());
  }
  const activeCollapsed = searching ? searchCollapsed : collapsed;
  const setActiveCollapsed = searching ? setSearchCollapsed : setCollapsed;
  const expandedRowKeys = treeData
    .filter(node => !activeCollapsed.has(node.key))
    .map(node => node.key);

  // No sticky column: not worth pinning on its own.
  const { columnWidths, containerProps } = useProportionalTable({
    weights: TEAMS_COLUMN_WEIGHTS,
    mins: TEAMS_COLUMN_MINS,
  });

  // A team row is the same row the flat list had: thumbnail with its members'
  // names, its tags, the avatar preview and the actions.
  const columns = [
    {
      title: 'Team',
      key: 'name',
      width: columnWidths.name,
      render: (_: unknown, record: TreeNode) => {
        if (record.kind === 'team')
          return <TeamThumbnailView team={record.team!} onClick={() => onView(record.team!)} />;
        if (record.kind === 'more') {
          return (
            <button
              type="button"
              aria-label={record.label}
              aria-expanded={record.showingAll}
              onClick={() => toggleShowAll(record.tagKey!)}
              className="text-xs text-ink-3 hover:text-ink-1 rounded focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
            >
              {record.name}
            </button>
          );
        }
        return (
          <span className="inline-flex items-center gap-2 align-middle">
            <IconHash size={18} className="text-gray-400 shrink-0" />
            <span className="font-semibold text-ink-1">{record.name}</span>
          </span>
        );
      },
    },
    {
      title: 'Tags',
      key: 'tags',
      width: columnWidths.tags,
      render: (_: unknown, record: TreeNode) => {
        if (record.kind !== 'team') return null;
        const tags = record.team!.tags;
        if (tags.length == 0) return <span className="text-gray-500 italic">No tags</span>;
        return (
          <div className="flex flex-wrap gap-1">
            {tags.map(tag => (
              <Pill key={tag.id} hue="indigo" className="mb-1">
                #{tag.tag.name}
              </Pill>
            ))}
          </div>
        );
      },
    },
    {
      title: 'Members',
      key: 'members',
      width: columnWidths.members,
      render: (_: unknown, record: TreeNode) => {
        if (record.kind === 'more') return null;
        if (record.kind === 'tag') {
          return <span className="text-sm text-ink-3">{plural(record.teamCount ?? 0)}</span>;
        }
        const users = record.team!.memberships.map(m => m.user);
        if (users.length == 0) return <span className="text-gray-500 italic">No members</span>;
        return (
          <div className="flex items-center gap-2">
            <AvatarGroup users={users} />
            <span className="text-sm text-gray-600">({users.length})</span>
          </div>
        );
      },
    },
    {
      title: 'Actions',
      key: 'actions',
      width: columnWidths.actions,
      render: (_: unknown, record: TreeNode) =>
        record.kind === 'team' ? (
          <TableActionButtons onDelete={() => onDelete(record.team!)} skipDeleteConfirm />
        ) : null,
    },
  ];

  return (
    <>
      <div
        {...containerProps}
        className={`${containerProps.className} cm-proportional-table--no-sticky`}
      >
        <Table
          columns={columns}
          dataSource={treeData}
          rowKey="key"
          rowHoverable={false}
          size="middle"
          tableLayout="fixed"
          // The same chevron disclosure as the Repositories table. Team rows keep
          // the spacer so their thumbnails stay aligned.
          components={{ ExpandIcon: TreeExpandIcon }}
          expandable={{
            expandedRowKeys,
            onExpand: (expanded, record) => {
              setActiveCollapsed(prev => {
                const next = new Set(prev);
                if (expanded) next.delete(record.key);
                else next.add(record.key);
                return next;
              });
            },
          }}
          pagination={false}
          locale={{ emptyText }}
        />
      </div>
      {teams.length > 0 && (
        // Each team once, however many tags it is under.
        <div data-testid="teams-total" className="mt-3 text-right text-sm text-ink-3">
          {plural(teams.length)}
        </div>
      )}
    </>
  );
};

export default TeamsTagTable;

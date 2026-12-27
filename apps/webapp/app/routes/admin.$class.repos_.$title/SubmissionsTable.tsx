import { Table } from 'antd';
import { useGitWeb } from '~/hooks/useGitWeb';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { useMemo } from 'react';
import { IconBrandGithub } from '@tabler/icons-react';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import RepoProjectLink from '~/components/features/repositories/RepoProjectLink';
import { UserThumbnailView, TeamThumbnailView, TableActionButtons, TextLink } from '~/components';
import { ActionTypes } from '~/constants';
import { CommitCount } from '~/components/features/analytics';
import { useGlobalFetcher, useProportionalTable } from '~/hooks';
import { pickActiveColumns } from '~/utils/proportionalColumns';
import ContributionsCell, {
  type ContributorNames,
} from '~/components/features/repositories/ContributionsCell';
import type { RepoContributions } from '@classmoji/utils/repo-contributions';

interface RepoAssignmentEntry {
  id: string;
  assignment_id: string;
  closed_at?: string | Date | null;
  assignment: { submission_mode?: string; [key: string]: unknown };
  analytics_snapshot?: {
    last_commit_at?: string | Date | null;
    total_commits?: number | null;
    commits?: unknown;
  } | null;
  [key: string]: unknown;
}

/** An assignment that submits through this repository. */
export interface SubmissionsAssignment {
  id: string;
}

export interface SubmissionsRepo {
  id: string;
  name: string;
  /** When the provider last reported a push, independent of any assignment. */
  last_push_at?: string | Date | null;
  student_id: string | null;
  team_id: string | null;
  student?: {
    avatar_url?: string | null;
    name?: string | null;
    login?: string | null;
    slug?: string | null;
    [key: string]: unknown;
  } | null;
  team?: { avatar_url?: string | null; name: string; slug: string; [key: string]: unknown } | null;
  assignments?: RepoAssignmentEntry[];
  project_number?: number | null;
  /** Team repos: the last contributions calculation (read through readRepoContributions). */
  contribution_stats?: RepoContributions | null;
  contributions_calculated_at?: string | Date | null;
  contributions_error?: string | null;
  [key: string]: unknown;
}

/** Every column's rough weight — bigger content need, bigger share. Repo
 * gets the biggest (its name can run long, plus a project link); see
 * `proportionalColumnWidths`. */
const COLUMN_WEIGHTS: Record<string, number> = {
  member: 1.8,
  repo: 2.0,
  lastPush: 1.4,
  commits: 0.85,
  contributions: 1.6,
  // Its only control is the Delete icon+label: much less width to earn than a
  // column with a real header, so a much smaller share than the old 1.3.
  actions: 0.7,
};
const COLUMN_MINS: Record<string, number> = {
  member: 160,
  repo: 180,
  // 165, not 150: "Tue Dec 16, 4:30 PM" (the longest real value) measures
  // ~129px at this column's font, plus its cell's 16px/side padding —
  // ~161px, not the ~139px the old min assumed (it didn't account for this
  // table's wider padding); measured live, not a guess.
  lastPush: 165,
  // 100, not 80: the header word "Commits" itself (62.75px at header
  // weight, measured live) plus the cell's 16px/side padding wraps onto two
  // lines below that.
  commits: 100,
  contributions: 220,
  // The Delete icon+label (17px icon, 4px gap, ~45px text) plus the cell's
  // 16px/side padding — no header word to clear any more.
  actions: 100,
};

interface SubmissionsTableProps {
  repositoryType: string;
  /** The assignments that submit through this repository, for the Commits
   * column's analytics snapshots — not shown as its own column. */
  assignments: SubmissionsAssignment[];
  repos: SubmissionsRepo[];
  /** Classmoji names of the contributors the team repos' stats matched, by user id. */
  contributors?: ContributorNames;
  /**
   * False for an ASSISTANT. Deleting here destroys the GitHub repository and
   * every submission recorded against it, so it stays with the classroom's
   * owners. View is untouched.
   */
  canEdit?: boolean;
}

/**
 * The repository's student (or team) copies, one row each: who holds it,
 * where it lives, when it was last pushed to, its commit count and (for a
 * team repo) its contributions. Grading lives on each assignment's own page
 * now, not here.
 */
const SubmissionsTable = ({
  repositoryType,
  assignments,
  repos,
  contributors = {},
  canEdit = true,
}: SubmissionsTableProps) => {
  const web = useGitWeb();
  const { fetcher, notify } = useGlobalFetcher();

  const isIndividual = repositoryType === 'INDIVIDUAL';
  // With no assignment on this repository there are no submission rows, and
  // analytics snapshots hang off those — so Commits could never fill in,
  // however much students push.
  const hasAssignments = assignments.length > 0;

  const rowFor = (repo: SubmissionsRepo, assignmentId: string) =>
    repo.assignments?.find(a => a.assignment_id === assignmentId);

  // The newest commit any submission row of this repo has seen. Until the
  // commit stats have been fetched, a push-mode row's submission time is the
  // push the webhook recorded, so it stands in. The repo's own `last_push_at`
  // is the fallback that works even with no assignments on it at all.
  const lastPush = (repo: SubmissionsRepo) => {
    let latest: number | null = repo.last_push_at ? new Date(repo.last_push_at).getTime() : null;
    for (const ra of repo.assignments ?? []) {
      const candidates = [
        ra.analytics_snapshot?.last_commit_at,
        ra.assignment?.submission_mode === 'REPO' ? ra.closed_at : null,
      ];
      for (const at of candidates) {
        if (!at) continue;
        const t = new Date(at).getTime();
        if (latest === null || t > latest) latest = t;
      }
    }
    return latest === null ? null : new Date(latest);
  };

  const activeColumnKeys = useMemo(() => {
    const keys: string[] = ['member', 'repo', 'lastPush'];
    if (hasAssignments) keys.push('commits');
    if (!isIndividual) keys.push('contributions');
    // Its only control, Delete, is owner-only — left out entirely for a
    // read-only viewer (assistant) rather than rendered as an empty cell.
    if (canEdit) keys.push('actions');
    return keys;
  }, [hasAssignments, isIndividual, canEdit]);

  const { columnWidths, containerProps, overlayProps } = useProportionalTable({
    weights: COLUMN_WEIGHTS,
    activeKeys: activeColumnKeys,
    mins: COLUMN_MINS,
    stickyKey: 'member',
  });

  const columns: ColumnsType<SubmissionsRepo> = [
    {
      title: isIndividual ? 'Student' : 'Team',
      key: 'member',
      width: columnWidths.member,
      render: (_: unknown, repo) =>
        isIndividual ? (
          repo.student ? (
            <UserThumbnailView user={repo.student} />
          ) : (
            <span className="text-sm text-ink-3">Invite pending</span>
          )
        ) : repo.team ? (
          <TeamThumbnailView team={repo.team} />
        ) : (
          <span className="text-sm text-ink-3">No team</span>
        ),
    },
    {
      title: web.terms.Repo,
      key: 'repo',
      width: columnWidths.repo,
      render: (_: unknown, repo) => {
        const projectUrl = repo.project_number ? web.project(repo.project_number) : null;
        return (
          <div className="flex items-center gap-1 min-w-0">
            <TextLink
              href={web.repo(repo.name)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 min-w-0"
              important
            >
              {web.isGitLab ? (
                <GitlabLogo size={14} className="shrink-0" />
              ) : (
                <IconBrandGithub size={14} className="shrink-0 text-ink-0" />
              )}
              <span className="truncate">{repo.name}</span>
            </TextLink>
            <RepoProjectLink projectUrl={projectUrl} />
          </div>
        );
      },
    },
    {
      title: 'Last push',
      key: 'lastPush',
      width: columnWidths.lastPush,
      render: (_: unknown, repo) => {
        const at = lastPush(repo);
        return at ? (
          <span className="text-ink-2">{dayjs(at).format('ddd MMM D, h:mm A')}</span>
        ) : (
          <span className="text-ink-3">—</span>
        );
      },
    },
    // Whether this actually shows is decided once, in `activeColumnKeys`
    // above — `pickActiveColumns` (below, at the real `columns` prop) is
    // what drops it, not a second condition here.
    {
      title: 'Commits',
      key: 'commits',
      width: columnWidths.commits,
      render: (_: unknown, repo: SubmissionsRepo) => {
        // The snapshot hangs off the submission row, so take the first one this
        // repo has — every assignment on it shares the same git history.
        const snapshot = assignments
          .map(a => rowFor(repo, a.id)?.analytics_snapshot)
          .find(sn => sn?.total_commits != null);
        if (!snapshot) return <span className="text-ink-3">—</span>;
        return (
          <CommitCount snapshot={snapshot} href={web.commits(repo.name)} size="lg" className="text-sm!" />
        );
      },
    },
    {
      title: 'Contributions',
      key: 'contributions',
      width: columnWidths.contributions,
      render: (_: unknown, repo: SubmissionsRepo) => (
        <ContributionsCell
          stats={repo.contribution_stats ?? null}
          error={repo.contributions_error ?? null}
          calculatedAt={repo.contributions_calculated_at ?? null}
          names={contributors}
        />
      ),
    },
    {
      title: '',
      key: 'actions',
      width: columnWidths.actions,
      render: (_: unknown, repo: SubmissionsRepo) => (
        <TableActionButtons
          onDelete={
            canEdit
              ? () => {
                  notify(ActionTypes.DELETE_REPO, `Deleting ${web.terms.repo}…`);
                  fetcher!.submit(
                    { action: ActionTypes.DELETE_REPO, repo: { id: repo.id, name: repo.name } },
                    { method: 'post', action: '?/deleteRepo', encType: 'application/json' }
                  );
                }
              : undefined
          }
          deleteConfirmTitle={`Delete ${web.terms.repo}`}
          deleteConfirmDescription={`This permanently deletes ${repo.name} on ${web.label} and every submission recorded against it.`}
        />
      ),
    },
  ];

  return (
    <div {...containerProps}>
      <Table<SubmissionsRepo>
        dataSource={repos}
        rowKey="id"
        columns={pickActiveColumns(columns, activeColumnKeys)}
        rowHoverable={false}
        tableLayout="fixed"
        pagination={{ pageSize: 100, hideOnSinglePage: true }}
        locale={{
          emptyText: (
            <div className="text-center py-12 text-ink-3">
              <div className="font-medium">No student {web.terms.repos} yet</div>
              <div className="text-sm">Publish the {web.terms.repo} to create one per student.</div>
            </div>
          ),
        }}
      />
      <div {...overlayProps} />
    </div>
  );
};

export default SubmissionsTable;

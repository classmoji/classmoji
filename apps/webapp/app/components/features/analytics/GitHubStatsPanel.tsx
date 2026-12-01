import { Button, Tag, Table } from 'antd';
import { ReloadOutlined, ExclamationCircleOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import Anomalies from './Anomalies';
import HeuristicsChips from './HeuristicsChips';
import CommitCount from './CommitCount';
import type { CommitRecord } from './CommitTimeline';
import { useGitWeb } from '~/hooks';

/** The sha of the newest commit in a snapshot's list, by timestamp — same
 * rule the assignment submissions table uses for its Commits column's link
 * (SubmissionsTable.tsx's own `latestCommitSha`). */
function latestCommitSha(commits: CommitRecord[]): string | null {
  let best: { sha: string; t: number } | null = null;
  for (const c of commits) {
    if (typeof c?.sha !== 'string') continue;
    const t = new Date(String(c.ts ?? '')).getTime();
    if (!best || (Number.isFinite(t) && t > best.t)) best = { sha: c.sha, t: Number.isFinite(t) ? t : -1 };
  }
  return best?.sha ?? null;
}

export type ContributorRecord = {
  login: string;
  user_id: string | null;
  commits: number;
  additions: number;
  deletions: number;
};

export type PRSummary = { open: number; merged: number; closed: number };

export type GitHubStatsSnapshot = {
  total_commits: number;
  total_additions: number;
  total_deletions: number;
  first_commit_at: string | null;
  last_commit_at: string | null;
  fetched_at: string;
  stale: boolean;
  error: string | null;
  commits: CommitRecord[];
  contributors: ContributorRecord[];
  languages: Record<string, number>;
  pr_summary: PRSummary;
};

export interface GitHubStatsPanelProps {
  snapshot: GitHubStatsSnapshot | null;
  deadline: string | null;
  onRefresh?: () => void;
  refreshing?: boolean;
  /** Repository.id — accepted for callers that still pass it, unused by
   * this condensed view (no contributor breakdown to link into). */
  repositoryId?: string;
  /** Classroom members eligible to be linked — likewise unused here. */
  students?: unknown[];
  /** Focus percentage (0-100) from quiz focus tracking, forwarded to the
   * heuristics callouts. */
  focusPct?: number | null;
  /** The git repo's own name — builds the Commits cell's link to the latest
   * commit (or the commit list, with no commits yet), same as the
   * assignment submissions table's Commits column. */
  repoName?: string;
}

function formatNumber(n: number): string {
  return n.toLocaleString();
}

const GitHubStatsPanel = ({
  snapshot,
  deadline,
  onRefresh,
  refreshing = false,
  focusPct,
  repoName,
}: GitHubStatsPanelProps) => {
  const web = useGitWeb();

  if (!snapshot) {
    return (
      <div data-testid="github-stats-panel-empty">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-ink-3">No {web.label} snapshot yet.</span>
          <Button
            type="text"
            size="small"
            icon={<ReloadOutlined />}
            onClick={onRefresh}
            disabled={!onRefresh}
            loading={refreshing}
          >
            Refresh
          </Button>
        </div>
      </div>
    );
  }

  const {
    total_commits,
    total_additions,
    total_deletions,
    fetched_at,
    stale,
    error,
    commits,
    contributors,
    pr_summary,
  } = snapshot;

  const commitHref = repoName
    ? (() => {
        const sha = latestCommitSha(commits);
        return sha ? web.commit(repoName, sha) : web.commits(repoName);
      })()
    : null;

  // The numeric snapshot as a real antd Table row — same component, same
  // size prop, as the Grading table's own rows, so the header/row styling
  // (font, padding, borders) matches exactly instead of being hand-copied.
  const statsColumns = [
    {
      title: 'Commits',
      dataIndex: 'commits',
      key: 'commits',
      // Same icon, link and hover tooltip as the Commits column on the
      // assignment submissions table.
      render: (v: number) => (
        <CommitCount
          snapshot={{ total_commits: v, fetched_at }}
          href={commitHref}
          size="lg"
          className="text-sm!"
        />
      ),
    },
    {
      title: 'Lines Added',
      dataIndex: 'additions',
      key: 'additions',
      render: (v: number) => (
        <span className="tabular-nums text-green-600 dark:text-green-400">
          +{formatNumber(v)}
        </span>
      ),
    },
    {
      title: 'Lines Deleted',
      dataIndex: 'deletions',
      key: 'deletions',
      render: (v: number) => (
        <span className="tabular-nums text-red-600 dark:text-red-400">-{formatNumber(v)}</span>
      ),
    },
    {
      title: 'Contributors',
      dataIndex: 'contributorCount',
      key: 'contributorCount',
      render: (v: number) => <span className="tabular-nums">{formatNumber(v)}</span>,
    },
    {
      title: `${web.terms.prShort}s Merged`,
      dataIndex: 'prsMerged',
      key: 'prsMerged',
      render: (v: number) => <span className="tabular-nums">{formatNumber(v)}</span>,
    },
  ];
  const statsRow = [
    {
      key: 'stats',
      commits: total_commits,
      additions: total_additions,
      deletions: total_deletions,
      contributorCount: contributors.length,
      prsMerged: pr_summary.merged,
    },
  ];

  return (
    <div data-testid="github-stats-panel">
      {error && (
        <div
          className="flex items-center gap-1.5 text-xs text-red-600 dark:text-red-400 mb-1.5"
          data-testid="snapshot-error"
        >
          <ExclamationCircleOutlined />
          <span className="truncate">{error}</span>
        </div>
      )}

      {/* Refresh + stale live above the table itself — they're not part of
          the numeric snapshot. */}
      <div className="flex items-center justify-end gap-2 mb-1">
        {stale && (
          <Tag color="warning" className="m-0 leading-4" data-testid="stale-badge">
            Stale
          </Tag>
        )}
        <span className="text-xs text-gray-400 dark:text-gray-500" data-testid="fetched-at">
          Updated {dayjs(fetched_at).fromNow()}
        </span>
        <Button
          type="text"
          size="small"
          icon={<ReloadOutlined />}
          onClick={onRefresh}
          disabled={!onRefresh}
          loading={refreshing}
        >
          Refresh
        </Button>
      </div>

      {/* Same component, same size prop, as the Grading table's own rows —
          not a hand-styled strip — so the header/row look matches exactly.
          analytics-stats-table forces every antd layer transparent so the
          panel's own gray fill behind it shows through, instead of the
          Table's default opaque white. */}
      <Table
        className="analytics-stats-table"
        columns={statsColumns}
        dataSource={statsRow}
        rowKey="key"
        pagination={false}
        size="middle"
        rowHoverable={false}
        data-testid="summary-row"
      />

      {/* Flagged conditions and heuristics as callout lines, not boxed
          chips/tags — Anomalies renders nothing when no flag fires. */}
      <div className="flex flex-col items-start gap-1.5 mt-2">
        <HeuristicsChips
          snapshot={{ commits, contributors, total_additions, total_deletions }}
          focusPct={focusPct ?? null}
        />
        <Anomalies
          snapshot={{ commits, contributors, total_additions, total_deletions }}
          deadline={deadline}
        />
      </div>
    </div>
  );
};

export default GitHubStatsPanel;

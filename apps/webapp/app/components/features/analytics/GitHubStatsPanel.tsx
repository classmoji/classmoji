import { Button, Table } from 'antd';
import { ReloadOutlined, ExclamationCircleOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { Pill } from '@classmoji/ui-components';
import Anomalies from './Anomalies';
import HeuristicsChips from './HeuristicsChips';
import CommitCount from './CommitCount';
import type { CommitRecord } from './CommitTimeline';
import { useGitWeb } from '~/hooks';

/** Keep in sync with SubmissionsTable.tsx's own `latestCommitSha`. */
function latestCommitSha(commits: CommitRecord[]): string | null {
  let best: { sha: string; t: number } | null = null;
  for (const c of commits) {
    if (typeof c?.sha !== 'string') continue;
    const t = new Date(String(c.ts ?? '')).getTime();
    if (!best || (Number.isFinite(t) && t > best.t))
      best = { sha: c.sha, t: Number.isFinite(t) ? t : -1 };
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
  /** Unused in this condensed view; kept for callers that still pass it. */
  repositoryId?: string;
  /** Unused in this condensed view; kept for callers that still pass it. */
  students?: unknown[];
  /** Focus percentage (0-100) from quiz focus tracking. */
  focusPct?: number | null;
  /** Builds the Commits cell's link to the latest commit, or the commit list with none yet. */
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

  const statsColumns = [
    {
      title: 'Commits',
      dataIndex: 'commits',
      key: 'commits',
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
        <span className="tabular-nums text-green-600 dark:text-green-400">+{formatNumber(v)}</span>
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

      <div className="flex items-center justify-end gap-2 mb-1">
        {stale && (
          <Pill hue="amber" data-testid="stale-badge">
            Stale
          </Pill>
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

      {/* analytics-stats-table forces antd's Table layers transparent so the panel's own gray fill shows through. */}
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

      {/* Anomalies renders nothing when no flag fires. */}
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

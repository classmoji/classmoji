import {
  lateCommitRatio,
  isMegaCommit,
  averageCommitQuality,
  busFactor,
  dumpAndRun,
} from '@classmoji/services/flags';
import Callout from './Callout';
import type { CommitRecord } from './CommitTimeline';
import type { ContributorRecord } from './GitHubStatsPanel';

export type AnomalySnapshot = {
  commits: CommitRecord[];
  contributors: ContributorRecord[];
  total_additions: number;
  total_deletions: number;
};

export interface AnomaliesProps {
  snapshot: AnomalySnapshot;
  deadline: string | null;
}

/**
 * True when any of the five flags below would fire — the same rules the
 * <Anomalies> callouts use, without building their JSX. Lets a caller (the
 * Grading table's Repository cell) show a quick "something to review" signal
 * from a snapshot it already has cached, without re-deriving the full list.
 */
export function hasAnomalies(snapshot: AnomalySnapshot, deadline: string | null): boolean {
  const { commits, contributors, total_additions, total_deletions } = snapshot;
  const deadlineDate = deadline ? new Date(deadline) : null;

  if (lateCommitRatio(commits, deadlineDate) > 0.3) return true;
  if (commits.some(c => isMegaCommit(c, total_additions, total_deletions))) return true;
  if (dumpAndRun(commits, deadlineDate)) return true;
  const bus = busFactor(contributors);
  if (bus && bus.share > 0.7) return true;
  if (commits.length > 3 && averageCommitQuality(commits) < 0.3) return true;
  return false;
}

/**
 * Flagged-condition callouts computed from a repo analytics snapshot.
 * Pure client-side — all heuristics are imported from @classmoji/services
 * (which only depends on types). Returns null when no flags fire.
 */
const Anomalies = ({ snapshot, deadline }: AnomaliesProps) => {
  const { commits, contributors, total_additions, total_deletions } = snapshot;
  const deadlineDate = deadline ? new Date(deadline) : null;

  const flags: React.ReactNode[] = [];

  // Late commits
  const lateRatio = lateCommitRatio(commits, deadlineDate);
  if (lateRatio > 0.3) {
    flags.push(
      <Callout key="late" tone="danger" testId="anomaly-late">
        <span className="font-medium">Late commits:</span> {(lateRatio * 100).toFixed(0)}% —
        landed after the deadline
      </Callout>
    );
  }

  // Mega commit (first one we find)
  const mega = commits.find(c => isMegaCommit(c, total_additions, total_deletions));
  if (mega) {
    flags.push(
      <Callout key="mega" tone="warn" testId="anomaly-mega">
        <span className="font-medium">Mega commit:</span> {mega.sha.slice(0, 7)} — over 40% of
        all changes landed in this one commit
      </Callout>
    );
  }

  // Dump and run
  if (dumpAndRun(commits, deadlineDate)) {
    flags.push(
      <Callout key="dump" tone="danger" testId="anomaly-dump">
        <span className="font-medium">Dump-and-run</span> — every commit landed within 24 hours
        of the deadline
      </Callout>
    );
  }

  // Bus factor
  const bus = busFactor(contributors);
  if (bus && bus.share > 0.7) {
    flags.push(
      <Callout key="bus" tone="warn" testId="anomaly-bus">
        <span className="font-medium">Bus factor:</span> {bus.login} authored{' '}
        {(bus.share * 100).toFixed(0)}% of all commits
      </Callout>
    );
  }

  // Weak messages
  if (commits.length > 3) {
    const quality = averageCommitQuality(commits);
    if (quality < 0.3) {
      flags.push(
        <Callout key="weak" tone="neutral" testId="anomaly-weak">
          <span className="font-medium">Weak messages</span> — short or filler commit messages
          {" ('update', 'fix', 'wip')"}
        </Callout>
      );
    }
  }

  if (flags.length === 0) return null;

  return (
    <div className="flex flex-col items-start gap-1.5" data-testid="anomaly-chips">
      {flags}
    </div>
  );
};

export default Anomalies;

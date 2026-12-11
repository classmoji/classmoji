import Callout from './Callout';
import type { CommitRecord } from './CommitTimeline';
import type { ContributorRecord } from './GitHubStatsPanel';

export interface HeuristicsChipsProps {
  snapshot: {
    commits: CommitRecord[];
    contributors: ContributorRecord[];
    total_additions: number;
    total_deletions: number;
  };
  /** Percent focused, 0-100. When null/undefined the focus callout is hidden. */
  focusPct?: number | null;
}

const HeuristicsChips = ({ snapshot, focusPct }: HeuristicsChipsProps) => {
  const { commits } = snapshot;

  // Spread — unique commit days
  const dayset = new Set<string>();
  for (const c of commits) {
    if (c.ts) dayset.add(c.ts.slice(0, 10));
  }
  const uniqueDays = dayset.size;
  const spreadWarn = uniqueDays < 3;

  // Commit quality — average message length (chars)
  const totalLen = commits.reduce((sum, c) => sum + (c.message?.length ?? 0), 0);
  const avgLen = commits.length > 0 ? Math.round(totalLen / commits.length) : 0;
  const qualityWarn = avgLen < 15;

  const showFocus = focusPct != null && Number.isFinite(focusPct);
  const focusWarn = showFocus && (focusPct as number) < 70;

  return (
    <div className="flex flex-col items-start gap-1.5" data-testid="heuristics-chips">
      <Callout tone={spreadWarn ? 'warn' : 'ok'} testId="heuristic-spread">
        <span className="font-medium">Spread:</span> {uniqueDays} day{uniqueDays === 1 ? '' : 's'}{' '}
        — {spreadWarn ? 'concentrated in a few days' : 'steady across the week'}
      </Callout>
      <Callout tone={qualityWarn ? 'warn' : 'ok'} testId="heuristic-quality">
        <span className="font-medium">Commit quality:</span> avg {avgLen} chars/msg —{' '}
        {qualityWarn ? "short messages ('wip', 'fix', etc.)" : 'descriptive messages'}
      </Callout>
      {showFocus && (
        <Callout tone={focusWarn ? 'warn' : 'ok'} testId="heuristic-focus">
          <span className="font-medium">Focus:</span> {Math.round(focusPct as number)}% —{' '}
          {focusWarn ? 'tab switched often' : 'engaged throughout'}
        </Callout>
      )}
    </div>
  );
};

export default HeuristicsChips;

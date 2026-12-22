import { AnimatedNumber, RingChart, StatItem } from '~/components/features/dashboard';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';
import { formatDeadline } from '~/components/features/assignments/formatDeadline';
import { Panel } from '@classmoji/ui-components';
import tokenImage from '~/assets/images/token.png';

/**
 * The student Assignments tab's header row. The left tile is a spotlight on
 * what's due soonest; the other three
 * are plain counts. The classroom's own name already shows in the sidebar's
 * classroom switcher, so it isn't repeated here.
 */
export interface BucketCounts {
  completed: number;
  current: number;
  total: number;
  /** Still-owed assignments due in the next 7 days. */
  dueThisWeek: number;
}

/** The student's own soonest-due, not-yet-done assignment, or none. */
export interface NextDue {
  title: string;
  deadline: string | null;
  /** A repository assignment for a learner with no Github or Gitlab account: the tile says so. */
  needsGitAccount?: boolean;
}

interface ProgressStatsRowProps {
  counts: BucketCounts;
  nextDue: NextDue | null;
  balance: number;
}

const NextDueTile = ({ next }: { next: NextDue | null }) => (
  <Panel className="min-w-0 flex flex-col px-4 sm:px-5 py-4">
    <div className="text-xs font-medium text-ink-3">Next due</div>
    {next ? (
      <div className="mt-1 min-w-0">
        <div className="text-base sm:text-lg font-semibold tracking-tight leading-tight text-ink-0 line-clamp-2">
          {next.title}
        </div>
        <div className="mt-0.5 text-xs text-ink-3">
          {next.deadline ? formatDeadline(next.deadline, 'current') : 'No deadline'}
        </div>
        {next.needsGitAccount && (
          <div className="mt-0.5 text-xs text-ink-2">{NEEDS_GIT_ACCOUNT_MESSAGE}</div>
        )}
      </div>
    ) : (
      <div className="mt-1 text-base sm:text-lg font-semibold text-ink-0">All caught up</div>
    )}
  </Panel>
);

/** The token count with its coin icon right beside the digits, not pushed to the tile's far edge. */
const BalanceTile = ({ balance }: { balance: number }) => (
  <Panel className="min-w-0 flex flex-col px-4 sm:px-5 py-4">
    <div className="text-xs font-medium text-ink-3">Token balance</div>
    <div className="mt-1 flex items-center gap-1.5">
      <span
        className="text-2xl sm:text-3xl font-semibold tracking-tight leading-tight text-ink-0"
        data-testid="stat-value-balance"
      >
        <AnimatedNumber value={balance} />
      </span>
      <img src={tokenImage} alt="token" className="h-5 w-5" />
    </div>
  </Panel>
);

const ProgressStatsRow = ({ counts, nextDue, balance }: ProgressStatsRowProps) => {
  const pct = counts.total === 0 ? 0 : Math.round((counts.completed / counts.total) * 100);
  return (
    <div data-tour="assignments-progress" className="grid grid-cols-2 lg:grid-cols-4 gap-4">
      <NextDueTile next={nextDue} />
      <StatItem
        statKey="completed"
        label="Completed"
        value={pct}
        suffix="%"
        valueColor="#619462"
        subtitle={`${counts.completed} / ${counts.total} complete`}
        accent={<RingChart pct={pct} color="#619462" />}
      />
      <StatItem
        statKey="due-this-week"
        label="Due this week"
        value={counts.dueThisWeek}
        subtitle="in the next 7 days"
      />
      <BalanceTile balance={balance} />
    </div>
  );
};

export default ProgressStatsRow;

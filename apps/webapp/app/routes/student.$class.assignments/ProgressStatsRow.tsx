import { AnimatedNumber, RingChart, StatItem } from '~/components/features/dashboard';
import { formatDeadline } from '~/components/features/assignments/formatDeadline';
import tokenImage from '~/assets/images/token.png';

/**
 * The student Assignments tab's header row. The left tile is a spotlight on
 * what's due soonest (mirroring the dashboard's "Up next"); the other three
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

/** The student's own soonest-due, not-yet-done assignment (studentCoursework.upNext), or none. */
export interface NextDue {
  title: string;
  deadline: string | null;
}

interface ProgressStatsRowProps {
  counts: BucketCounts;
  nextDue: NextDue | null;
  balance: number;
}

const NextDueTile = ({ next }: { next: NextDue | null }) => (
  <div className="min-w-0 flex flex-col rounded-2xl bg-panel ring-1 ring-line px-4 sm:px-5 py-4">
    <div className="text-xs font-medium text-ink-3">Next due</div>
    {next ? (
      <div className="mt-1 min-w-0">
        <div className="text-base sm:text-lg font-semibold tracking-tight leading-tight text-ink-0 line-clamp-2">
          {next.title}
        </div>
        <div className="mt-0.5 text-xs text-ink-3 truncate">
          {next.deadline ? formatDeadline(next.deadline, 'current') : 'No deadline'}
        </div>
      </div>
    ) : (
      <div className="mt-1 text-base sm:text-lg font-semibold text-ink-0">All caught up</div>
    )}
  </div>
);

/** The token count with its coin icon right beside the digits, not pushed to the tile's far edge. */
const BalanceTile = ({ balance }: { balance: number }) => (
  <div className="min-w-0 flex flex-col rounded-2xl bg-panel ring-1 ring-line px-4 sm:px-5 py-4">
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
  </div>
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

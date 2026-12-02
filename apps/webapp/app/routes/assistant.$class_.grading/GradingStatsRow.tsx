import {
  StatItem,
  RingChart,
  type AssignmentHealthRow,
} from '~/components/features/dashboard';

interface GradingProgressItem {
  id?: string;
  title: string;
  progress: number;
  student_deadline: string | Date | null;
  [key: string]: unknown;
}

export interface ClassGradeSummary {
  mean: number;
  median: number;
  meanLetter: string | null;
  medianLetter: string | null;
  studentCount: number;
}

interface GradingStatsRowProps {
  gradingProgress: GradingProgressItem[];
  assignmentHealth: AssignmentHealthRow[];
  classGradeSummary: ClassGradeSummary | null;
  lateSubmissionsPercent: number;
  lateRepoAssignments: number;
}

// Below 4%: on par with the gradebook's own "good" green. Below 8%: the
// dashboard's own in-progress tan. Above that: worth a look.
const accuracyColor = (pct: number) => (pct <= 4 ? '#619462' : pct <= 8 ? '#D4A289' : '#dc2626');

const LETTER_CHIP_CLASS =
  'px-1.5 py-0.5 rounded text-[11px] font-bold bg-green-50 text-green-700 dark:bg-green-950/40 dark:text-green-300';

/** Mean/median course grade, same chip as the gradebook's own Letter column. */
const ClassAveragesCard = ({ summary }: { summary: ClassGradeSummary | null }) => (
  <div className="min-w-0 flex flex-col rounded-2xl bg-panel ring-1 ring-line px-4 sm:px-5 py-4">
    <div className="text-xs font-medium text-ink-3">Class averages</div>
    {summary ? (
      <div className="flex items-start gap-6 mt-1">
        {(
          [
            ['mean', summary.mean, summary.meanLetter],
            ['median', summary.median, summary.medianLetter],
          ] as const
        ).map(([label, value, letter]) => (
          <div key={label} className="min-w-0">
            <div className="flex items-baseline gap-1.5">
              <span className="text-2xl sm:text-3xl font-semibold tracking-tight leading-tight tabular-nums text-ink-0">
                {value.toFixed(1)}
              </span>
              {letter && <span className={LETTER_CHIP_CLASS}>{letter}</span>}
            </div>
            <div className="text-xs text-ink-3 mt-0.5">{label}</div>
          </div>
        ))}
      </div>
    ) : (
      <div className="text-xs text-ink-3 mt-1">No grades yet.</div>
    )}
  </div>
);

/**
 * Four quarter-width stat cards, replacing the old full-width three-tab
 * table (Grading progress / Assignment Health / TA Operations): the owner
 * dashboard's own Grading and Late stat tiles, classroom-wide grade
 * averages, and a regrade rate in the same stat-tile style — the same card
 * chrome as the dashboard's stat row throughout (`StatItem`'s own classes).
 * No breakdown popovers here: the "View all stats" drawer covers that detail
 * for every card.
 */
const GradingStatsRow = ({
  gradingProgress,
  assignmentHealth,
  classGradeSummary,
  lateSubmissionsPercent,
  lateRepoAssignments,
}: GradingStatsRowProps) => {
  const overallPct =
    gradingProgress.length === 0
      ? 0
      : Math.round(
          gradingProgress.reduce((sum, a) => sum + a.progress, 0) / gradingProgress.length
        );

  const overallRegrade = assignmentHealth.length
    ? Math.round(
        (assignmentHealth.reduce((sum, a) => sum + a.regradeRate, 0) / assignmentHealth.length) * 100
      )
    : 0;

  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
      <StatItem
        statKey="grading"
        label="Grading progress"
        value={overallPct}
        suffix="%"
        valueColor="#D4A289"
        accent={<RingChart pct={overallPct} color="#D4A289" />}
      />
      <ClassAveragesCard summary={classGradeSummary} />
      <StatItem
        statKey="late"
        label="Late"
        value={lateSubmissionsPercent}
        suffix="%"
        subtitle={
          lateRepoAssignments
            ? `${lateRepoAssignments} late submission${lateRepoAssignments === 1 ? '' : 's'}`
            : 'no late submissions'
        }
      />
      <StatItem
        statKey="accuracy"
        label="Regrade %"
        value={overallRegrade}
        suffix="%"
        valueColor={accuracyColor(overallRegrade)}
        accent={<RingChart pct={overallRegrade} color={accuracyColor(overallRegrade)} />}
      />
    </div>
  );
};

export default GradingStatsRow;

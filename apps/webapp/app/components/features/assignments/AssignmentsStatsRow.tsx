import { StatItem } from '~/components/features/dashboard';

/**
 * The owner/teacher Assignments tab's header row: four stats about the
 * CLASSROOM'S ASSIGNMENTS THEMSELVES (their lifecycle), never about any one
 * student's submission or grade (that's the Grading tab's job — grading
 * progress, lateness, class averages, regrade rate). The classroom's own
 * name already shows in the sidebar's classroom switcher, so it isn't
 * repeated here (matching the Grading tab's own stats row, which doesn't
 * repeat it either).
 */
export interface AssignmentLifecycleCounts {
  /** Published and currently available to students. */
  open: number;
  /** Published, but not open yet (`release_at` in the future). */
  scheduled: number;
  /** Open assignments whose deadline falls within the next 7 days. */
  dueThisWeek: number;
  /** Closed (past its deadline) but this assignment's own grades are still Hidden. */
  needsGradesReleased: number;
}

const AssignmentsStatsRow = ({ counts }: { counts: AssignmentLifecycleCounts }) => (
  <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
    <StatItem
      statKey="due-this-week"
      label="Due this week"
      value={counts.dueThisWeek}
      subtitle="in the next 7 days"
    />
    <StatItem statKey="open" label="Open" value={counts.open} />
    <StatItem statKey="scheduled" label="Scheduled" value={counts.scheduled} />
    <StatItem
      statKey="needs-grades-released"
      label="Needs grades released"
      value={counts.needsGradesReleased}
    />
  </div>
);

export default AssignmentsStatsRow;

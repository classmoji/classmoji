/**
 * The owner Assignments tab's header card: the classroom-wide counterpart to
 * the student page's ProgressSummaryCard. There is no one person's "percent
 * complete" for a whole classroom, so this shows what's open and what's still
 * scheduled instead of a completion bar.
 */
export interface AssignmentCounts {
  open: number;
  scheduled: number;
}

interface AssignmentsSummaryCardProps {
  classroomTitle: string;
  classroomSubtitle?: string | null;
  counts: AssignmentCounts;
}

const AssignmentsSummaryCard = ({
  classroomTitle,
  classroomSubtitle,
  counts,
}: AssignmentsSummaryCardProps) => {
  const { open, scheduled } = counts;

  return (
    <section
      data-tour="assignments-summary"
      className="rounded-2xl bg-panel ring-1 ring-line p-5 sm:p-6"
    >
      <div className="min-w-0">
        <h2 className="text-lg sm:text-xl font-semibold text-ink-0 tracking-tight truncate">
          {classroomTitle}
        </h2>
        {classroomSubtitle && (
          <p className="text-sm text-ink-3 mt-0.5 truncate">{classroomSubtitle}</p>
        )}
      </div>

      <div className="mt-4 flex items-center gap-x-6 gap-y-1.5 flex-wrap">
        <div className="flex items-baseline gap-1.5">
          <span className="text-2xl sm:text-3xl font-semibold tracking-tight">{open}</span>
          <span className="text-sm text-ink-3">open</span>
        </div>
        <div className="flex items-baseline gap-1.5">
          <span className="text-2xl sm:text-3xl font-semibold tracking-tight">{scheduled}</span>
          <span className="text-sm text-ink-3">scheduled</span>
        </div>
      </div>
    </section>
  );
};

export default AssignmentsSummaryCard;

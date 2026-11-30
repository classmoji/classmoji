import { StatsGradingProgress } from '~/components';
import TAOpsTable, { type TaOpsRow } from '~/components/features/dashboard/TAOpsTable';
import AssignmentHeatmap, {
  type AssignmentHealthRow,
} from '~/components/features/dashboard/AssignmentHeatmap';

interface GradingProgressItem {
  id?: string;
  title: string;
  progress: number;
  student_deadline: string | Date | null;
  [key: string]: unknown;
}

interface GradingWidgetsRowProps {
  /** The owner dashboard's own Grading progress / Assignment Health / TA
   * Operations data, read the same way. */
  gradingProgress: GradingProgressItem[];
  assignmentHealth: AssignmentHealthRow[];
  /** TA Operations rows, each carrying this classroom's grading-queue
   * progress for that TA (merged in by the loader). */
  taOpsRows: TaOpsRow[];
}

const Widget = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="rounded-2xl bg-panel ring-1 ring-line p-4 sm:p-5 min-h-[240px]">
    <h2 className="text-sm font-semibold text-ink-1 mb-4">{title}</h2>
    {children}
  </section>
);

/**
 * Three of the owner dashboard's own cards: Grading progress and Assignment
 * Health side by side, then TA Operations (with this classroom's per-TA
 * grading progress added in, as its leftmost column) full width below.
 */
const GradingWidgetsRow = ({
  gradingProgress,
  assignmentHealth,
  taOpsRows,
}: GradingWidgetsRowProps) => (
  <div className="flex flex-col gap-4">
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <Widget title="Grading progress">
        <StatsGradingProgress gradingProgress={gradingProgress} bare />
      </Widget>
      <Widget title="Assignment Health">
        <AssignmentHeatmap rows={assignmentHealth} bare />
      </Widget>
    </div>
    <Widget title="TA Operations">
      <TAOpsTable rows={taOpsRows} bare showProgress />
    </Widget>
  </div>
);

export default GradingWidgetsRow;

import { useState } from 'react';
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

type TabKey = 'grading' | 'health' | 'ta';

const TABS: { key: TabKey; label: string }[] = [
  { key: 'grading', label: 'Grading progress' },
  { key: 'health', label: 'Assignment health' },
  { key: 'ta', label: 'TA operations' },
];

/**
 * One full-width card, three tabs: the owner dashboard's own Grading
 * progress, Assignment Health, and TA Operations (with this classroom's
 * per-TA grading progress merged in).
 */
const GradingWidgetsRow = ({
  gradingProgress,
  assignmentHealth,
  taOpsRows,
}: GradingWidgetsRowProps) => {
  const [active, setActive] = useState<TabKey>('grading');

  return (
    <div className="flex flex-col">
      <div className="flex -mb-px relative">
        {TABS.map((tab, idx) => {
          const isActive = tab.key === active;
          const baseZ = TABS.length - idx;
          const zStyle = { zIndex: isActive ? 10 : baseZ };
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => setActive(tab.key)}
              style={
                isActive
                  ? { ...zStyle, color: 'var(--accent)', borderTopColor: 'var(--accent)' }
                  : zStyle
              }
              className={`relative px-4 py-2 text-sm font-medium rounded-t-[15px] border whitespace-nowrap transition-colors ${
                idx > 0 ? '-ml-2' : ''
              } ${
                isActive
                  ? 'bg-panel border-line border-b-transparent'
                  : 'bg-nav-hover text-ink-3 border-line hover:text-gray-800 dark:hover:text-gray-200'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <section className="rounded-2xl rounded-tl-none bg-panel ring-1 ring-line p-4 sm:p-5 min-h-[240px] flex flex-col">
        {active === 'grading' ? (
          <StatsGradingProgress gradingProgress={gradingProgress} bare />
        ) : active === 'health' ? (
          <AssignmentHeatmap rows={assignmentHealth} bare />
        ) : (
          <TAOpsTable rows={taOpsRows} bare showProgress />
        )}
      </section>
    </div>
  );
};

export default GradingWidgetsRow;

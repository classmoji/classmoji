import { useEffect, useRef, useState } from 'react';
import { Popover } from 'antd';
import { IconRefresh } from '@tabler/icons-react';
import dayjs from 'dayjs';
import {
  StatItem,
  RingChart,
  type AssignmentHealthRow,
  type TaOpsRow,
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
  taOpsRows: TaOpsRow[];
  classGradeSummary: ClassGradeSummary | null;
  lateSubmissionsPercent: number;
  lateRepoAssignments: number;
}

// Below 4%: on par with the gradebook's own "good" green. Below 8%: the
// dashboard's own in-progress tan. Above that: worth a look.
const accuracyColor = (pct: number) => (pct <= 4 ? '#619462' : pct <= 8 ? '#D4A289' : '#dc2626');

interface BreakdownRow {
  key: string;
  name: string;
  meta?: string;
  pct: number;
  color: string;
}

const BreakdownRowView = ({ row }: { row: BreakdownRow }) => (
  <div className="flex items-center justify-between gap-3">
    <div className="min-w-0">
      <div className="text-sm text-ink-0 truncate">{row.name}</div>
      {row.meta && <div className="text-xs text-ink-3">{row.meta}</div>}
    </div>
    <div className="flex items-center gap-2 shrink-0">
      <div className="w-16 h-1.5 rounded-full bg-nav-hover overflow-hidden">
        <div
          className="h-full rounded-full"
          style={{ width: `${Math.min(100, row.pct)}%`, backgroundColor: row.color }}
        />
      </div>
      <span className="text-xs font-medium text-ink-2 tabular-nums w-9 text-right">{row.pct}%</span>
    </div>
  </div>
);

interface BreakdownMode {
  key: string;
  label: string;
  rows: BreakdownRow[];
}

/**
 * "See breakdown": the dashboard's own stat tile, with a click popover below
 * it holding a toggle between two scrollable row lists — reused for the
 * Grading progress card's assignment/grader split and the Grading accuracy
 * card's regrade/overturn split.
 */
const BreakdownPopover = ({ triggerLabel, modes }: { triggerLabel: string; modes: BreakdownMode[] }) => {
  const [modeIndex, setModeIndex] = useState(0);
  const mode = modes[modeIndex];
  const listRef = useRef<HTMLDivElement>(null);

  // Rows are sorted oldest/earliest first (see callers): scrolling to the
  // bottom by default surfaces the most recent ones without the person
  // having to scroll themselves.
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [mode]);

  return (
    <Popover
      trigger="click"
      placement="bottomLeft"
      content={
        <div className="w-60">
          {modes.length > 1 && (
            <button
              type="button"
              onClick={() => setModeIndex((modeIndex + 1) % modes.length)}
              title="Switch breakdown"
              className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-ink-4 hover:text-ink-2 mb-3"
            >
              {mode.label}
              <IconRefresh size={12} />
            </button>
          )}
          <div ref={listRef} className="flex flex-col gap-3 max-h-44 overflow-y-auto pr-1">
            {mode.rows.length === 0 ? (
              <div className="text-xs text-ink-3">Nothing yet.</div>
            ) : (
              mode.rows.map(row => <BreakdownRowView key={row.key} row={row} />)
            )}
          </div>
        </div>
      }
    >
      <button
        type="button"
        className="mt-1 text-xs font-medium text-ink-1 hover:underline underline-offset-2 cursor-pointer"
      >
        {triggerLabel}
      </button>
    </Popover>
  );
};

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
 * averages, and a regrade rate in the same stat-tile style (its breakdown
 * popover still covers overturn rate by grader) — the same card chrome as
 * the dashboard's stat row throughout (`StatItem`'s own classes).
 */
const GradingStatsRow = ({
  gradingProgress,
  assignmentHealth,
  taOpsRows,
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

  const statusFor = (pct: number) => (pct >= 100 ? 'Done' : pct > 0 ? 'In progress' : 'Not started');

  // Earliest student deadline first, same ordering as the old Grading
  // progress tab, so the popover's default scroll-to-bottom surfaces the
  // most recently due assignments.
  const byAssignmentRows: BreakdownRow[] = [...gradingProgress]
    .sort((a, b) => {
      if (!a.student_deadline && !b.student_deadline) return 0;
      if (!a.student_deadline) return 1;
      if (!b.student_deadline) return -1;
      return dayjs(a.student_deadline).valueOf() - dayjs(b.student_deadline).valueOf();
    })
    .map(a => {
      const pct = Math.round(a.progress);
      return {
        key: a.id ?? a.title,
        name: a.title,
        meta: statusFor(pct),
        pct,
        color: pct >= 100 ? '#619462' : '#D4A289',
      };
    });

  const byGraderRows: BreakdownRow[] = taOpsRows
    .filter(t => t.progress != null)
    .map(t => {
      const pct = Math.round(t.progress ?? 0);
      return {
        key: t.taId,
        name: t.name || t.login,
        meta: statusFor(pct),
        pct,
        color: pct >= 100 ? '#619462' : '#D4A289',
      };
    });

  const overallRegrade = assignmentHealth.length
    ? Math.round(
        (assignmentHealth.reduce((sum, a) => sum + a.regradeRate, 0) / assignmentHealth.length) * 100
      )
    : 0;
  const regradeRows: BreakdownRow[] = assignmentHealth.map(a => {
    const pct = Math.round(a.regradeRate * 100);
    return { key: a.assignmentId, name: a.title, pct, color: accuracyColor(pct) };
  });
  const overturnRows: BreakdownRow[] = taOpsRows
    .filter(t => t.overturnRate !== null)
    .map(t => {
      const pct = Math.round((t.overturnRate ?? 0) * 100);
      return { key: t.taId, name: t.name || t.login, pct, color: accuracyColor(pct) };
    });

  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
      <StatItem
        statKey="grading"
        label="Grading progress"
        value={overallPct}
        suffix="%"
        valueColor="#D4A289"
        accent={<RingChart pct={overallPct} color="#D4A289" />}
        footer={
          <BreakdownPopover
            triggerLabel="See breakdown"
            modes={[
              { key: 'assignment', label: 'By assignment', rows: byAssignmentRows },
              { key: 'grader', label: 'By grader', rows: byGraderRows },
            ]}
          />
        }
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
        footer={
          <BreakdownPopover
            triggerLabel="See breakdown"
            modes={[
              { key: 'regrade', label: 'By assignment', rows: regradeRows },
              { key: 'overturn', label: 'By grader', rows: overturnRows },
            ]}
          />
        }
      />
    </div>
  );
};

export default GradingStatsRow;

import dayjs from 'dayjs';

interface GradingProgressItem {
  id?: string;
  title: string;
  progress: number;
  student_deadline: string | Date | null;
  [key: string]: unknown;
}

interface StatsGradingProgressProps {
  gradingProgress: GradingProgressItem[];
  bare?: boolean;
}

const statusForPct = (pct: number) => {
  if (pct >= 100) {
    return {
      label: 'Done',
      className: 'bg-[#619462]/15 text-[#3f6a40] dark:bg-[#619462]/20 dark:text-[#9BC39C]',
    };
  }
  if (pct > 0) {
    return {
      label: 'In progress',
      className: 'bg-[#D4A289]/15 text-[#8a5b3a] dark:bg-[#D4A289]/20 dark:text-[#E8C4AC]',
    };
  }
  return {
    label: 'Not started',
    className: 'bg-stone-100 text-gray-600 dark:bg-neutral-800 dark:text-gray-300',
  };
};

const StatsGradingProgress = ({ gradingProgress, bare = false }: StatsGradingProgressProps) => {
  // Earliest student deadline first — every row here passed the filter
  // above, so each one's deadline is set; same ordering Assignment Health
  // uses, so the two widgets line up.
  const rows = gradingProgress
    .filter(a => a.student_deadline && dayjs().isAfter(dayjs(a.student_deadline)))
    .sort((a, b) => dayjs(a.student_deadline).valueOf() - dayjs(b.student_deadline).valueOf());

  // Across every assignment, not just the past-deadline ones below — the
  // same classroom-wide number the owner dashboard's own Grading stat tile
  // shows, in its same brownish accent color.
  const overallPct =
    gradingProgress.length === 0
      ? null
      : Math.round(
          gradingProgress.reduce((sum, a) => sum + a.progress, 0) / gradingProgress.length
        );

  const mainContent =
    rows.length === 0 ? (
      <p className="text-sm text-ink-3">No past-deadline assignments yet.</p>
    ) : (
      <>
        <div className="grid grid-cols-[minmax(0,0.6fr)_minmax(0,2fr)_6rem] gap-4 text-xs font-semibold tracking-[0.08em] uppercase text-ink-4 pb-2 border-b border-line">
          <span>Assignment</span>
          <span>Progress</span>
          <span className="text-right">Status</span>
        </div>
        <ul className="divide-y divide-line">
          {rows.slice(0, 5).map(a => {
            const pct = Math.round(a.progress);
            const status = statusForPct(pct);
            return (
              <li
                key={a.id ?? a.title}
                className="grid grid-cols-[minmax(0,0.6fr)_minmax(0,2fr)_6rem] gap-4 items-center py-2"
              >
                <span className="text-sm text-ink-1 truncate">{a.title}</span>
                <div className="flex items-center gap-3">
                  <div className="flex-1 h-1.5 rounded-full bg-nav-hover overflow-hidden">
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${pct}%`,
                        backgroundColor: pct >= 100 ? '#619462' : '#D4A289',
                      }}
                    />
                  </div>
                  <span className="text-xs font-medium text-gray-600 dark:text-gray-300 tabular-nums min-w-[36px] text-right">
                    {pct}%
                  </span>
                </div>
                <span
                  className={`justify-self-end inline-flex w-24 items-center justify-center text-xs font-semibold px-2 py-0.5 rounded-full ${status.className}`}
                >
                  {status.label}
                </span>
              </li>
            );
          })}
        </ul>
      </>
    );

  // Pinned to the bottom of the widget — not just the last table row — so
  // short tables (or the empty state) still leave it a clear step below the
  // assignment list instead of hugging it.
  const overallBlock = overallPct !== null && (
    <div className="grid grid-cols-[minmax(0,0.6fr)_minmax(0,2fr)_6rem] gap-4 items-center pt-4 mt-4 border-t border-line">
      <span className="text-sm font-semibold text-ink-1">Overall</span>
      <div className="flex items-center gap-3">
        <div className="flex-1 h-1.5 rounded-full bg-nav-hover overflow-hidden">
          <div
            className="h-full rounded-full"
            style={{ width: `${overallPct}%`, backgroundColor: '#D4A289' }}
          />
        </div>
        <span className="text-xs font-medium text-gray-600 dark:text-gray-300 tabular-nums min-w-[36px] text-right">
          {overallPct}%
        </span>
      </div>
      <span
        className={`justify-self-end inline-flex w-24 items-center justify-center text-xs font-semibold px-2 py-0.5 rounded-full ${statusForPct(overallPct).className}`}
      >
        {statusForPct(overallPct).label}
      </span>
    </div>
  );

  const body = (
    // px-2 pt-2 matches Assignment Health / TA Operations' own antd table
    // cell inset (their header/first row sit 8px further in than a flush
    // edge), so the three tabs' tables all read at the same outer padding.
    <div className="flex flex-col flex-1 min-h-0 px-2 pt-2">
      {!bare && <h3 className="text-base font-semibold text-ink-0 mb-4">Grading progress</h3>}
      <div className="flex-1">{mainContent}</div>
      {overallBlock}
    </div>
  );

  if (bare) return body;

  return (
    <section className="rounded-2xl bg-panel ring-1 ring-line p-5 sm:p-6 h-full flex flex-col">
      {body}
    </section>
  );
};

export default StatsGradingProgress;

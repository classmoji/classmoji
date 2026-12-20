import { CATEGORICAL_TINT_CLASS, Panel, categoricalHueAt } from '@classmoji/ui-components';

interface GradingLeaderboardItem {
  id: string;
  login: string | null;
  name: string | null;
  progress: number;
  gradedCount?: number;
  gradedThisWeek?: number;
}

interface TAGradingLeaderboardProps {
  progress: GradingLeaderboardItem[];
  bare?: boolean;
}

const initialsFor = (name: string | null, login: string | null) => {
  const base = (name || login || '?').trim();
  const parts = base.split(/\s+/);
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
};

const avatarTintFor = (i: number) => CATEGORICAL_TINT_CLASS[categoricalHueAt(i)];

const TAGradingLeaderboard = ({ progress, bare = false }: TAGradingLeaderboardProps) => {
  const sorted = [...progress].sort((a, b) => {
    const aCount = a.gradedCount ?? a.progress;
    const bCount = b.gradedCount ?? b.progress;
    return bCount - aCount;
  });

  const body = (
    <>
      {!bare && <h3 className="text-base font-semibold text-ink-0 mb-4">TA grading</h3>}
      {sorted.length === 0 ? (
        <p className="text-sm text-ink-3">No TAs assigned yet.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {sorted.map((item, i) => {
            const total = item.gradedCount ?? Math.round(item.progress);
            const thisWeek = item.gradedThisWeek;
            return (
              <li key={item.id} className="flex items-center gap-3">
                <span
                  className={`inline-flex items-center justify-center w-9 h-9 rounded-lg shrink-0 text-xs font-semibold ${avatarTintFor(i)}`}
                >
                  {initialsFor(item.name, item.login)}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-ink-0 truncate">
                    {item.name || item.login}
                  </div>
                  {thisWeek !== undefined && (
                    <div className="text-xs text-ink-3">{thisWeek} graded this week</div>
                  )}
                </div>
                <div className="shrink-0 text-right">
                  <div className="text-lg font-semibold text-ink-0 tabular-nums leading-none">
                    {total}
                  </div>
                  <div className="text-xs uppercase tracking-[0.08em] text-ink-4 mt-0.5">
                    {item.gradedCount !== undefined ? 'total' : '%'}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );

  if (bare) return body;

  return (
    <Panel as="section" className="p-5 sm:p-6 h-full">
      {body}
    </Panel>
  );
};

export default TAGradingLeaderboard;

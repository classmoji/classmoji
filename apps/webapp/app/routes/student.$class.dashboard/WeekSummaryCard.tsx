import dayjs from 'dayjs';
import { Link } from 'react-router';
import type { StudentCourseworkRow } from '@classmoji/services';
import { useHydrated } from '~/hooks/useHydrated';
import { generateWeekSummary, type RecentlyGradedItem } from './weekSummary';
import type { WeekEvent } from './WeeklyCalendarCard';
import { viewLinkClass } from './dashboardPanels';

/**
 * "This week in {class}" — the generated paragraph above the daybook spine.
 * Mockup: `.today-summary` in dash-iter-2 (no card background, aligned to the
 * spine's content column, not the date rail — hence the fixed left margin
 * matching DaybookSpine's `3.5rem` date column + `1rem` gap).
 */
interface WeekSummaryCardProps {
  coursework: StudentCourseworkRow[];
  recentlyGraded: RecentlyGradedItem[];
  calendarEvents: WeekEvent[];
  classroomName: string;
  /** The server's "today", `YYYY-MM-DD`; only the first-render frame. */
  serverToday: string;
}

const WeekSummaryCard = ({
  coursework,
  recentlyGraded,
  calendarEvents,
  classroomName,
  serverToday,
}: WeekSummaryCardProps) => {
  // Same hydration-safety reasoning as DaybookSpine: which clause wins (today
  // vs. tomorrow's lecture, say) depends on the time zone, and the server
  // renders in UTC. Both the server render and the first client render use
  // the server's own frame; only after hydration does it recompute with the
  // browser's real "now".
  const hydrated = useHydrated();
  const now = hydrated ? dayjs() : dayjs(serverToday);
  const { clauses } = generateWeekSummary(coursework, recentlyGraded, calendarEvents, now);

  return (
    <div className="ml-[4.5rem] max-w-[85%]">
      <p className="text-xs font-semibold tracking-[0.04em] text-ink-3 uppercase mb-2">
        This week in {classroomName}
      </p>
      <p className="text-[1.0625rem] leading-[1.65] text-ink-1">
        {clauses.length === 0
          ? 'Nothing new to flag this week.'
          : clauses.map((clause, idx) => (
              <span key={idx}>
                {clause.segments.map((segment, segIdx) =>
                  segment.emphasis ? (
                    <strong key={segIdx} className="font-bold text-ink-0">
                      {segment.text}
                    </strong>
                  ) : (
                    <span key={segIdx}>{segment.text}</span>
                  )
                )}
                {clause.chip && (
                  <Link
                    to={clause.chip.href}
                    className={`${viewLinkClass} relative -top-0.5 mx-1 inline-flex`}
                  >
                    {clause.chip.label}
                  </Link>
                )}{' '}
              </span>
            ))}
      </p>
    </div>
  );
};

export default WeekSummaryCard;

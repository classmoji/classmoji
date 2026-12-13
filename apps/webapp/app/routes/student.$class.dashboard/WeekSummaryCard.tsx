import dayjs from 'dayjs';
import { Link } from 'react-router';
import { Panel } from '@classmoji/ui-components';
import type { StudentCourseworkRow } from '@classmoji/services';
import { useHydrated } from '~/hooks/useHydrated';
import { generateWeekSummary, type RecentlyGradedItem } from './weekSummary';
import type { WeekEvent } from './WeeklyCalendarCard';

/**
 * The generated paragraph directly beneath the page's own "This Week in
 * {class}" title (no eyebrow of its own here — the title already says it).
 * Its own elevated Panel, full width — the mockup's borderless `.today-summary`
 * aligned under the spine's content column read as a stray, unindented
 * left margin against the title above it once there was no card to anchor it.
 */
interface WeekSummaryCardProps {
  coursework: StudentCourseworkRow[];
  recentlyGraded: RecentlyGradedItem[];
  calendarEvents: WeekEvent[];
  /** The server's "today", `YYYY-MM-DD`; only the first-render frame. */
  serverToday: string;
}

const WeekSummaryCard = ({
  coursework,
  recentlyGraded,
  calendarEvents,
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
    <Panel elevated padding="2rem 2.25rem" className="w-[90%]">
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
                {/* The secondary (`.btn`/`.btn-sm`, no variant class) button
                    look, applied directly to a Link rather than the real
                    Button component — a Button only ever renders a <button>,
                    and this chip has to keep navigating. Same idiom
                    RowActionButton/TableActionButtons use for a Popconfirm's
                    own buttons (`className: 'btn btn-sm ...'`). */}
                {clause.chip && (
                  <Link to={clause.chip.href} className="btn btn-sm align-middle mx-1">
                    {clause.chip.label}
                  </Link>
                )}{' '}
              </span>
            ))}
      </p>
    </Panel>
  );
};

export default WeekSummaryCard;

import dayjs, { type Dayjs } from 'dayjs';
import { Link } from 'react-router';
import { Panel } from '@classmoji/ui-components';
import { useHydrated } from '~/hooks/useHydrated';
import { preHydrationNow } from './week';
import type { WeekSummaryResult } from './weekSummary';
import WeeklyCalendarCard, { type WeekEvent } from './WeeklyCalendarCard';

/**
 * The generated paragraph directly beneath the page's own "This Week in
 * {class}" title (no eyebrow of its own here — the title already says it),
 * with the horizontal week strip folded back in underneath — one elevated
 * Panel, full width, a horizontal divider between the two instead of two
 * separate cards.
 *
 * Shared across every role's dashboard: this component owns only the
 * calendar strip and the hydration-safe "now" the narrative is anchored to.
 * *Which* sentences appear is entirely up to `generateSummary`, each role's
 * own clause generator (`weekSummary.ts` for students, `assistantWeekSummary.ts`,
 * `staffWeekSummary.ts`) closing over its own already-fetched data.
 */
interface WeekSummaryCardProps {
  calendarEvents: WeekEvent[];
  /** The server's week start as `YYYY-MM-DD`; only the first-render frame. */
  weekStart: string;
  /** The server's "today", `YYYY-MM-DD`; only the first-render frame. */
  serverToday: string;
  generateSummary: (now: Dayjs) => WeekSummaryResult;
}

const WeekSummaryCard = ({
  calendarEvents,
  weekStart,
  serverToday,
  generateSummary,
}: WeekSummaryCardProps) => {
  // Same hydration-safety reasoning as DaybookSpine: which clause wins (today
  // vs. tomorrow's lecture, say) depends on the time zone, and the server and
  // the browser are rarely in the same one. Both the server render and the
  // first client render anchor to the server's date AND read every instant in
  // UTC (`preHydrationNow`), so they phrase the same days; only after
  // hydration does it recompute with the browser's real "now", in its zone.
  const hydrated = useHydrated();
  const now = hydrated ? dayjs() : preHydrationNow(serverToday);
  const { clauses } = generateSummary(now);

  return (
    <Panel elevated className="w-full px-4 sm:px-9 pt-5 sm:pt-3 pb-5">
      {/* Narrow viewports skip the day strip (and its divider) entirely and
          open directly with the generated paragraph below — there's no room
          to lay out seven day columns, and the paragraph alone already says
          what's coming up this week. */}
      <div className="hidden sm:block">
        <WeeklyCalendarCard events={calendarEvents} weekStart={weekStart} />
        <div className="border-t border-line mt-3 mb-5" />
      </div>
      {/* Full width below `sm` — there's no week strip to measure against and
          the panel's own narrower side padding already keeps it readable;
          the 90% cap comes back once the strip does. */}
      <p className="sm:max-w-[90%] text-[1.0625rem] leading-[1.65] text-ink-1">
        {clauses.length === 0
          ? 'Nothing new to report this week — enjoy the breather! 🏝️'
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
                  <Link
                    to={clause.chip.href}
                    className="btn btn-sm align-middle mx-1 -translate-y-[2px]"
                  >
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

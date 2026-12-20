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
      {clauses.length === 0 ? (
        <p className="text-sm leading-[1.65] text-ink-1">
          Nothing new to report this week — enjoy the breather! 🏝️
        </p>
      ) : (
        // One line per sentence, its action right beside it, so two actions
        // never end up strung along the same line of text.
        <ul className="flex flex-col gap-1.5">
          {clauses.map((clause, idx) => (
            <li
              key={idx}
              className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm leading-[1.65] text-ink-1"
            >
              <span>
                {clause.segments.map((segment, segIdx) =>
                  segment.emphasis ? (
                    <strong key={segIdx} className="font-semibold text-ink-0">
                      {segment.text}
                    </strong>
                  ) : (
                    <span key={segIdx}>{segment.text}</span>
                  )
                )}
              </span>
              {/* The secondary (`.btn`/`.btn-sm`, no variant class) button
                  look, applied directly to a Link rather than the real
                  Button component — a Button only ever renders a <button>,
                  and this chip has to keep navigating. Same idiom
                  RowActionButton/TableActionButtons use for a Popconfirm's
                  own buttons (`className: 'btn btn-sm ...'`). A step smaller
                  than `btn-sm` so it sits inside the line of text. */}
              {clause.chip && (
                <Link to={clause.chip.href} className="btn btn-sm min-h-6! px-2! py-0! text-xs!">
                  {clause.chip.label}
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
};

export default WeekSummaryCard;

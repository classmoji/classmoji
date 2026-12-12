import { Link } from 'react-router';
import dayjs from 'dayjs';
import {
  IconAlarm,
  IconClipboardCheck,
  IconListCheck,
  IconPresentation,
} from '@tabler/icons-react';
import { useHydrated } from '~/hooks/useHydrated';
import { Panel } from '@classmoji/ui-components';
import type { CalendarEventWithLinks } from '~/components/features/calendar/types';
import { groupByDay, startOfWeek } from './week';

/**
 * The card needs four fields, and it needs id/title to be PRESENT — the
 * dashboard loader maps them through String(...) and the card keys its rows on
 * id. So it picks the fields whose shape has to agree with the shared calendar
 * type and keeps its own, stricter, contract for the rest. event_type stays
 * nullable because the loader passes a missing type through as null rather
 * than inventing one.
 */
export type WeekEvent = Pick<CalendarEventWithLinks, 'start_time' | 'is_deadline'> & {
  id: string;
  title: string;
  event_type?: string | null;
};

/** An assignment/module becoming available this week — the week-strip's "out" icon. */
export interface WeekOpening {
  opensAt: string | Date;
}

interface WeeklyCalendarCardProps {
  events: WeekEvent[];
  openings: WeekOpening[];
  /** The server's week start as `YYYY-MM-DD`; only the first-render frame. */
  weekStart: string;
  classSlug: string;
}

const MEETING_TYPES = new Set(['LECTURE', 'LAB', 'SECTION']);

const DAY_LABELS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

interface DayIcons {
  meeting: boolean;
  assess: boolean;
  out: boolean;
  due: boolean;
}

const EMPTY_GRID: WeekEvent[][] = Array.from({ length: 7 }, () => []);
const EMPTY_OPENINGS_GRID: { start_time: string | Date }[][] = Array.from({ length: 7 }, () => []);
const EMPTY_ICONS: DayIcons = { meeting: false, assess: false, out: false, due: false };

/**
 * One icon per day per kind, fixed display order (meeting, assess, out, due) —
 * matching the mockup's week-strip exactly. A day shows no titles or times,
 * only presence; the full Calendar page (linked below) is where those live.
 * Colors reuse the app's existing per-event-type hue classes
 * (`~/components/features/calendar/utils`'s EVENT_TYPE_HUE) rather than the
 * mockup's own one-off hex values, so this strip stays visually consistent
 * with the Calendar page it links to; "out" has no calendar-event hue of its
 * own (it's not a CalendarEvent at all), so it reuses the real `--accent`
 * token already used for the "today" circle just above it.
 */
const ICON_KINDS: {
  key: keyof DayIcons;
  Icon: typeof IconPresentation;
  className: string;
}[] = [
  { key: 'meeting', Icon: IconPresentation, className: 'event-ink-indigo' },
  { key: 'assess', Icon: IconClipboardCheck, className: 'event-ink-honey' },
  { key: 'out', Icon: IconListCheck, className: 'text-[var(--accent)]' },
  { key: 'due', Icon: IconAlarm, className: 'event-ink-rose' },
];

const WeeklyCalendarCard = ({
  events,
  openings,
  weekStart,
  classSlug,
}: WeeklyCalendarCardProps) => {
  // Same reasoning as before this rework: the week, "today" and each event's
  // day all depend on the time zone, and the server renders in UTC. So the
  // server render and the first client render (hydration) both show the
  // server's week with no icons and no today circle, and only once hydrated
  // does the card switch to the browser's own week — computing local values on
  // the first render instead would mismatch the server's markup (React error
  // #418).
  const hydrated = useHydrated();
  const start = hydrated ? startOfWeek() : dayjs(weekStart);
  const today = hydrated ? dayjs().startOf('day') : null;
  const eventGrid = hydrated ? groupByDay(events, start) : EMPTY_GRID;
  const openingGrid = hydrated
    ? groupByDay(
        openings.map(o => ({ start_time: o.opensAt })),
        start
      )
    : EMPTY_OPENINGS_GRID;

  const iconsFor = (idx: number): DayIcons =>
    hydrated
      ? {
          meeting: eventGrid[idx].some(e => !!e.event_type && MEETING_TYPES.has(e.event_type)),
          assess: eventGrid[idx].some(e => e.event_type === 'ASSESSMENT'),
          due: eventGrid[idx].some(e => e.is_deadline),
          out: openingGrid[idx].length > 0,
        }
      : EMPTY_ICONS;

  return (
    <Panel as="section" padding="0.5rem 0.75rem 0.1rem">
      <div className="flex">
        {DAY_LABELS.map((label, idx) => {
          const day = start.add(idx, 'day');
          const isTodayDate = today ? day.isSame(today, 'day') : false;
          const icons = iconsFor(idx);

          return (
            <div
              key={idx}
              className="flex-1 flex flex-col items-center gap-1.5 px-1 py-1.5 min-w-0"
            >
              <span
                className={`text-[0.625rem] uppercase tracking-[0.03em] ${
                  isTodayDate ? 'text-ink-3' : 'text-ink-4'
                }`}
              >
                {label}
              </span>
              <span
                className={`flex items-center justify-center w-[26px] h-[26px] rounded-full text-xs font-bold tabular-nums ${
                  isTodayDate ? 'text-white' : 'text-ink-1'
                }`}
                style={isTodayDate ? { backgroundColor: 'var(--accent)' } : undefined}
              >
                {day.date()}
              </span>
              <span className="flex gap-[3px] h-[14px] items-center mt-0.5">
                {ICON_KINDS.filter(({ key }) => icons[key]).map(({ key, Icon, className }) => (
                  <Icon key={key} className={`size-3.5 shrink-0 ${className}`} strokeWidth={2.25} />
                ))}
              </span>
            </div>
          );
        })}
      </div>

      <div className="flex justify-end pt-1 pb-0.5">
        <Link
          to={`/student/${classSlug}/calendar`}
          data-tour="dashboard-view-calendar"
          className="text-xs text-ink-3 hover:text-ink-1"
        >
          View calendar
        </Link>
      </div>
    </Panel>
  );
};

export default WeeklyCalendarCard;

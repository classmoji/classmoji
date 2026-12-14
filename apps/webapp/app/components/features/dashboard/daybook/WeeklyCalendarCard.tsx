import dayjs from 'dayjs';
import { IconAlarm, IconClipboardCheck, IconListCheck } from '@tabler/icons-react';
import { useHydrated } from '~/hooks/useHydrated';
import type { CalendarEventWithLinks } from '~/components/features/calendar/types';
import { groupByDay, startOfWeek } from './week';
import { MEETING_META } from './meetingMeta';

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
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

interface DayIcons {
  /** Every distinct meeting type the day has (a Lecture and a Lab can share a day), in MEETING_META's fixed order. */
  meetingTypes: string[];
  assess: boolean;
  out: boolean;
  due: boolean;
}

const EMPTY_GRID: WeekEvent[][] = Array.from({ length: 7 }, () => []);
const EMPTY_OPENINGS_GRID: { start_time: string | Date }[][] = Array.from({ length: 7 }, () => []);
const EMPTY_ICONS: DayIcons = { meetingTypes: [], assess: false, out: false, due: false };

/**
 * One icon per day per kind, fixed display order (meeting(s), assess, out,
 * due) — matching the mockup's week-strip exactly, extended to show every
 * meeting type the day has rather than collapsing them into one. A day shows
 * no titles or times, only presence; the full Calendar page (linked below) is
 * where those live. Each icon sits inside a tight circle filled with that same
 * hue's pill background (`event-bg-<hue>`/`pill-<hue>` read the same
 * `--<hue>-bg` var), so a day's icons read like a row of small pills. The
 * meeting icons read their hue and icon from `MEETING_META`, the same map
 * `DaybookSpine`'s meeting cards use, so a Lab day shows the same teal/flask
 * treatment here. The other kinds reuse the app's existing per-event-type hue
 * classes (`~/components/features/calendar/utils`'s EVENT_TYPE_HUE) rather
 * than the mockup's own one-off hex values, so this strip stays visually
 * consistent with the Calendar page it links to; "out" has no calendar-event
 * hue of its own (it's not a CalendarEvent at all), so it reuses the real
 * `--accent`/`--accent-soft` tokens already used for the "today" highlight
 * just above it.
 */
const ICON_KINDS: {
  key: Exclude<keyof DayIcons, 'meetingTypes'>;
  Icon: typeof IconAlarm;
  ink: string;
  bg: string;
}[] = [
  { key: 'assess', Icon: IconClipboardCheck, ink: 'event-ink-honey', bg: 'event-bg-honey' },
  { key: 'out', Icon: IconListCheck, ink: 'text-[var(--accent)]', bg: 'bg-[var(--accent-soft)]' },
  { key: 'due', Icon: IconAlarm, ink: 'event-ink-rose', bg: 'event-bg-rose' },
];

/**
 * Every distinct meeting type among a day's events, in MEETING_META's fixed
 * order — pure and exported so the "more than one meeting type in a day"
 * case (a Lecture and a Lab sharing a slot) is testable without rendering or
 * hydration.
 */
export const meetingTypesForDay = (dayEvents: Pick<WeekEvent, 'event_type'>[]): string[] => {
  const types = new Set(
    dayEvents.map(e => e.event_type).filter((t): t is string => !!t && t in MEETING_META)
  );
  return Object.keys(MEETING_META).filter(t => types.has(t));
};

/** A tight fill circle around one icon, the resting look for every week-strip icon. */
const IconCircle = ({
  Icon,
  ink,
  bg,
}: {
  Icon: typeof IconAlarm;
  ink: string;
  bg: string;
}) => (
  <span className={`inline-flex items-center justify-center size-6 rounded-full shrink-0 ${bg}`}>
    <Icon className={`size-3.5 ${ink}`} strokeWidth={2.25} />
  </span>
);

const WeeklyCalendarCard = ({ events, openings, weekStart }: WeeklyCalendarCardProps) => {
  // Same reasoning as before this rework: the week, "today" and each event's
  // day all depend on the time zone, and the server renders in UTC. So the
  // server render and the first client render (hydration) both show the
  // server's week with no icons and no today highlight, and only once
  // hydrated does the card switch to the browser's own week — computing local
  // values on the first render instead would mismatch the server's markup
  // (React error #418).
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
          meetingTypes: meetingTypesForDay(eventGrid[idx]),
          assess: eventGrid[idx].some(e => e.event_type === 'ASSESSMENT'),
          due: eventGrid[idx].some(e => e.is_deadline),
          out: openingGrid[idx].length > 0,
        }
      : EMPTY_ICONS;

  return (
    <div className="flex">
      {DAY_LABELS.map((label, idx) => {
        const day = start.add(idx, 'day');
        const isTodayDate = today ? day.isSame(today, 'day') : false;
        const icons = iconsFor(idx);
        // SUN/SAT, the week-strip's own first/last columns, not the day's real weekday.
        const isWeekend = idx === 0 || idx === 6;
        const todayClass = isTodayDate ? 'font-semibold text-[var(--accent)]' : null;

        return (
          <div
            key={idx}
            // A very slight fill, same resting intent as `.row-hover`
            // (components.css) and the exact light value; `.row-hover` has
            // no dark variant of its own, so dark mode pairs it with the
            // app's usual black/5 ↔ white/10 hover idiom, scaled down to stay
            // "very slight" since this is a persistent fill, not a hover.
            className={`flex-1 flex flex-col items-center gap-1.5 px-1 py-1.5 min-w-0 rounded-lg ${
              isWeekend ? 'bg-black/[0.035] dark:bg-white/5' : ''
            }`}
          >
            <span className="text-xs">
              {/* Same label/value metadata pattern as "Due No deadline" on
                  the assignment page (text-ink-3 label, text-ink-1 font-medium
                  value) — today overrides both to one accent highlight
                  instead of keeping that distinction. */}
              <span className={todayClass ?? 'text-ink-3'}>{label}</span>{' '}
              <span className={todayClass ?? 'text-ink-1 font-medium'}>
                {day.format('MMM')} {day.date()}
              </span>
            </span>
            <span className="flex flex-wrap justify-center gap-1 mt-2">
              {icons.meetingTypes.map(type => {
                const meta = MEETING_META[type];
                return (
                  <IconCircle
                    key={type}
                    Icon={meta.icon}
                    ink={`event-ink-${meta.hue}`}
                    bg={`event-bg-${meta.hue}`}
                  />
                );
              })}
              {ICON_KINDS.filter(({ key }) => icons[key]).map(({ key, Icon, ink, bg }) => (
                <IconCircle key={key} Icon={Icon} ink={ink} bg={bg} />
              ))}
            </span>
          </div>
        );
      })}
    </div>
  );
};

export default WeeklyCalendarCard;

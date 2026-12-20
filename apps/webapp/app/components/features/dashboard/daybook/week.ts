import dayjs, { type Dayjs } from 'dayjs';
import utc from 'dayjs/plugin/utc';

// Only adds `dayjs.utc()` / `.isUTC()`; a plain `dayjs(...)` stays local.
dayjs.extend(utc);

/**
 * Week arithmetic for the dashboard's week strip, kept pure so it can be tested
 * under different time zones. Everything here works in the time zone of the
 * process that calls it: the server (UTC on Fly) for the fetch window, the
 * browser for what the student sees.
 */

/** Sunday 00:00 of the week containing `now`, in local time. */
export const startOfWeek = (now: Dayjs = dayjs()) => now.day(0).startOf('day');

/**
 * Which calendar `EventType`s (packages/database/schema.prisma) count as a
 * class meeting — shared by the daybook spine and the weekly-summary clause
 * generators, which each need the same answer to "is this a meeting". Not
 * `SECTION`: that is not a value of the `EventType` enum today.
 */
export const MEETING_TYPES = new Set(['LECTURE', 'LAB']);

/**
 * The span of events the loader fetches. The server cannot know the browser's
 * time zone, and the browser's date is at most a day either side of the
 * server's, so its week is this week or, across a Saturday/Sunday boundary, the
 * one either side. Fetch from the week of yesterday to the week of tomorrow,
 * plus a day of slack at each end for the offset between the two midnights;
 * the card drops whatever falls outside the week it shows.
 *
 * The daybook spine reads the same events and is not bounded by the week: it
 * runs forward from today, so late in the week most of its rows are next
 * week's. `to` therefore reaches one week further than the strip itself
 * needs, to the end of next week in every zone. Coursework dates can put a
 * daybook row later still; `daybookEventsThrough` (daybook.ts) says how far,
 * and the loaders fetch that remainder once the coursework is known.
 */
export const eventFetchWindow = (now: Dayjs = dayjs()) => ({
  from: startOfWeek(now.subtract(1, 'day')).subtract(1, 'day'),
  to: startOfWeek(now.add(1, 'day')).add(8 + 7, 'day'),
});

/**
 * Buckets events into the seven local calendar days from `weekStart`, sorted
 * by time. Events on any other day are dropped. Comparing start-of-day to
 * start-of-day keeps a Saturday 11pm event out of Sunday's column, which a
 * plain diff (truncating -0.04 days to 0) would put there.
 */
export const groupByDay = <T extends { start_time: string | Date }>(
  events: T[],
  weekStart: Dayjs
): T[][] => {
  const grid: T[][] = Array.from({ length: 7 }, () => []);
  events.forEach(event => {
    // Rounded, not truncated: in a zone whose clocks spring forward at
    // midnight (Santiago, Havana, Beirut) that week's Sunday starts at 01:00,
    // so Monday is 23 hours after it and a truncating diff would say 0.
    const offset = Math.round(dayjs(event.start_time).startOf('day').diff(weekStart, 'day', true));
    if (offset >= 0 && offset < 7) grid[offset].push(event);
  });
  grid.forEach(day =>
    day.sort((a, b) => dayjs(a.start_time).valueOf() - dayjs(b.start_time).valueOf())
  );
  return grid;
};

/**
 * The "now" every dashboard date computation is anchored to before hydration:
 * the server's date, read in UTC. A UTC-mode dayjs, unlike a local one, gives
 * the same answer in the server's process and in the browser's, whatever zone
 * either is in — so the server render and the first client render agree on
 * which day an instant falls on (and on every phrase derived from that).
 * After hydration the callers pass a plain local `dayjs()` instead.
 */
export const preHydrationNow = (serverToday: string): Dayjs => dayjs.utc(serverToday);

/**
 * `value` read in the same frame as `frame`: UTC when `frame` is a UTC-mode
 * dayjs (`preHydrationNow`), otherwise — and when no frame is given — the
 * process's local zone. Comparing a local dayjs against a UTC-mode one by
 * 'day' is meaningless, so anything compared to a frame's "today" has to be
 * read through this (or `dayOf`).
 */
export const inFrameOf = (value: string | Date, frame?: Dayjs): Dayjs =>
  frame?.isUTC() ? dayjs.utc(value) : dayjs(value);

/** Start-of-day for an arbitrary value, in `frame`'s zone, for same-day comparisons. */
export const dayOf = (value: string | Date, frame?: Dayjs) =>
  inFrameOf(value, frame).startOf('day');

/**
 * "today" / "tomorrow" / the weekday name within six days / "next {weekday}"
 * beyond that — shared by the weekly summary and the daybook spine, both of
 * which need the same relative-day wording for a due/opens date.
 */
export const relativeDayPhrase = (day: Dayjs, today: Dayjs): string => {
  const diff = day.diff(today, 'day');
  if (diff <= 0) return 'today';
  if (diff === 1) return 'tomorrow';
  if (diff <= 6) return day.format('dddd');
  return `next ${day.format('dddd')}`;
};

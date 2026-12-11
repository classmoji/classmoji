/**
 * Calendar utility functions for date manipulation and event processing
 */

import { checkMeetingLink } from '@classmoji/services/calendar-policy';
import type { CalendarEventWithLinks } from './types';

/** A value that can be converted to a Date via `new Date(value)` */
type DateInput = Date | string | number;

/**
 * Build an event's start and end instants from one calendar date and two clock
 * times — what both event modals collect.
 *
 * The end time is stamped onto the SAME date as the start, so a pairing like
 * 11 PM → 12 AM would describe an event that finishes before it begins. An end
 * strictly EARLIER than the start is a midnight crossing, so it rolls forward
 * one date.
 *
 * An end EQUAL to the start does not roll. Two identical times are a mistake,
 * not a request for a 24-hour event, and turning one into a day-long block
 * would be a silent answer to something the user has to fix. It passes through
 * as a zero-length range for the service to refuse, which is what puts the
 * message on screen.
 *
 * Pure, so both halves of that rule can be tested on their own.
 */
export const buildEventWindow = (
  date: Date,
  startTime: Date,
  endTime: Date
): { start: Date; end: Date } => {
  const start = new Date(date);
  start.setHours(startTime.getHours(), startTime.getMinutes(), 0, 0);

  const end = new Date(date);
  end.setHours(endTime.getHours(), endTime.getMinutes(), 0, 0);

  if (end.getTime() < start.getTime()) {
    end.setDate(end.getDate() + 1);
  }

  return { start, end };
};

/**
 * The event modals' meeting-link field rule: the same decision the save makes
 * (`checkMeetingLink`), so a value the save would refuse is caught in the form.
 * A pasted invitation passes; the save keeps its link and moves the text to the
 * description. `stored` is the value the edit form was filled in with, which
 * passes unchanged even when it holds no link.
 */
export const meetingLinkRule = (stored?: string | null) => ({
  validator: (_rule: unknown, value: unknown): Promise<void> => {
    const check = checkMeetingLink(typeof value === 'string' ? value : null, stored);
    return check.ok ? Promise.resolve() : Promise.reject(new Error(check.message));
  },
});

/**
 * The React key for one rendered occurrence.
 *
 * A recurring event surfaces once per date under a single id, so `event.id`
 * alone collides across a week and React reuses the wrong node. The key is the
 * pair that is actually unique: the id and the occurrence it was expanded for.
 * `index` is the last resort for an item with no id at all (nothing the service
 * sends is like that today).
 */
export const eventKey = (event: CalendarEventWithLinks, index: number): string => {
  const id = event.id ?? `index-${index}`;
  if (!event.occurrence_date) return String(id);
  return `${id}-${new Date(event.occurrence_date).toISOString()}`;
};

/** `SUN` … `SAT`, the day-name row both grids draw. */
export const DAY_LABELS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/** The calendar header's primary label, e.g. `September 2026`. */
export const formatMonthYear = (date: DateInput) =>
  `${getMonthName(date)} ${new Date(date).getFullYear()}`;

/**
 * The calendar header's secondary label in week view: the day range, without
 * repeating the month the primary label already carries (`20 – 26`), unless the
 * week straddles two months (`Sep 27 – Oct 3`).
 */
export const formatDayRange = (start: DateInput, end: DateInput) => {
  const from = new Date(start);
  const to = new Date(end);
  if (from.getMonth() === to.getMonth() && from.getFullYear() === to.getFullYear()) {
    return `${from.getDate()} – ${to.getDate()}`;
  }
  return `${getMonthName(from).slice(0, 3)} ${from.getDate()} – ${getMonthName(to).slice(0, 3)} ${to.getDate()}`;
};

/**
 * A time range with the meridiem written once when both ends share it —
 * `2:10 – 3:15 PM`, but `11:30 AM – 12:30 PM` when they do not.
 *
 * A week block now carries the time and the room on ONE line, and
 * `2:10 PM - 3:15 PM` spends a third of that line saying PM twice. The digits
 * are left exactly as `Intl` wrote them — it separates the meridiem with a
 * narrow no-break space, not an ordinary one — and only the first meridiem is
 * taken off.
 */
export const formatTimeRange = (start: DateInput, end: DateInput) => {
  const from = new Date(start);
  const to = new Date(end);
  const fromText = formatTime(from);
  const sameHalfOfDay = from.getHours() < 12 === to.getHours() < 12;
  return `${sameHalfOfDay ? fromText.replace(/\s*[AP]M$/i, '') : fromText} – ${formatTime(to)}`;
};

/**
 * One day, named the way a control that acts on it has to name it — `Tue Sep
 * 22`. `formatDate`'s `Tue 22` is enough beside a calendar a reader can see; it
 * is not enough in a button's accessible name, which is announced on its own.
 */
export const formatDayLabel = (date: DateInput) => {
  const d = new Date(date);
  return `${getShortDayName(d)} ${getMonthName(d).slice(0, 3)} ${d.getDate()}`;
};

/**
 * A clock time with the minutes dropped when they are zero — `9 AM`, `11:59 PM`.
 * What a deadline chip and the now badge show, where `formatTime`'s `9:00 AM`
 * is more digits than a chip has room for.
 */
export const formatShortTime = (date: DateInput) => {
  const d = new Date(date);
  const hours = d.getHours() % 12 || 12;
  const minutes = d.getMinutes();
  const suffix = d.getHours() < 12 ? 'AM' : 'PM';
  return minutes === 0
    ? `${hours} ${suffix}`
    : `${hours}:${String(minutes).padStart(2, '0')} ${suffix}`;
};

/**
 * Get day name from date (lowercase)
 */
export const getDayName = (date: Date) => {
  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  return days[date.getDay()];
};

/**
 * Get short day name for display
 */
export const getShortDayName = (date: Date) => {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return days[date.getDay()];
};

/**
 * Format time for display (e.g., "9:00 AM")
 */
export const formatTime = (date: DateInput) => {
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(date));
};

/**
 * Format date for display (e.g., "Mon 17")
 */
export const formatDate = (date: DateInput) => {
  const d = new Date(date);
  return `${getShortDayName(d)} ${d.getDate()}`;
};

/**
 * Get week dates (Sunday to Saturday) for a given date
 */
export const getWeekDates = (date: DateInput) => {
  const d = new Date(date);
  const day = d.getDay();
  const diff = d.getDate() - day;

  const sunday = new Date(d.setDate(diff));
  sunday.setHours(0, 0, 0, 0);

  const dates = [];
  for (let i = 0; i < 7; i++) {
    const date = new Date(sunday);
    date.setDate(sunday.getDate() + i);
    dates.push(date);
  }

  return dates;
};

/**
 * Add weeks to a date
 */
export const addWeeks = (date: DateInput, weeks: number) => {
  const d = new Date(date);
  d.setDate(d.getDate() + weeks * 7);
  return d;
};

/**
 * Get display name for event type
 */
export const getEventTypeLabel = (eventType: string) => {
  const labels: Record<string, string> = {
    OFFICE_HOURS: 'Office Hours',
    LECTURE: 'Lecture',
    LAB: 'Lab',
    SECTION: 'Section',
    ASSESSMENT: 'Assessment',
    REVIEW_SESSION: 'Review Session',
    HOLIDAY: 'Holiday',
    DEADLINE: 'Deadline',
    OTHER: 'Other',
  };
  return labels[eventType] || 'Event';
};

/**
 * Group events by date
 */
export const groupEventsByDate = (events: CalendarEventWithLinks[]) => {
  const grouped: Record<string, CalendarEventWithLinks[]> = {};

  events.forEach((event: CalendarEventWithLinks) => {
    const date = new Date(event.start_time);
    date.setHours(0, 0, 0, 0);
    const key = date.toISOString();

    if (!grouped[key]) {
      grouped[key] = [];
    }
    grouped[key].push(event);
  });

  return grouped;
};

/**
 * Sort events by start time
 */
export const sortEventsByTime = (events: CalendarEventWithLinks[]) => {
  return [...events].sort(
    (a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime()
  );
};

/**
 * Check if event is happening now
 */
export const isEventNow = (event: CalendarEventWithLinks) => {
  const now = new Date();
  const start = new Date(event.start_time);
  const end = new Date(event.end_time);
  return now >= start && now <= end;
};

/**
 * Get duration in minutes
 */
export const getEventDuration = (event: CalendarEventWithLinks) => {
  const start = new Date(event.start_time);
  const end = new Date(event.end_time);
  return Math.round((new Date(end).getTime() - new Date(start).getTime()) / (1000 * 60));
};

/**
 * Format duration for display
 */
export const formatDuration = (minutes: number) => {
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
};

/**
 * Check if two dates are the same day
 * Uses local time methods since calendar UI displays dates in local timezone
 */
export const isSameDay = (date1: DateInput, date2: DateInput) => {
  const d1 = new Date(date1);
  const d2 = new Date(date2);
  return (
    d1.getFullYear() === d2.getFullYear() &&
    d1.getMonth() === d2.getMonth() &&
    d1.getDate() === d2.getDate()
  );
};

/**
 * Filter events by type
 */
export const filterEventsByType = (events: CalendarEventWithLinks[], types: string[]) => {
  if (!types || types.length === 0) return events;
  return events.filter((event: CalendarEventWithLinks) => types.includes(event.event_type));
};

/**
 * Get month calendar dates (includes padding days from prev/next month)
 * Returns 5-6 weeks of dates starting from Sunday
 */
export const getMonthDates = (date: DateInput) => {
  const d = new Date(date);
  const year = d.getFullYear();
  const month = d.getMonth();

  // First day of month
  const firstDay = new Date(year, month, 1);
  const firstDayOfWeek = firstDay.getDay();

  // Start from the Sunday before first day
  const startDate = new Date(firstDay);
  startDate.setDate(firstDay.getDate() - firstDayOfWeek);

  // Generate 6 weeks (42 days) to cover all possible month layouts
  const dates = [];
  for (let i = 0; i < 42; i++) {
    const date = new Date(startDate);
    date.setDate(startDate.getDate() + i);
    dates.push(date);
  }

  return dates;
};

/**
 * Add months to a date (handles end-of-month dates correctly)
 * e.g., Jan 31 + 1 month = Feb 28 (not March 3)
 */
export const addMonths = (date: DateInput, months: number) => {
  const d = new Date(date);
  const dayOfMonth = d.getDate();

  // Move to the 1st to avoid overflow when changing months
  d.setDate(1);
  // Add the months
  d.setMonth(d.getMonth() + months);
  // Get the last day of the new month
  const lastDayOfNewMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  // Set to the original day, clamped to the last valid day of the new month
  d.setDate(Math.min(dayOfMonth, lastDayOfNewMonth));

  return d;
};

/**
 * Get month name
 */
export const getMonthName = (date: DateInput) => {
  return new Intl.DateTimeFormat('en-US', { month: 'long' }).format(new Date(date));
};

/**
 * Get year
 */
export const getYear = (date: DateInput) => {
  return new Date(date).getFullYear();
};

/**
 * Check if date is today
 */
export const isToday = (date: DateInput) => {
  return isSameDay(date, new Date());
};

/**
 * Check if date is in current month
 */
export const isCurrentMonth = (date: DateInput, referenceDate: DateInput) => {
  const d1 = new Date(date);
  const d2 = new Date(referenceDate);
  return d1.getMonth() === d2.getMonth() && d1.getFullYear() === d2.getFullYear();
};

/**
 * The chip color system's hue per event kind (packages/ui-components/
 * DESIGN.md): Office Hours=Orchid, Lecture=Indigo, Lab/Section=Teal (EventChip
 * is the one surface Teal is offered on), Assessment=Honey, Review
 * Session=Amber, Holiday/Other=Neutral, Deadline=Rose. SECTION and
 * REVIEW_SESSION are not real creatable `EventType` values today (only
 * OFFICE_HOURS | LECTURE | LAB | ASSESSMENT are) but keep a real tone here in
 * case something later reads these lookup tables for them.
 *
 * The functions below return real CSS classes (`.event-ink-<hue>` etc. in
 * components.css), not a Tailwind arbitrary value built from this map at
 * runtime (`bg-[var(--orchid-ink)]`) — Tailwind's JIT scanner only picks up
 * class names it can find as a literal substring in the source, and a string
 * assembled from a lookup table's value is never that, so every such class
 * silently had no matching CSS. Real classes still read the same hue vars
 * from one place (tokens.css), so a token edit still reaches the calendar.
 */
const EVENT_TYPE_HUE: Record<string, string> = {
  OFFICE_HOURS: 'orchid',
  LECTURE: 'indigo',
  LAB: 'teal',
  SECTION: 'teal',
  ASSESSMENT: 'honey',
  REVIEW_SESSION: 'amber',
  HOLIDAY: 'neutral',
  DEADLINE: 'rose',
  OTHER: 'neutral',
};

const eventTypeHue = (eventType: string) => EVENT_TYPE_HUE[eventType] ?? EVENT_TYPE_HUE.OTHER;

/**
 * Get Notion-style left border color for event type
 */
export const getEventTypeBorderColor = (eventType: string) =>
  `event-border-${eventTypeHue(eventType)}`;

/**
 * Get light background color for event type (for month view event badges).
 * One class covers both themes: the var it reads is redefined under
 * `html.dark` in tokens.css.
 */
export const getEventTypeLightBg = (eventType: string) => `event-bg-${eventTypeHue(eventType)}`;

/**
 * Get text color for event type (for month view event badges). Same
 * one-class-covers-both-themes reasoning as `getEventTypeLightBg`.
 */
export const getEventTypeDarkText = (eventType: string) => `event-ink-${eventTypeHue(eventType)}`;

/**
 * The bordered `.chip-<hue>` variant for an event type (combine with plain
 * `chip`, Title Case — the event type is a fixed category, not the event's
 * own configured state), for the legend/filter, the event-type picker, and
 * EventCard's own type badge.
 */
export const getEventTypeChipClass = (eventType: string) => `chip-${eventTypeHue(eventType)}`;

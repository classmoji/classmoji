import dayjs, { type Dayjs } from 'dayjs';
import { dayOf, relativeDayPhrase } from './week';
import type { WeekEvent } from './WeeklyCalendarCard';
import type { WeekSummaryClause, WeekSummarySegment } from './weekSummary';

/**
 * What every role's "This week" clause generator shares: the segment
 * helpers, the cap/budget trimming pass, and the one clause every role's
 * summary leads with (today/tomorrow's lecture or lab). Split out once a
 * second and third generator (`assistantWeekSummary.ts`, `staffWeekSummary.ts`)
 * needed the exact same pieces `weekSummary.ts` (the student generator)
 * already had — see DESIGN.md's "stop at a third copy" rule.
 */

export const MAX_CLAUSES = 4;
/**
 * Approximate budget for "2–3 lines, never more than 4" at the summary
 * block's normal width — there's no layout information in a pure function, so
 * this is a tuned proxy on clause-text length (chip labels excluded; they're
 * short and don't move the line count much). Adjust here if real rendering
 * routinely over- or under-shoots.
 */
export const CHAR_BUDGET = 300;

const MEETING_TYPES = new Set(['LECTURE', 'LAB']);

export const plain = (text: string): WeekSummarySegment => ({ text });
export const strong = (text: string): WeekSummarySegment => ({ text, emphasis: true });
const clauseLength = (segments: WeekSummarySegment[]) =>
  segments.reduce((sum, s) => sum + s.text.length, 0);

/**
 * Caps `candidates` (already in priority order) at `MAX_CLAUSES`, then trims
 * further against `CHAR_BUDGET` — always keeping at least the single
 * highest-priority clause even if it alone is over budget (a short sentence
 * never realistically is).
 */
export const chooseClauses = (candidates: WeekSummaryClause[]): WeekSummaryClause[] => {
  const chosen: WeekSummaryClause[] = [];
  let chars = 0;
  for (const clause of candidates) {
    if (chosen.length >= MAX_CLAUSES) break;
    const nextChars = chars + clauseLength(clause.segments);
    if (chosen.length > 0 && nextChars > CHAR_BUDGET) break;
    chosen.push(clause);
    chars = nextChars;
  }
  return chosen;
};

/**
 * Today-in-class (lead sentence, no button): today's lecture/lab, else
 * tomorrow's — never further out, and never attached to an assessment. Every
 * role's summary leads with this, since it's the one fact true of the
 * classroom itself, not of the viewer's role.
 */
export const meetingClause = (
  calendarEvents: WeekEvent[],
  today: Dayjs
): WeekSummaryClause | null => {
  const tomorrow = today.add(1, 'day');
  const meetingEvents = calendarEvents
    .filter(e => e.event_type && MEETING_TYPES.has(e.event_type))
    .sort((a, b) => dayjs(a.start_time).valueOf() - dayjs(b.start_time).valueOf());
  const meetingToday = meetingEvents.find(e => dayOf(e.start_time).isSame(today, 'day'));
  const meetingTomorrow = meetingEvents.find(e => dayOf(e.start_time).isSame(tomorrow, 'day'));
  const meeting = meetingToday ?? meetingTomorrow;
  if (!meeting) return null;
  const when = meeting === meetingToday ? 'today' : 'tomorrow';
  return {
    segments: [plain("We're covering "), strong(meeting.title), plain(` ${when} in class.`)],
    chip: null,
  };
};

/**
 * The staff lead sentence (assistants, teachers and owners): the nearest
 * upcoming lecture/lab anywhere in the rest of this week, not just today or
 * tomorrow — a teaching-team member plans further ahead than a student does,
 * so the summary should still name what's being covered even on a day with
 * no class of its own. `endOfWeek` is the week's own Saturday end-of-day
 * (`startOfWeek(now).add(6, 'day').endOf('day')`, same boundary every other
 * "due this week" check in these generators uses).
 */
export const weekMeetingClause = (
  calendarEvents: WeekEvent[],
  today: Dayjs,
  endOfWeek: Dayjs
): WeekSummaryClause | null => {
  const meeting = calendarEvents
    .filter(e => e.event_type && MEETING_TYPES.has(e.event_type))
    .filter(e => {
      const day = dayOf(e.start_time);
      return !day.isBefore(today, 'day') && !day.isAfter(endOfWeek, 'day');
    })
    .sort((a, b) => dayjs(a.start_time).valueOf() - dayjs(b.start_time).valueOf())[0];
  if (!meeting) return null;
  const when = relativeDayPhrase(dayOf(meeting.start_time), today);
  return {
    segments: [plain("We're covering "), strong(meeting.title), plain(` ${when} in class.`)],
    chip: null,
  };
};

/**
 * Upcoming-assessment callout: the nearest ASSESSMENT event from today
 * through the end of the week, always with the "there's a quiz on X"
 * framing, never folded into the lead sentence. Every role's summary that
 * wants it uses this one copy (student, assistant, owner/teacher). No chip:
 * there's no study-guide/review-tool field on a calendar event or Quiz today
 * (confirmed against schema.prisma) — omit the chip rather than link
 * nowhere, per the design doc's own fallback rule, until that field exists.
 */
export const assessmentClause = (
  calendarEvents: WeekEvent[],
  today: Dayjs,
  endOfWeek: Dayjs
): WeekSummaryClause | null => {
  const assessment = calendarEvents
    .filter(e => e.event_type === 'ASSESSMENT')
    .filter(e => {
      const day = dayOf(e.start_time);
      return !day.isBefore(today, 'day') && !day.isAfter(endOfWeek, 'day');
    })
    .sort((a, b) => dayjs(a.start_time).valueOf() - dayjs(b.start_time).valueOf())[0];
  if (!assessment) return null;
  const isToday = dayOf(assessment.start_time).isSame(today, 'day');
  return {
    segments: isToday
      ? [plain("There's a quiz on "), strong(assessment.title), plain(' today in class.')]
      : [plain('Later this week, there’s a quiz on '), strong(assessment.title), plain('.')],
    chip: null,
  };
};

import dayjs, { type Dayjs } from 'dayjs';
import type { StudentCourseworkRow } from '@classmoji/services';
import { startOfWeek } from './week';
import type { WeekEvent } from './WeeklyCalendarCard';

/**
 * The "This week in {class}" generated paragraph above the daybook spine.
 * Spec: docs/plans/2026-11-29-dashboard-weekly-summary-design.md. Deterministic
 * template logic, no LLM — the inputs are already structured and the output
 * space is a small, fixed set of sentence shapes.
 */

/**
 * A graded assignment for the "grades just released" clause. Deliberately its
 * own shape, not the dashboard's `FeedbackItem` (RetroTabsCard.tsx): that type
 * doesn't carry `assignmentId`/`href` for a repo grade (its `id` is the
 * GitRepoAssignment id, not the Assignment id, and it has no in-app link —
 * only `issueUrl`), so it can't build a working "View grades for X" chip.
 * Build this list from the same `coursework` rows the loader already reads,
 * the same recency rule `feedback` uses (repo: submission `closedAt`; quiz:
 * `scoredAt`), keeping each row's own `assignmentId`/`href` instead.
 */
export interface RecentlyGradedItem {
  assignmentId: string;
  title: string;
  gradedAt: string | Date | null;
  href: string | null;
}

/**
 * Plain text, rendered as JSX children (never HTML) — `emphasis` segments
 * render as `<strong>`. Assignment/event titles are instructor-entered
 * content; kept as data here, never interpolated into a markup string, so a
 * title containing `<`/`&` can't be mis-rendered or, worse, invite a
 * `dangerouslySetInnerHTML` call down the line.
 */
export interface WeekSummarySegment {
  text: string;
  emphasis?: boolean;
}

export interface WeekSummaryClause {
  /** Joined in order; each clause already ends with its own terminal punctuation. */
  segments: WeekSummarySegment[];
  chip: { label: string; href: string } | null;
}

export interface WeekSummaryResult {
  /** Empty means nothing qualified — the caller renders its own quiet-state fallback. */
  clauses: WeekSummaryClause[];
}

const MAX_CLAUSES = 4;
/**
 * Approximate budget for "2–3 lines, never more than 4" at the summary
 * block's normal width — there's no layout information in a pure function, so
 * this is a tuned proxy on clause-text length (chip labels excluded; they're
 * short and don't move the line count much). Adjust here if real rendering
 * routinely over- or under-shoots.
 */
const CHAR_BUDGET = 300;

const MEETING_TYPES = new Set(['LECTURE', 'LAB']);

const plain = (text: string): WeekSummarySegment => ({ text });
const strong = (text: string): WeekSummarySegment => ({ text, emphasis: true });
const clauseLength = (segments: WeekSummarySegment[]) =>
  segments.reduce((sum, s) => sum + s.text.length, 0);

const dayOf = (value: string | Date) => dayjs(value).startOf('day');

/** "today" / "tomorrow" / the weekday name within this week / "next {weekday}" beyond it. */
const relativeDayPhrase = (day: Dayjs, today: Dayjs): string => {
  const diff = day.diff(today, 'day');
  if (diff <= 0) return 'today';
  if (diff === 1) return 'tomorrow';
  if (diff <= 6) return day.format('dddd');
  return `next ${day.format('dddd')}`;
};

export const generateWeekSummary = (
  coursework: StudentCourseworkRow[],
  recentlyGraded: RecentlyGradedItem[],
  calendarEvents: WeekEvent[],
  now: Dayjs = dayjs()
): WeekSummaryResult => {
  const today = now.startOf('day');
  const tomorrow = today.add(1, 'day');
  const endOfWeek = startOfWeek(now).add(6, 'day').endOf('day');

  const candidates: WeekSummaryClause[] = [];

  // 1. Today-in-class (lead sentence, no button): today's lecture/lab, else
  // tomorrow's — never further out, and never attached to an assessment.
  const meetingEvents = calendarEvents
    .filter(e => e.event_type && MEETING_TYPES.has(e.event_type))
    .sort((a, b) => dayjs(a.start_time).valueOf() - dayjs(b.start_time).valueOf());
  const meetingToday = meetingEvents.find(e => dayOf(e.start_time).isSame(today, 'day'));
  const meetingTomorrow = meetingEvents.find(e => dayOf(e.start_time).isSame(tomorrow, 'day'));
  const meeting = meetingToday ?? meetingTomorrow;
  if (meeting) {
    const when = meeting === meetingToday ? 'today' : 'tomorrow';
    candidates.push({
      segments: [plain("We're covering "), strong(meeting.title), plain(` ${when} in class.`)],
      chip: null,
    });
  }

  // 2. Assessment callout: nearest ASSESSMENT from today through Saturday,
  // always with the "Are you ready?" framing, never folded into clause 1.
  // Its chip is meant to link to a study-guide/review tool, but no such field
  // exists on a calendar event or Quiz today (confirmed against schema.prisma)
  // — omit the chip rather than link nowhere, per the design doc's own
  // fallback rule, until that field exists.
  const assessment = calendarEvents
    .filter(e => e.event_type === 'ASSESSMENT')
    .filter(e => {
      const day = dayOf(e.start_time);
      return !day.isBefore(today, 'day') && !day.isAfter(endOfWeek, 'day');
    })
    .sort((a, b) => dayjs(a.start_time).valueOf() - dayjs(b.start_time).valueOf())[0];
  if (assessment) {
    const isToday = dayOf(assessment.start_time).isSame(today, 'day');
    candidates.push({
      segments: isToday
        ? [plain("There's a quiz on "), strong(assessment.title), plain(' today in class.')]
        : [plain('Later this week, there’s a quiz on '), strong(assessment.title), plain('.')],
      chip: null,
    });
  }

  // 3. Due soon: NOT_SUBMITTED, deadline within this week, soonest first,
  // capped at 2 — deliberately says "Remember to submit", never "you haven't
  // started": a repo/issue assignment only tracks submitted/not-submitted,
  // so "not started" would be wrong for a student who has pushed commits.
  const dueSoon = coursework
    .filter(
      row =>
        row.status === 'NOT_SUBMITTED' &&
        row.deadline &&
        !dayOf(row.deadline).isBefore(today, 'day') &&
        !dayOf(row.deadline).isAfter(endOfWeek, 'day')
    )
    .sort((a, b) => dayjs(a.deadline!).valueOf() - dayjs(b.deadline!).valueOf());
  const dueSoonChosen = dueSoon.slice(0, 2);
  dueSoonChosen.forEach(row => {
    candidates.push({
      segments: [
        plain('Remember to submit '),
        strong(row.title),
        plain(` — it's due ${relativeDayPhrase(dayOf(row.deadline!), today)}.`),
      ],
      chip: row.href ? { label: `Submit ${row.title}`, href: row.href } : null,
    });
  });

  // 4. Grades just released: graded in roughly the last 3–4 days.
  const recentCutoff = today.subtract(4, 'day');
  recentlyGraded
    .filter(item => item.gradedAt && !dayOf(item.gradedAt).isBefore(recentCutoff, 'day'))
    .sort((a, b) => dayjs(b.gradedAt!).valueOf() - dayjs(a.gradedAt!).valueOf())
    .forEach(item => {
      candidates.push({
        segments: [plain('Grades for '), strong(item.title), plain(' were just released.')],
        chip: item.href ? { label: `View grades for ${item.title}`, href: item.href } : null,
      });
    });

  // 5. Opens/due later (lowest priority, fill if room): assignments that open
  // or come due later this week but aren't yet urgent — everything clause 3
  // didn't already take, plus SCHEDULED rows opening this week.
  const dueLater = dueSoon.slice(2).map(row => ({
    date: dayOf(row.deadline!),
    segments: [
      strong(row.title),
      plain(` is due ${relativeDayPhrase(dayOf(row.deadline!), today)}.`),
    ],
    chip: row.href ? { label: `Open ${row.title}`, href: row.href } : null,
  }));
  const openingLater = coursework
    .filter(
      row =>
        row.status === 'SCHEDULED' &&
        row.opensAt &&
        !dayOf(row.opensAt).isBefore(today, 'day') &&
        !dayOf(row.opensAt).isAfter(endOfWeek, 'day')
    )
    .map(row => ({
      date: dayOf(row.opensAt!),
      segments: [
        strong(row.title),
        plain(` opens ${relativeDayPhrase(dayOf(row.opensAt!), today)}.`),
      ],
      chip: null,
    }));
  [...dueLater, ...openingLater]
    .sort((a, b) => a.date.valueOf() - b.date.valueOf())
    .forEach(({ segments, chip }) => candidates.push({ segments, chip }));

  // Cap at MAX_CLAUSES, then trim further against the character budget —
  // always keep at least the single highest-priority clause even if it alone
  // is over budget (a short sentence never realistically is).
  const chosen: WeekSummaryClause[] = [];
  let chars = 0;
  for (const clause of candidates) {
    if (chosen.length >= MAX_CLAUSES) break;
    const nextChars = chars + clauseLength(clause.segments);
    if (chosen.length > 0 && nextChars > CHAR_BUDGET) break;
    chosen.push(clause);
    chars = nextChars;
  }

  return { clauses: chosen };
};

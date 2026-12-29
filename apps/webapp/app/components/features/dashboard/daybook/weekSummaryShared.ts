import dayjs, { type Dayjs } from 'dayjs';
import { dayOf, MEETING_TYPES, relativeDayPhrase } from './week';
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

export const plain = (text: string): WeekSummarySegment => ({ text });
export const strong = (text: string): WeekSummarySegment => ({ text, emphasis: true });
const clauseLength = (segments: WeekSummarySegment[]) =>
  segments.reduce((sum, s) => sum + s.text.length, 0);

/**
 * Caps `candidates` (already in priority order) at `MAX_CLAUSES`, then trims
 * further against `CHAR_BUDGET` — always keeping at least the single
 * highest-priority clause even if it alone is over budget (a short sentence
 * never realistically is).
 *
 * `keep` names candidates that must be shown whatever comes before them: their
 * places and length are set aside first, the others share what is left, and
 * each stays in its own position.
 */
export const chooseClauses = (
  candidates: WeekSummaryClause[],
  keep: WeekSummaryClause[] = []
): WeekSummaryClause[] => {
  const chosen = new Set<WeekSummaryClause>(keep);
  let chars = keep.reduce((sum, clause) => sum + clauseLength(clause.segments), 0);
  for (const clause of candidates) {
    if (keep.includes(clause)) continue;
    if (chosen.size >= MAX_CLAUSES) break;
    const nextChars = chars + clauseLength(clause.segments);
    if (chosen.size > 0 && nextChars > CHAR_BUDGET) break;
    chosen.add(clause);
    chars = nextChars;
  }
  return candidates.filter(clause => chosen.has(clause));
};

/**
 * Generic meeting words with no topic of their own — "Lecture", "Lab",
 * "Class", "Week 1", "Week 1 Lecture", a trailing number ("Lecture 3") —
 * any combination of these and nothing else. A title built entirely from
 * these tokens (punctuation ignored) names no actual subject, so the lead
 * sentence can't bold anything meaningful out of it.
 */
const MEETING_GENERIC_WORDS = new Set(['week', 'lecture', 'lab', 'class']);
const isBareMeetingTitle = (title: string): boolean => {
  const tokens = title.toLowerCase().match(/[a-z]+|\d+/g) ?? [];
  if (tokens.length === 0) return false;
  let hasWord = false;
  for (const token of tokens) {
    if (/^\d+$/.test(token)) continue;
    if (!MEETING_GENERIC_WORDS.has(token)) return false;
    hasWord = true;
  }
  return hasWord;
};

/**
 * The lead sentence every role's summary uses: the nearest upcoming
 * lecture/lab anywhere in the rest of this week, not just today or
 * tomorrow — a person planning their week wants to know what's covered even
 * on a day with no class of its own. `endOfWeek` is the week's own Saturday
 * end-of-day (`startOfWeek(now).add(6, 'day').endOf('day')`, same boundary
 * every other "due this week" check in these generators uses).
 *
 * A title that's nothing but a generic meeting word (`isBareMeetingTitle`)
 * has no topic to bold, so the sentence drops the "we're covering X"
 * framing entirely and just says a class meets, same day-phrase wording
 * (today/tomorrow/a weekday) every other clause here uses.
 */
export const weekMeetingClause = (
  calendarEvents: WeekEvent[],
  today: Dayjs,
  endOfWeek: Dayjs
): WeekSummaryClause | null => {
  const meeting = calendarEvents
    .filter(e => e.event_type && MEETING_TYPES.has(e.event_type))
    .filter(e => {
      const day = dayOf(e.start_time, today);
      return !day.isBefore(today, 'day') && !day.isAfter(endOfWeek, 'day');
    })
    .sort((a, b) => dayjs(a.start_time).valueOf() - dayjs(b.start_time).valueOf())[0];
  if (!meeting) return null;
  const when = relativeDayPhrase(dayOf(meeting.start_time, today), today);
  if (isBareMeetingTitle(meeting.title)) {
    return { segments: [plain(`You've got class ${when}.`)], chip: null };
  }
  return {
    segments: [plain("We're covering "), strong(meeting.title), plain(` ${when} in class.`)],
    chip: null,
  };
};

/**
 * The schema has one ASSESSMENT event type — "quiz", "midterm", "final" and
 * "test" are not distinct kinds, only words an instructor puts in the
 * title (as `dev-seed-dashboard-events.js`'s own "Midterm: Loops &
 * Recursion" does). Pulling a recognized label off the front lets the
 * sentence say "there's a midterm on X" instead of repeating the word in
 * both the sentence and the bolded title ("there's a quiz on Midterm: X").
 * A title that's nothing but the label itself ("Midterm 1", "Final Exam",
 * with no topic after a separator) gets `topic: null` — the sentence then
 * drops "on <title>" entirely rather than naming the label twice ("there's
 * a quiz on Midterm 1"). No label recognized at all (most titles don't
 * carry one) falls back to "a quiz" and the title exactly as given — the
 * original, unconditional wording.
 */
const ASSESSMENT_LABELS: Record<string, string> = {
  quiz: 'a quiz',
  midterm: 'a midterm',
  'final exam': 'a final exam',
  final: 'a final',
  exam: 'an exam',
  test: 'a test',
};
const ASSESSMENT_LABEL_PATTERN =
  /^(quiz|midterm|final exam|final|exam|test)\s*\d*\s*[:\-–—]\s*(.+)$/i;
const ASSESSMENT_BARE_LABEL_PATTERN = /^(quiz|midterm|final exam|final|exam|test)\s*\d*\s*$/i;

const parseAssessmentTitle = (title: string): { article: string; topic: string | null } => {
  const labeled = title.match(ASSESSMENT_LABEL_PATTERN);
  if (labeled) {
    return {
      article: ASSESSMENT_LABELS[labeled[1].toLowerCase()] ?? 'a quiz',
      topic: labeled[2].trim(),
    };
  }
  const bare = title.match(ASSESSMENT_BARE_LABEL_PATTERN);
  if (bare) {
    return { article: ASSESSMENT_LABELS[bare[1].toLowerCase()] ?? 'a quiz', topic: null };
  }
  return { article: 'a quiz', topic: title };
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
      const day = dayOf(e.start_time, today);
      return !day.isBefore(today, 'day') && !day.isAfter(endOfWeek, 'day');
    })
    .sort((a, b) => dayjs(a.start_time).valueOf() - dayjs(b.start_time).valueOf())[0];
  if (!assessment) return null;
  const { article, topic } = parseAssessmentTitle(assessment.title);
  const isToday = dayOf(assessment.start_time, today).isSame(today, 'day');
  if (topic === null) {
    const when = relativeDayPhrase(dayOf(assessment.start_time, today), today);
    return { segments: [plain(`Heads up — there's ${article} ${when}.`)], chip: null };
  }
  return {
    segments: isToday
      ? [plain(`Heads up — there's ${article} on `), strong(topic), plain(' today in class.')]
      : [plain(`Heads up — there's ${article} on `), strong(topic), plain(' later this week.')],
    chip: null,
  };
};

/** A file upload assignment with ungraded work anyone on the teaching team can grade (`waitingForStaff`). */
export interface WaitingUploadsItem {
  assignmentId: string;
  title: string;
  /** Ungraded submissions. */
  waiting: number;
  oldestSubmittedAt: string | Date;
  /** Its grading page. */
  href: string;
}

/**
 * File uploads waiting for a grade, for every teaching-team summary (they have
 * no assigned grader). One clause for them all: `waitingUploads` comes with the
 * longest waiting first, and the chip opens that one. Null when none waits.
 */
export const waitingUploadsClause = (
  waitingUploads: WaitingUploadsItem[]
): WeekSummaryClause | null => {
  const [first] = waitingUploads;
  if (!first) return null;
  const n = waitingUploads.reduce((sum, item) => sum + item.waiting, 0);
  const others = waitingUploads.length - 1;
  return {
    segments: [
      strong(`${n} file upload${n === 1 ? '' : 's'}`),
      plain(` ${n === 1 ? 'is' : 'are'} waiting for a grade in `),
      strong(first.title),
      plain(others > 0 ? ` and ${others} other assignment${others === 1 ? '' : 's'}.` : '.'),
    ],
    chip: { label: `Grade ${first.title}`, href: first.href },
  };
};

import dayjs, { type Dayjs } from 'dayjs';
import { startOfWeek } from '~/components/features/dashboard/daybook/week';
import type { WeekEvent } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import type { WeekSummaryClause, WeekSummaryResult } from '~/components/features/dashboard/daybook/weekSummary';
import { assessmentClause, chooseClauses, plain, strong, weekMeetingClause } from '~/components/features/dashboard/daybook/weekSummaryShared';

/** One of this grader's own assigned submissions that needs attention (see `~/utils/gradingNeedsAttention`). */
export interface AssistantQueueItem {
  repositoryAssignmentId: string;
  title: string;
  /** When this item last changed hands (a grade, or its own creation) — the oldest-waiting callout's clock. */
  lastTouchedAt: string | Date;
}

export interface AssistantRegradeRequestItem {
  id: string;
  createdAt: string | Date;
}

/**
 * The assistant dashboard's own "This week" summary: what a TA needs to know
 * about their own queue, not the classroom as a whole (that's
 * `staffWeekSummary.ts`, for OWNER/TEACHER). Same shape as the student
 * generator (`weekSummary.ts`) — a small, fixed set of deterministic
 * sentences, no LLM.
 */
export const generateAssistantWeekSummary = (
  queue: AssistantQueueItem[],
  openRegradeRequests: AssistantRegradeRequestItem[],
  calendarEvents: WeekEvent[],
  gradingHref: string,
  regradeRequestsHref: string,
  now: Dayjs = dayjs()
): WeekSummaryResult => {
  const today = now.startOf('day');
  const endOfWeek = startOfWeek(now).add(6, 'day').endOf('day');
  const candidates: WeekSummaryClause[] = [];

  // 1. This week's nearest lecture/lab — not just today/tomorrow (unlike the
  // student lead sentence): a teaching-team member plans further ahead, so
  // the summary still names what's covered even on a day with no class of
  // its own.
  const meeting = weekMeetingClause(calendarEvents, today, endOfWeek);
  if (meeting) candidates.push(meeting);

  // 2. Assessment callout: nearest ASSESSMENT from today through Saturday —
  // same copy the student summary uses, no chip (see assessmentClause's own doc).
  const assessment = assessmentClause(calendarEvents, today, endOfWeek);
  if (assessment) candidates.push(assessment);

  // 3. Needs attention: the TA's own queue, not raw "ungraded" (the user's
  // own correction — this is the grading queue's "Needs attention" rule,
  // `~/utils/gradingNeedsAttention`).
  if (queue.length > 0) {
    candidates.push({
      segments: [
        plain('You have '),
        strong(`${queue.length} submission${queue.length === 1 ? '' : 's'}`),
        plain(` that ${queue.length === 1 ? 'needs' : 'need'} attention.`),
      ],
      chip: { label: 'Open grading queue', href: gradingHref },
    });
  }

  // 4. Oldest-waiting callout: the single item that has sat longest,
  // capped to one so the summary never turns into a second queue listing.
  const oldest = [...queue].sort(
    (a, b) => dayjs(a.lastTouchedAt).valueOf() - dayjs(b.lastTouchedAt).valueOf()
  )[0];
  if (oldest) {
    const days = Math.max(0, today.diff(dayjs(oldest.lastTouchedAt).startOf('day'), 'day'));
    if (days >= 1) {
      candidates.push({
        segments: [
          strong(oldest.title),
          plain(` has been waiting ${days} day${days === 1 ? '' : 's'}.`),
        ],
        chip: null,
      });
    }
  }

  // 5. Open regrade requests on this grader's own assignments.
  if (openRegradeRequests.length > 0) {
    const n = openRegradeRequests.length;
    candidates.push({
      segments: [
        plain(`There ${n === 1 ? 'is' : 'are'} `),
        strong(`${n} open regrade request${n === 1 ? '' : 's'}`),
        plain(' on your assignments.'),
      ],
      chip: { label: 'Review requests', href: regradeRequestsHref },
    });
  }

  return { clauses: chooseClauses(candidates) };
};

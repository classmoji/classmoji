import dayjs, { type Dayjs } from 'dayjs';
import { startOfWeek } from '~/components/features/dashboard/daybook/week';
import type { WeekEvent } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import type { WeekSummaryClause, WeekSummaryResult } from '~/components/features/dashboard/daybook/weekSummary';
import { assessmentClause, chooseClauses, plain, strong, weekMeetingClause } from '~/components/features/dashboard/daybook/weekSummaryShared';

export interface UnpublishedSoonItem {
  assignmentId: string;
  title: string;
}

/**
 * The owner/teacher dashboard's own "This week" summary: classroom-wide
 * facts, not a single grader's queue (that's `assistantWeekSummary.ts`).
 * `unpublishedSoon` is `null` for a TEACHER viewer — only OWNER can publish
 * an assignment, so only OWNER gets that clause (see daybook.ts's
 * `unpublished` card and `admin.$class.dashboard/route.tsx`'s own gate on
 * it). No at-risk-students clause, per the user's correction — that data
 * still informs `StaffAndStudentsCard`'s own "At risk" tab, just not the
 * generated narrative.
 */
export const generateStaffWeekSummary = (
  needsAttentionCount: number,
  openRegradeRequests: number,
  unpublishedSoon: UnpublishedSoonItem[] | null,
  calendarEvents: WeekEvent[],
  gradingHref: string,
  regradeRequestsHref: string,
  unpublishedHref: string,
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

  // 3. Needs attention, classroom-wide (the shared predicate, not raw
  // ungraded — the user's own correction).
  if (needsAttentionCount > 0) {
    candidates.push({
      segments: [
        strong(
          `${needsAttentionCount} submission${needsAttentionCount === 1 ? '' : 's'}`
        ),
        plain(` ${needsAttentionCount === 1 ? 'needs' : 'need'} attention.`),
      ],
      chip: { label: 'Open grading queue', href: gradingHref },
    });
  }

  // 4. OWNER only: due this week, still unpublished.
  if (unpublishedSoon && unpublishedSoon.length > 0) {
    const n = unpublishedSoon.length;
    candidates.push({
      segments: [
        strong(`${n} assignment${n === 1 ? '' : 's'}`),
        plain(` ${n === 1 ? 'is' : 'are'} due this week but `),
        strong(n === 1 ? "isn't" : "aren't"),
        plain(' published yet.'),
      ],
      chip: { label: 'Review assignments', href: unpublishedHref },
    });
  }

  // 5. Open regrade requests, classroom-wide.
  if (openRegradeRequests > 0) {
    candidates.push({
      segments: [
        plain(`There ${openRegradeRequests === 1 ? 'is' : 'are'} `),
        strong(`${openRegradeRequests} open regrade request${openRegradeRequests === 1 ? '' : 's'}`),
        plain('.'),
      ],
      chip: { label: 'Review requests', href: regradeRequestsHref },
    });
  }

  return { clauses: chooseClauses(candidates) };
};

import dayjs, { type Dayjs } from 'dayjs';
import { dayOf, startOfWeek } from '~/components/features/dashboard/daybook/week';
import type { WeekEvent } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import type {
  WeekSummaryClause,
  WeekSummaryResult,
} from '~/components/features/dashboard/daybook/weekSummary';
import {
  assessmentClause,
  chooseClauses,
  plain,
  strong,
  weekMeetingClause,
} from '~/components/features/dashboard/daybook/weekSummaryShared';

/** One of this grader's own assigned submissions that needs attention (see `~/utils/gradingNeedsAttention`). */
export interface AssistantQueueItem {
  repositoryAssignmentId: string;
  title: string;
  /** When this item last changed hands (a grade, or its own creation) — the oldest-waiting callout's clock. */
  lastTouchedAt: string | Date;
}

/** A file upload assignment with ungraded work any assistant can grade (`waitingForStaff`). */
export interface WaitingUploadsItem {
  assignmentId: string;
  title: string;
  /** Ungraded submissions. */
  waiting: number;
  oldestSubmittedAt: string | Date;
  /** Its grading page. */
  href: string;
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
  /** Every assistant's: file uploads have no assigned grader. The longest waiting first. */
  waitingUploads: WaitingUploadsItem[],
  openRegradeRequests: AssistantRegradeRequestItem[],
  calendarEvents: WeekEvent[],
  gradingHref: string,
  regradeRequestsHref: string,
  /** The class has had at least one assignment due already — without this, an empty queue says nothing new rather than claiming credit for grading that was never due. */
  hasPastDueAssignment: boolean,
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
  // `~/utils/gradingNeedsAttention`). An empty queue is itself worth a
  // clause, but only once the class has had something due to grade — a
  // brand-new class with no past deadline hasn't earned "all caught up", it
  // simply has nothing yet. An open regrade request of this grader's own
  // also blocks it, same as the owner/teacher summary, and so does any file
  // upload waiting for a grade.
  if (queue.length > 0) {
    candidates.push({
      segments: [
        plain("You've got "),
        strong(`${queue.length} submission${queue.length === 1 ? '' : 's'}`),
        plain(' to grade.'),
      ],
      chip: { label: 'Open grading queue', href: gradingHref },
    });
  } else if (
    hasPastDueAssignment &&
    openRegradeRequests.length === 0 &&
    waitingUploads.length === 0
  ) {
    candidates.push({
      segments: [plain("You're all caught up on grading — nice job! ✨")],
      chip: null,
    });
  }

  // 3.5. File uploads waiting for a grade, whoever grades them. One clause: the
  // chip opens the assignment waiting longest, and "To grade" lists them all.
  if (waitingUploads.length > 0) {
    const [first] = waitingUploads;
    const n = waitingUploads.reduce((sum, item) => sum + item.waiting, 0);
    const others = waitingUploads.length - 1;
    candidates.push({
      segments: [
        strong(`${n} file upload${n === 1 ? '' : 's'}`),
        plain(` ${n === 1 ? 'is' : 'are'} waiting for a grade in `),
        strong(first!.title),
        plain(others > 0 ? ` and ${others} other assignment${others === 1 ? '' : 's'}.` : '.'),
      ],
      chip: { label: `Grade ${first!.title}`, href: first!.href },
    });
  }

  // 4. Oldest-waiting callout: the single item that has sat longest,
  // capped to one so the summary never turns into a second queue listing.
  const oldest = [...queue].sort(
    (a, b) => dayjs(a.lastTouchedAt).valueOf() - dayjs(b.lastTouchedAt).valueOf()
  )[0];
  if (oldest) {
    const days = Math.max(0, today.diff(dayOf(oldest.lastTouchedAt, today), 'day'));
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
        plain("You've got "),
        strong(`${n} open regrade request${n === 1 ? '' : 's'}`),
        plain(' on your assignments.'),
      ],
      chip: { label: 'Review requests', href: regradeRequestsHref },
    });
  }

  return { clauses: chooseClauses(candidates) };
};

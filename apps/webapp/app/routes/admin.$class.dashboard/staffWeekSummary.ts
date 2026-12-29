import dayjs, { type Dayjs } from 'dayjs';
import { dayOf, MEETING_TYPES, startOfWeek } from '~/components/features/dashboard/daybook/week';
import type { WeekEvent } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import type { DaybookEvent } from '~/components/features/dashboard/daybook/daybook';
import type {
  WeekSummaryClause,
  WeekSummaryResult,
} from '~/components/features/dashboard/daybook/weekSummary';
import {
  assessmentClause,
  chooseClauses,
  plain,
  strong,
  waitingUploadsClause,
  weekMeetingClause,
  type WaitingUploadsItem,
} from '~/components/features/dashboard/daybook/weekSummaryShared';

export interface UnpublishedSoonItem {
  assignmentId: string;
  title: string;
}

/**
 * OWNER/TEACHER: a draft page/slide linked to the nearest class meeting
 * (today, else tomorrow — never further out, same window the student lead
 * sentence used to use) that no student can see yet. No chip: the meeting's
 * own card already below links it (its `resources` list), the same no-chip
 * rule `assessmentClause` and `weekMeetingClause` follow for a fact with
 * nowhere better to send the click.
 */
const draftLinkedToMeetingClause = (
  daybookEvents: DaybookEvent[],
  today: Dayjs
): WeekSummaryClause | null => {
  const tomorrow = today.add(1, 'day');
  const meeting = daybookEvents
    .filter(e => e.event_type && MEETING_TYPES.has(e.event_type))
    .filter(e => {
      const day = dayOf(e.start_time, today);
      return day.isSame(today, 'day') || day.isSame(tomorrow, 'day');
    })
    .sort((a, b) => dayjs(a.start_time).valueOf() - dayjs(b.start_time).valueOf())[0];
  if (!meeting) return null;
  const draft = meeting.resources.find(r => r.is_draft);
  if (!draft) return null;
  const when = dayOf(meeting.start_time, today).isSame(today, 'day') ? "today's" : "tomorrow's";
  return {
    segments: [
      plain('Heads up — '),
      strong(draft.title),
      plain(` is linked to ${when} class but is still a draft.`),
    ],
    chip: null,
  };
};

/**
 * The owner/teacher dashboard's own "This week" summary: classroom-wide
 * facts, not a single grader's queue (that's `assistantWeekSummary.ts`).
 * `unpublishedSoon` is `null` for a TEACHER viewer — only OWNER can publish
 * an assignment, so only OWNER gets that clause (see daybook.ts's
 * `unpublished` card and `admin.$class.dashboard/route.tsx`'s own gate on
 * it). No at-risk-students clause: that is not part of this generated
 * narrative.
 */
export const generateStaffWeekSummary = (
  needsAttentionCount: number,
  /** File uploads waiting for a grade, the longest waiting first. Null when they could not be read: then nothing claims the grading is done. */
  waitingUploads: WaitingUploadsItem[] | null,
  openRegradeRequests: number,
  unpublishedSoon: UnpublishedSoonItem[] | null,
  calendarEvents: WeekEvent[],
  daybookEvents: DaybookEvent[],
  gradingHref: string,
  regradeRequestsHref: string,
  unpublishedHref: string,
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

  // 1.5. A draft linked to today's or tomorrow's class — ranked right after
  // the lead sentence, since it's actionable and time-sensitive (the class
  // meets before the week is out), not just informational.
  const draftLinkedToMeeting = draftLinkedToMeetingClause(daybookEvents, today);
  if (draftLinkedToMeeting) candidates.push(draftLinkedToMeeting);

  // 2. Assessment callout: nearest ASSESSMENT from today through Saturday —
  // same copy the student summary uses, no chip (see assessmentClause's own doc).
  const assessment = assessmentClause(calendarEvents, today, endOfWeek);
  if (assessment) candidates.push(assessment);

  // 3. Needs attention, classroom-wide (the shared predicate, not raw
  // ungraded — the user's own correction). An empty queue is itself worth a
  // clause, but only once the class has had something due to grade — a
  // brand-new class with no past deadline hasn't earned "all caught up", it
  // simply has nothing yet. Open regrade requests also block it: a grader
  // isn't "all caught up" while a request is still waiting on them, even
  // with nothing left in the regular queue. So does any file upload waiting
  // for a grade: those are not in the repository queue.
  // Both kinds of work share one sentence. While uploads wait, that sentence is
  // always shown (`keep`): dropped, it would read as nothing left to grade.
  let keep: WeekSummaryClause | null = null;
  const uploadCount = (waitingUploads ?? []).reduce((sum, item) => sum + item.waiting, 0);
  if (needsAttentionCount > 0) {
    const queue: WeekSummaryClause = {
      segments: [
        strong(`${needsAttentionCount} submission${needsAttentionCount === 1 ? '' : 's'}`),
        ...(uploadCount > 0
          ? [
              plain(' could use a look, and '),
              strong(`${uploadCount} file upload${uploadCount === 1 ? '' : 's'}`),
              plain(` ${uploadCount === 1 ? 'is' : 'are'} waiting for a grade.`),
            ]
          : [plain(' could use a look.')]),
      ],
      chip: { label: 'Open grading queue', href: gradingHref },
    };
    candidates.push(queue);
    if (uploadCount > 0) keep = queue;
  } else if (
    hasPastDueAssignment &&
    openRegradeRequests === 0 &&
    waitingUploads !== null &&
    waitingUploads.length === 0
  ) {
    candidates.push({
      segments: [plain("You're all caught up on grading — nice job! ✨")],
      chip: null,
    });
  }

  // 3.5. Only file uploads wait: name where, with a link.
  const uploads = needsAttentionCount > 0 ? null : waitingUploadsClause(waitingUploads ?? []);
  if (uploads) {
    candidates.push(uploads);
    keep = uploads;
  }

  // 4. OWNER only: due or opening this week, still unpublished.
  if (unpublishedSoon && unpublishedSoon.length > 0) {
    const n = unpublishedSoon.length;
    candidates.push({
      segments: [
        plain("Don't forget — "),
        strong(`${n} assignment${n === 1 ? '' : 's'}`),
        plain(` ${n === 1 ? 'is' : 'are'} due or set to open this week but `),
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
        plain("You've got "),
        strong(
          `${openRegradeRequests} open regrade request${openRegradeRequests === 1 ? '' : 's'}`
        ),
        plain(' to look at.'),
      ],
      chip: { label: 'Review requests', href: regradeRequestsHref },
    });
  }

  return { clauses: chooseClauses(candidates, keep) };
};

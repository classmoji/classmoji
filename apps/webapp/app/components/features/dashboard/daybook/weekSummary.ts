import dayjs, { type Dayjs } from 'dayjs';
import type { StudentCourseworkRow } from '@classmoji/services';
import type { WithRepoAccess } from '~/utils/repoAccess';
import { dayOf, relativeDayPhrase, startOfWeek } from './week';
import type { WeekEvent } from './WeeklyCalendarCard';
import {
  assessmentClause,
  chooseClauses,
  plain,
  strong,
  weekMeetingClause,
} from './weekSummaryShared';

/**
 * The "This week in {class}" generated paragraph above the daybook spine.
 * Deterministic
 * template logic, no LLM — the inputs are already structured and the output
 * space is a small, fixed set of sentence shapes.
 */

/**
 * A graded assignment for the "grades just released" clause. Deliberately its
 * own shape, not the dashboard's `FeedbackItem` (FeedbackResubmitCard.tsx): that type
 * doesn't carry `assignmentId`/`href` for a repo grade (its `id` is the
 * GitRepoAssignment id, not the Assignment id, and it has no in-app link —
 * only `issueUrl`), so it can't build a working "View grades for X" chip.
 * Build this list from the same `coursework` rows the loader already reads,
 * the same recency rule `feedback` uses (repo: submission `closedAt`; quiz and
 * file upload: `scoredAt`, for a file upload the date its grade was released), keeping each row's own `assignmentId`/`href` instead.
 */
export interface RecentlyGradedItem {
  assignmentId: string;
  title: string;
  gradedAt: string | Date | null;
  href: string | null;
}

/** A self-formed module the student hasn't joined or started a team for yet — see `ReposTeamCard.tsx`'s `SelfFormedNeedsTeam`. */
export interface NeedsTeamItem {
  moduleTitle: string;
  href: string;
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

export const generateWeekSummary = (
  coursework: WithRepoAccess<StudentCourseworkRow>[],
  recentlyGraded: RecentlyGradedItem[],
  calendarEvents: WeekEvent[],
  needsTeam: NeedsTeamItem[] = [],
  now: Dayjs = dayjs()
): WeekSummaryResult => {
  const today = now.startOf('day');
  const endOfWeek = startOfWeek(now).add(6, 'day').endOf('day');

  const candidates: WeekSummaryClause[] = [];

  // 1. This week's nearest lecture/lab (lead sentence, no button) — not just
  // today/tomorrow: a student planning their week wants to know what's
  // covered even on a day with no class of its own, same as every staff
  // role's lead sentence.
  const meeting = weekMeetingClause(calendarEvents, today, endOfWeek);
  if (meeting) candidates.push(meeting);

  // 2. Assessment callout: nearest ASSESSMENT from today through Saturday —
  // see assessmentClause's own doc for why it has no chip.
  const assessment = assessmentClause(calendarEvents, today, endOfWeek);
  if (assessment) candidates.push(assessment);

  // 3. Due soon: NOT_SUBMITTED, deadline within this week, soonest first,
  // capped at 2 — deliberately says "Remember to submit", never "you haven't
  // started": a repo/issue assignment only tracks submitted/not-submitted,
  // so "not started" would be wrong for a student who has pushed commits.
  // Not a repository assignment the learner has no git account for: they
  // cannot submit it, and its daybook card says what it needs (clause 6 says
  // it here when there is nothing else to report).
  const dueSoon = coursework
    .filter(
      row =>
        row.status === 'NOT_SUBMITTED' &&
        !row.needsGitAccount &&
        row.deadline &&
        !dayOf(row.deadline, today).isBefore(today, 'day') &&
        !dayOf(row.deadline, today).isAfter(endOfWeek, 'day')
    )
    .sort((a, b) => dayjs(a.deadline!).valueOf() - dayjs(b.deadline!).valueOf());
  // The first gets the full "remember to submit" framing; a second due-soon
  // item varies the wording so two adjacent clauses don't read as a copy of
  // each other (the dense-week case: several items due the same week).
  const dueSoonChosen = dueSoon.slice(0, 2);
  dueSoonChosen.forEach((row, index) => {
    const when = relativeDayPhrase(dayOf(row.deadline!, today), today);
    candidates.push({
      segments:
        index === 0
          ? [plain("Don't forget — "), strong(row.title), plain(` is due ${when}.`)]
          : [strong(row.title), plain(` is due ${when} too.`)],
      chip: row.href ? { label: `Submit ${row.title}`, href: row.href } : null,
    });
  });

  // 3.5. Needs a team: a self-formed module the student hasn't joined or
  // started a team for yet — a blocking action, so it ranks ahead of the
  // purely informational clauses below.
  needsTeam.forEach(item => {
    candidates.push({
      segments: [plain("Don't forget to choose a team for "), strong(item.moduleTitle), plain('.')],
      chip: { label: 'Choose a team', href: item.href },
    });
  });

  // 4. Grades just released: graded in roughly the last 3–4 days.
  const recentCutoff = today.subtract(4, 'day');
  recentlyGraded
    .filter(item => item.gradedAt && !dayOf(item.gradedAt, today).isBefore(recentCutoff, 'day'))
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
    date: dayOf(row.deadline!, today),
    segments: [
      strong(row.title),
      plain(` is due ${relativeDayPhrase(dayOf(row.deadline!, today), today)}.`),
    ],
    chip: row.href ? { label: `Open ${row.title}`, href: row.href } : null,
  }));
  const openingLater = coursework
    .filter(
      row =>
        row.status === 'SCHEDULED' &&
        row.opensAt &&
        !dayOf(row.opensAt, today).isBefore(today, 'day') &&
        !dayOf(row.opensAt, today).isAfter(endOfWeek, 'day')
    )
    .map(row => ({
      date: dayOf(row.opensAt!, today),
      segments: [
        strong(row.title),
        plain(` opens ${relativeDayPhrase(dayOf(row.opensAt!, today), today)}.`),
      ],
      chip: null,
    }));
  [...dueLater, ...openingLater]
    .sort((a, b) => a.date.valueOf() - b.date.valueOf())
    .forEach(({ segments, chip }) => candidates.push({ segments, chip }));

  // 6. Nothing above covers what is due this week (a quiz not started, work
  // still being set up or already done, a repository assignment the learner has
  // no git account for): name it, so the quiet line never sits over a Due card.
  if (candidates.length === 0) {
    // What they can still do, then what needs an account they do not have,
    // then what is over.
    const rank = (row: WithRepoAccess<StudentCourseworkRow>) =>
      row.done ? 2 : row.needsGitAccount ? 1 : 0;
    coursework
      .filter(
        row =>
          row.deadline &&
          !dayOf(row.deadline, today).isBefore(today, 'day') &&
          !dayOf(row.deadline, today).isAfter(endOfWeek, 'day')
      )
      .sort(
        (a, b) => rank(a) - rank(b) || dayjs(a.deadline!).valueOf() - dayjs(b.deadline!).valueOf()
      )
      .slice(0, 2)
      .forEach(row => {
        // `done` is also a form or quiz that closed with nothing submitted.
        if (row.status === 'CLOSED') {
          candidates.push({ segments: [strong(row.title), plain(' is closed.')], chip: null });
          return;
        }
        const due = ` is due ${relativeDayPhrase(dayOf(row.deadline!, today), today)}`;
        const end = row.needsGitAccount
          ? ', but it needs a Github or Gitlab account.'
          : row.status === 'SUBMITTED'
            ? ", and you've finished it."
            : '.';
        candidates.push({
          segments: [strong(row.title), plain(`${due}${end}`)],
          chip: row.href && !row.done ? { label: `Open ${row.title}`, href: row.href } : null,
        });
      });
  }

  return { clauses: chooseClauses(candidates) };
};

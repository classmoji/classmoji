import dayjs, { type Dayjs } from 'dayjs';
import type { ClassmojiService } from '@classmoji/services';
import type { CalendarEventWithLinks } from '~/components/features/calendar/types';
import {
  resourcesForEvent,
  type CalendarResource,
} from '~/components/features/calendar/ResourceLink';
import type { WeekEvent } from './WeeklyCalendarCard';
import { dayOf, MEETING_TYPES, relativeDayPhrase } from './week';

/**
 * What `buildDaybook` reads off a coursework row — the fields of the
 * student's own `StudentCourseworkRow` (which satisfies this structurally,
 * `done` included) that a 'due'/'out' card actually needs. A classroom-wide
 * staff view has no single student's completion to report, so `done` is
 * optional here: omitted, the 'due' card renders with no completion pill at
 * all (see `AssignmentCardView`).
 */
export interface DaybookCourseworkRow {
  assignmentId: string;
  title: string;
  href: string | null;
  /** ISO or null. */
  deadline: string | Date | null;
  status?: string | null;
  opensAt?: string | Date | null;
  /** Set while a self-formed group assignment waits for the student to join a team. */
  teamHref?: string | null;
  done?: boolean;
  /** A REPO row for a learner with no Github or Gitlab account (`withRepoAccess`): its card says it needs one. */
  needsGitAccount?: boolean;
}

type ClassroomAssignments = Awaited<
  ReturnType<typeof ClassmojiService.assignment.listForClassroom>
>;
type ClassroomCalendarItems = Awaited<
  ReturnType<typeof ClassmojiService.calendar.getClassroomCalendar>
>;

/**
 * Every published assignment's due/opens dates, classroom-wide — forward-
 * looking only (`buildDaybook` drops anything before today and caps the row
 * count), same unbounded shape the student dashboard's own coursework list
 * uses. No single student's completion to report here, so `done` is left out
 * (DaybookSpine then renders the card with no completion pill). Shared by
 * admin.$class.dashboard and assistant.$class_.dashboard, which otherwise
 * built this identically from their own loaders.
 */
export const buildCourseworkRows = (
  allAssignments: ClassroomAssignments,
  { rolePrefix, classSlug, serverNow }: { rolePrefix: string; classSlug: string; serverNow: Dayjs }
): DaybookCourseworkRow[] =>
  allAssignments
    .filter(a => a.is_published)
    .map(a => ({
      assignmentId: a.id,
      title: a.title,
      href: `/${rolePrefix}/${classSlug}/assignments/${a.id}`,
      deadline: a.student_deadline,
      status: a.release_at && dayjs(a.release_at).isAfter(serverNow) ? 'SCHEDULED' : null,
      opensAt: a.release_at,
    }));

/**
 * A published assignment's deadline has already passed, so there was
 * something to grade at all — an empty queue before any deadline has
 * nothing to be "all caught up" on. Shared by the staff week-summary
 * generators' "all caught up" suppression (admin.$class.dashboard and
 * assistant.$class_.dashboard built this identically from their own loaders).
 */
export const hasPastDueAssignment = (
  allAssignments: ClassroomAssignments,
  serverNow: Dayjs
): boolean =>
  allAssignments.some(
    a => a.is_published && a.student_deadline && dayjs(a.student_deadline).isBefore(serverNow)
  );

/**
 * The calendar service answers one occurrence shape for two needs: the
 * week-strip's flat `WeekEvent` and the daybook's richer `DaybookEvent` (with
 * linked resources resolved). All three dashboard loaders built both from the
 * same raw rows identically — shared here per `weekSummaryShared.ts`'s "stop
 * at a third copy" precedent.
 *
 * `laterEventsRaw` is the second, daybook-only read past `eventFetchWindow`
 * (see `laterDaybookWindow`); the week strip and the weekly summary only ever
 * look at this week, so it stays out of `weekEvents`.
 */
export const buildWeekAndDaybookEvents = (
  weekEventsRaw: ClassroomCalendarItems,
  laterEventsRaw: ClassroomCalendarItems = []
): { weekEvents: WeekEvent[]; daybookEvents: DaybookEvent[] } => ({
  // The service answers a union (a real CalendarEvent occurrence, or a
  // synthesized assignment/form deadline); only a real occurrence carries
  // `location`, and only a deadline carries `is_deadline`.
  weekEvents: weekEventsRaw.map(e => ({
    id: String(e.id),
    title: String(e.title),
    start_time: e.start_time,
    event_type: e.event_type ?? null,
    is_deadline: 'is_deadline' in e ? Boolean(e.is_deadline) : false,
  })),
  // Forward-looking only (buildDaybook drops anything before today).
  // `eventFetchWindow` alone ends with next week, which is NOT always as far
  // as the daybook's rows reach — a row can sit on any future coursework
  // date — so the loaders also pass whatever `laterDaybookWindow` asked for.
  daybookEvents: [...weekEventsRaw, ...laterEventsRaw].map(e => ({
    id: String(e.id),
    title: String(e.title),
    start_time: e.start_time,
    end_time: e.end_time ?? null,
    event_type: e.event_type ?? '',
    location: 'location' in e ? (e.location ?? null) : null,
    resources: resourcesForEvent(e as CalendarEventWithLinks),
  })),
});

/**
 * The daybook spine: a continuous dated agenda replacing UpNextCard's flat
 * due-items list. Spec: docs/plans/2026-11-30-dashboard-redesign-port-spec.md
 * ("Daybook / agenda" row). A date gets a row only if it has something in
 * Content or Assignments, except today, which is always shown (even with
 * both columns empty, as two independent quiet cards — never one card
 * spanning both columns).
 */

/** A class meeting or assessment on the calendar, forward-looking only. */
export interface DaybookEvent {
  id: string;
  title: string;
  start_time: string | Date;
  end_time?: string | Date | null;
  /** LECTURE/LAB become a meeting card, ASSESSMENT an assessment card. OFFICE_HOURS and anything else are left out, same as the week-strip. */
  event_type: string;
  location?: string | null;
  /** Linked pages/slides/assignments, already flattened (see resourcesForEvent). */
  resources: CalendarResource[];
}

export interface DaybookRepository {
  id: string;
  title: string;
  url: string | null;
}

export type DaybookContentCard =
  | {
      kind: 'meeting';
      id: string;
      title: string;
      meetingType: string;
      startTime: string | Date;
      resources: CalendarResource[];
    }
  | {
      kind: 'assessment';
      id: string;
      title: string;
      startTime: string | Date;
      endTime: string | Date | null;
      location: string | null;
    };

export type DaybookAssignmentCard =
  | {
      kind: 'due';
      assignmentId: string;
      title: string;
      href: string | null;
      relativeDay: string;
      deadline: string | Date;
      /** Omitted for a classroom-wide staff view, which has no single student's completion to report — the card then renders with no completion pill. */
      done?: boolean;
      /** The row's own status, for the pill: the word the Assignments page shows. */
      status?: string | null;
      /** With `status`, what the pill's word is read from (`courseworkStatus`). */
      opensAt?: string | Date | null;
      teamHref?: string | null;
      /** The learner has no git account: the card says it needs one, with no completion pill. */
      needsGitAccount?: boolean;
    }
  | {
      kind: 'out';
      assignmentId: string;
      title: string;
      href: string | null;
      opensRelativeDay: string;
      opensAt: string | Date;
      dueRelativeDay: string | null;
      deadline: string | Date | null;
      /** As on the 'due' card. */
      needsGitAccount?: boolean;
    }
  | {
      /**
       * A student's open assignment with no due date that they have not done
       * yet: it has no day of its own, so it sits on today's row until done.
       */
      kind: 'open';
      assignmentId: string;
      title: string;
      href: string | null;
      /** As on the 'due' card. */
      needsGitAccount?: boolean;
    }
  | { kind: 'repository'; id: string; title: string; href: string | null }
  | {
      /**
       * OWNER only: a quiz/form/repo assignment due, or scheduled to open,
       * this week that is still unpublished. Only an OWNER can publish it
       * (confirmed in teacher.$class_.modules/route.tsx: the admin action is
       * never re-exported), so neither the card nor its summary clause reach
       * TEACHER.
       */
      kind: 'unpublished';
      assignmentId: string;
      title: string;
      href: string | null;
      relativeDay: string;
      deadline: string | Date;
      /** Which date `deadline` is — the card phrases "Due"/"Opens" accordingly. */
      reason: 'due' | 'opening';
    };

export interface DaybookRow {
  /** YYYY-MM-DD, local. */
  date: string;
  isToday: boolean;
  content: DaybookContentCard[];
  assignments: DaybookAssignmentCard[];
}

export interface DaybookResult {
  rows: DaybookRow[];
}

/**
 * Caps the agenda's total length (including today), the same spirit as the
 * old UpNextCard's combined "at most 5 due + at most 3 coming up" cap — a
 * continuous spine has no natural stopping point of its own, since nothing
 * bounds how far out a fetched event or an assignment's deadline can be.
 * (Events are fetched through next week, and further only as far as the
 * coursework dates need — see `daybookEventsThrough`.)
 */
const MAX_ROWS = 6;

/**
 * Longer than any calendar day (a DST fall-back day is 25 hours): two
 * instants at least this far apart are on different dates in every zone, and
 * a date that contains an instant has ended this long after it.
 */
const LONGEST_DAY_MS = 25 * 60 * 60 * 1000;

/**
 * The instant through which calendar events have to be fetched for every row
 * `buildDaybook` can show to have its meetings and assessments, in whatever
 * zone the browser turns out to be in — or null when no coursework date is
 * still ahead.
 *
 * The rows are today plus the next `MAX_ROWS - 1` dates that have anything,
 * and a coursework date (a deadline, a scheduled opening, an unpublished
 * item) can be arbitrarily far out, so no fixed window covers them. Which
 * calendar DATE an instant lands on depends on the reader's zone, which the
 * server does not know, so this counts in instants instead: walk the upcoming
 * coursework instants, taking each one that is more than a day after the last
 * taken (starting from now). Each of those is certainly a new date, so once
 * `MAX_ROWS - 1` are taken the rows are full by the last one's date, and
 * nothing later can be shown. With fewer than that, every coursework date
 * can be shown, so it is the last instant that bounds them. Either way that
 * date ends within a day of the instant.
 */
export const daybookEventsThrough = (
  coursework: DaybookCourseworkRow[],
  unpublishedSoon: DaybookUnpublishedItem[],
  now: Dayjs
): Dayjs | null => {
  // Exactly the dates buildDaybook makes a row for — a date that makes none
  // must not count toward the cap here, or the bound would come out short.
  const instants = [
    ...coursework.flatMap(row => [row.deadline, row.status === 'SCHEDULED' ? row.opensAt : null]),
    ...unpublishedSoon.map(item => item.deadline),
  ]
    .filter((value): value is string | Date => !!value)
    .map(value => dayjs(value).valueOf())
    .filter(instant => instant > now.valueOf())
    .sort((a, b) => a - b);
  if (instants.length === 0) return null;

  let last = now.valueOf();
  let taken = 0;
  for (const instant of instants) {
    if (instant - last < LONGEST_DAY_MS) continue;
    last = instant;
    taken += 1;
    if (taken === MAX_ROWS - 1) return dayjs(last + LONGEST_DAY_MS);
  }
  return dayjs(instants[instants.length - 1] + LONGEST_DAY_MS);
};

/**
 * What the loader still has to fetch, after `eventFetchWindow`, for the
 * daybook's rows: the span from just past that window's end (`windowEnd`,
 * which the calendar read includes) through `daybookEventsThrough` — or null
 * when the first window already reaches that far, the usual case.
 */
export const laterDaybookWindow = (
  windowEnd: Dayjs,
  coursework: DaybookCourseworkRow[],
  unpublishedSoon: DaybookUnpublishedItem[],
  now: Dayjs
): { from: Dayjs; to: Dayjs } | null => {
  const through = daybookEventsThrough(coursework, unpublishedSoon, now);
  return through && through.isAfter(windowEnd)
    ? { from: windowEnd.add(1, 'millisecond'), to: through }
    : null;
};

const emptyRow = (date: Dayjs, isToday: boolean): DaybookRow => ({
  date: date.format('YYYY-MM-DD'),
  isToday,
  content: [],
  assignments: [],
});

/** An unpublished assignment due, or scheduled to open, this week, as `buildDaybook`'s caller found it. */
export interface DaybookUnpublishedItem {
  assignmentId: string;
  title: string;
  href: string | null;
  deadline: string | Date;
  /** Which date `deadline` is — the card phrases "Due"/"Opens" accordingly. */
  reason: 'due' | 'opening';
}

export const buildDaybook = (
  coursework: DaybookCourseworkRow[],
  events: DaybookEvent[],
  repositories: DaybookRepository[],
  /** No published assignment exists at all — the class runs on repositories alone. */
  isRepoOnly: boolean,
  now: Dayjs = dayjs(),
  /** OWNER only — see `DaybookAssignmentCard`'s `unpublished` kind. */
  unpublishedSoon: DaybookUnpublishedItem[] = []
): DaybookResult => {
  const today = now.startOf('day');
  const byDate = new Map<string, DaybookRow>();

  const rowFor = (date: Dayjs): DaybookRow => {
    const key = date.format('YYYY-MM-DD');
    let row = byDate.get(key);
    if (!row) {
      row = emptyRow(date, date.isSame(today, 'day'));
      byDate.set(key, row);
    }
    return row;
  };

  // Today always has a row, even if nothing qualifies below.
  rowFor(today);

  events
    .filter(e => !dayOf(e.start_time, today).isBefore(today, 'day'))
    .forEach(e => {
      const row = rowFor(dayOf(e.start_time, today));
      if (MEETING_TYPES.has(e.event_type)) {
        row.content.push({
          kind: 'meeting',
          id: e.id,
          title: e.title,
          meetingType: e.event_type,
          startTime: e.start_time,
          resources: e.resources,
        });
      } else if (e.event_type === 'ASSESSMENT') {
        row.content.push({
          kind: 'assessment',
          id: e.id,
          title: e.title,
          startTime: e.start_time,
          endTime: e.end_time ?? null,
          location: e.location ?? null,
        });
      }
      // OFFICE_HOURS and anything else: left out, same exclusion as the week-strip.
    });

  coursework.forEach(row => {
    if (row.deadline && !dayOf(row.deadline, today).isBefore(today, 'day')) {
      const spineRow = rowFor(dayOf(row.deadline, today));
      spineRow.assignments.push({
        kind: 'due',
        assignmentId: row.assignmentId,
        title: row.title,
        href: row.href,
        relativeDay: relativeDayPhrase(dayOf(row.deadline, today), today),
        deadline: row.deadline,
        done: row.done,
        ...(row.status ? { status: row.status } : {}),
        ...(row.opensAt ? { opensAt: row.opensAt } : {}),
        ...(row.teamHref ? { teamHref: row.teamHref } : {}),
        ...(row.needsGitAccount ? { needsGitAccount: true } : {}),
      });
    }
    // No due date: nothing would ever place it on a day, so a student's open,
    // not yet done assignment shows today. A staff view has no `done` and
    // gets none. Work still being set up waits, except for a learner no
    // repository is made for: their card says what it needs.
    if (
      !row.deadline &&
      row.done === false &&
      row.status !== 'SCHEDULED' &&
      (row.status !== 'PREPARING' || row.needsGitAccount)
    ) {
      rowFor(today).assignments.push({
        kind: 'open',
        assignmentId: row.assignmentId,
        title: row.title,
        href: row.href,
        ...(row.needsGitAccount ? { needsGitAccount: true } : {}),
      });
    }
    if (
      row.status === 'SCHEDULED' &&
      row.opensAt &&
      !dayOf(row.opensAt, today).isBefore(today, 'day')
    ) {
      const spineRow = rowFor(dayOf(row.opensAt, today));
      spineRow.assignments.push({
        kind: 'out',
        assignmentId: row.assignmentId,
        title: row.title,
        href: row.href,
        opensRelativeDay: relativeDayPhrase(dayOf(row.opensAt, today), today),
        opensAt: row.opensAt,
        dueRelativeDay: row.deadline ? relativeDayPhrase(dayOf(row.deadline, today), today) : null,
        deadline: row.deadline ?? null,
        ...(row.needsGitAccount ? { needsGitAccount: true } : {}),
      });
    }
  });

  // Repo-only classes have no assignment dates at all to anchor a card to:
  // today's row carries the repository list instead of "Nothing new", and no
  // other day gets an Assignments-column card.
  if (isRepoOnly && repositories.length > 0) {
    const todayRow = rowFor(today);
    todayRow.assignments.push(
      ...repositories.map((repo): DaybookAssignmentCard => ({
        kind: 'repository',
        id: repo.id,
        title: repo.title,
        href: repo.url,
      }))
    );
  }

  unpublishedSoon.forEach(item => {
    if (!dayOf(item.deadline, today).isBefore(today, 'day')) {
      rowFor(dayOf(item.deadline, today)).assignments.push({
        kind: 'unpublished',
        assignmentId: item.assignmentId,
        title: item.title,
        href: item.href,
        relativeDay: relativeDayPhrase(dayOf(item.deadline, today), today),
        deadline: item.deadline,
        reason: item.reason,
      });
    }
  });

  const rows = [...byDate.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .filter(row => row.isToday || row.content.length > 0 || row.assignments.length > 0)
    .slice(0, MAX_ROWS);

  return { rows };
};

import dayjs, { type Dayjs } from 'dayjs';
import type { ClassmojiService } from '@classmoji/services';
import type { CalendarResource } from '~/components/features/calendar/ResourceLink';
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
  done?: boolean;
}

type ModuleContents = Awaited<
  ReturnType<typeof ClassmojiService.module.listModuleContentsForClassroom>
>;

/**
 * Draft pages/slides not tied to any calendar event — every teaching-team
 * role gets the same read (editable for OWNER/TEACHER, view-only for
 * ASSISTANT; ResourceLink itself draws the view/edit line), capped at 8.
 * Shared by admin.$class.dashboard and assistant.$class_.dashboard, which
 * otherwise built this identically from their own loaders.
 */
export const buildDraftResources = (modules: ModuleContents): CalendarResource[] =>
  modules
    .flatMap(m => m.items)
    .flatMap((item): CalendarResource[] => {
      if (item.item_type === 'PAGE' && item.page?.is_draft) {
        return [{ kind: 'page', id: item.page.id, title: item.page.title, is_draft: true }];
      }
      if (item.item_type === 'SLIDE' && item.slide?.is_draft) {
        return [{ kind: 'slide', id: item.slide.id, title: item.slide.title, is_draft: true }];
      }
      return [];
    })
    .slice(0, 8);

type ClassroomAssignments = Awaited<ReturnType<typeof ClassmojiService.assignment.listForClassroom>>;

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
    }
  | {
      /**
       * Draft pages/slides not tied to any calendar event — a staff-only
       * persistent card on today's row, so every teaching-team member has one
       * place to find a draft worth finishing. `items` reuses
       * `CalendarResource` (`is_draft: true`) so `ResourceLink` can render each
       * one exactly as it already does for an event's linked drafts — editable
       * for OWNER/TEACHER, view-only for ASSISTANT, with no change to either.
       */
      kind: 'drafts';
      items: CalendarResource[];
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
 */
const MAX_ROWS = 6;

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
  /** Draft pages/slides not tied to any calendar event — see `DaybookContentCard`'s `drafts` kind. Empty for a viewer with no draft-content card (a student, or a staff viewer with none to show). */
  draftResources: CalendarResource[] = [],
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
    .filter(e => !dayOf(e.start_time).isBefore(today, 'day'))
    .forEach(e => {
      const row = rowFor(dayOf(e.start_time));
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
    if (row.deadline && !dayOf(row.deadline).isBefore(today, 'day')) {
      const spineRow = rowFor(dayOf(row.deadline));
      spineRow.assignments.push({
        kind: 'due',
        assignmentId: row.assignmentId,
        title: row.title,
        href: row.href,
        relativeDay: relativeDayPhrase(dayOf(row.deadline), today),
        deadline: row.deadline,
        done: row.done,
      });
    }
    if (row.status === 'SCHEDULED' && row.opensAt && !dayOf(row.opensAt).isBefore(today, 'day')) {
      const spineRow = rowFor(dayOf(row.opensAt));
      spineRow.assignments.push({
        kind: 'out',
        assignmentId: row.assignmentId,
        title: row.title,
        href: row.href,
        opensRelativeDay: relativeDayPhrase(dayOf(row.opensAt), today),
        opensAt: row.opensAt,
        dueRelativeDay: row.deadline ? relativeDayPhrase(dayOf(row.deadline), today) : null,
        deadline: row.deadline ?? null,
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

  // Not tied to any date of their own — always on today's row, for whichever
  // teaching-team roles get a non-empty list (see each field's own doc above).
  if (draftResources.length > 0) {
    rowFor(today).content.push({ kind: 'drafts', items: draftResources });
  }

  unpublishedSoon.forEach(item => {
    if (!dayOf(item.deadline).isBefore(today, 'day')) {
      rowFor(dayOf(item.deadline)).assignments.push({
        kind: 'unpublished',
        assignmentId: item.assignmentId,
        title: item.title,
        href: item.href,
        relativeDay: relativeDayPhrase(dayOf(item.deadline), today),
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

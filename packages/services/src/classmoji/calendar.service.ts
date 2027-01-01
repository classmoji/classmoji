import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import {
  assignmentNeedsGitAccount,
  gitContextFor,
  gitWeb,
  localTimeParts,
  openToStudents,
  withLogin,
  withLogins,
  zonedWallClockToInstant,
  type ClassroomLike,
} from '@classmoji/utils';
import { Prisma } from '@classmoji/database/client';
import type { AssignmentType, EventType } from '@classmoji/database/client';
import { pagesUrl } from '../emails/escape.ts';
import * as entitlementService from './entitlement.service.ts';
import { isLaunchOnlyUser } from './launchOnly.ts';
import {
  addToDescription,
  CalendarDateEditError,
  CalendarMeetingLinkError,
  CalendarTimeRangeError,
  checkMeetingLink,
  isFeaturedLinkRow,
  overrideForDate,
  resolveFeaturedLink,
  type FeaturedLinkKind,
  type FeaturedLinkRef,
  type MeetingLinkCheck,
} from './calendarPolicy.ts';

type DateInput = Date | string;
type CalendarEditScope = 'this_only' | 'this_and_future' | 'all';

interface OccurrenceLink {
  occurrence_date: Date | null;
}

/**
 * A stored link row, as the calendar query loads it.
 *
 * The `*_id` columns are declared alongside the joined row because the edit
 * modal rebuilds its pickers from them — see `CalendarRawLinkRow` below.
 */
interface CalendarPageLink extends OccurrenceLink {
  page_id: string;
  featured: boolean;
  page: {
    id: string;
    title: string;
    is_draft: boolean;
  } | null;
}

interface CalendarSlideLink extends OccurrenceLink {
  slide_id: string;
  featured: boolean;
  slide: {
    id: string;
    title: string;
    is_draft: boolean;
  } | null;
}

interface CalendarAssignmentLink extends OccurrenceLink {
  assignment_id: string;
  featured: boolean;
  assignment: {
    id: string;
    type: AssignmentType;
    title: string;
    slug: string | null;
    is_published: boolean;
    // What the student-visibility rule (`openToStudents`) reads besides the
    // publish flags: a quiz or form opens at `release_at`, and a form not
    // while a draft.
    release_at?: Date | null;
    form?: { status: string } | null;
    repository: {
      id: string;
      title: string;
      slug: string | null;
      is_published: boolean;
    } | null;
  } | null;
}

/**
 * A linked page as the calendar DISPLAYS it.
 *
 * No `featured` here on purpose. Which link is starred is answered once, by
 * `featured_resource` — already resolved for this viewer — and the display
 * arrays carry only what a surface actually renders. A per-entry flag would be
 * a second, unread copy of the same fact, sent to students as well.
 */
interface CalendarDisplayPage {
  page: {
    id: string;
    title: string;
    is_draft: boolean;
  };
}

/** A linked deck as the calendar DISPLAYS it. */
interface CalendarDisplaySlide {
  slide: {
    id: string;
    title: string;
    is_draft: boolean;
  };
}

/**
 * A linked assignment as the calendar DISPLAYS it, with its repository.
 * `type` is what decides where the link goes: a form assignment has no screen
 * under /assistant, so an assistant is shown it without a link.
 */
interface CalendarDisplayAssignment {
  assignment: {
    id: string;
    type: AssignmentType;
    title: string;
    slug: string | null;
    is_published: boolean;
    /** A repository assignment, for a learner with no Github or Gitlab account: drawn with no link. */
    needs_git_account?: true;
  };
  repository: {
    id: string;
    title: string;
    slug: string | null;
    is_published: boolean;
  } | null;
}

interface CalendarDisplayLinks {
  pages: CalendarDisplayPage[];
  slides: CalendarDisplaySlide[];
  assignments: CalendarDisplayAssignment[];
}

/**
 * The ONE linked resource the month view shows under this event, already
 * resolved for the viewer being answered.
 *
 * Derived after both filters — the occurrence's links, then the ones this
 * viewer may see — so it is null rather than withheld when a student's event
 * has a starred draft behind it. A student is not told that something is
 * starred, only shown nothing, which is also what an unstarred event shows.
 *
 * `is_draft` is what the Draft treatment reads, and only staff are ever handed
 * a true one. For an assignment it means "the class cannot see this yet",
 * covering an unpublished assignment AND one in an unpublished repository —
 * the pair the link list already marks together.
 */
interface CalendarFeaturedResource {
  kind: FeaturedLinkKind;
  id: string;
  title: string;
  is_draft: boolean;
}

/** What the mapper below returns: the display arrays and the star among them. */
interface CalendarDisplayLinksWithFeatured extends CalendarDisplayLinks {
  featured: CalendarFeaturedResource | null;
}

/**
 * The stored link rows echoed back under `_raw*Links` when a caller asks for
 * them, carrying only what the edit modal reads: which resource, and which
 * occurrence it is attached to. The joined page/deck/assignment rows are NOT
 * repeated here — the display arrays above are where linked content is read.
 */
interface CalendarRawPageLink extends OccurrenceLink {
  page_id: string;
  /** Which chip the edit modal draws the star on when it prefills. */
  featured: boolean;
}

interface CalendarRawSlideLink extends OccurrenceLink {
  slide_id: string;
  featured: boolean;
}

interface CalendarRawAssignmentLink extends OccurrenceLink {
  assignment_id: string;
  featured: boolean;
}

interface CalendarEventOverrideShape {
  id?: string;
  date: Date | string;
  is_cancelled: boolean;
  new_start_time: Date | string | null;
  new_end_time: Date | string | null;
  new_location: string | null;
  new_meeting_link: string | null;
  new_title: string | null;
  new_description: string | null;
  new_event_type: EventType | null;
}

interface CalendarRecurrenceRule {
  days?: string[];
  until?: string | null;
  [key: string]: Prisma.JsonValue | undefined;
}

/**
 * A stored CalendarEvent row with its link relations — the INPUT to expansion.
 *
 * Fields are declared one by one rather than through an index signature: the
 * expansion below copies this row into the display shape field by field, and an
 * index signature would let a column join that copy without anyone deciding it
 * should.
 */
interface CalendarEventWithLinks {
  id: string;
  created_by: string;
  event_type: EventType;
  title: string;
  description: string | null;
  is_recurring: boolean;
  recurrence_rule: Prisma.JsonValue | null;
  creator?: { id: string; name: string | null; image?: string | null; login: string | null } | null;
  pageLinks: CalendarPageLink[];
  slideLinks: CalendarSlideLink[];
  assignmentLinks: CalendarAssignmentLink[];
  overrides?: CalendarEventOverrideShape[];
  start_time: Date;
  end_time: Date;
  location: string | null;
  meeting_link: string | null;
}

/**
 * One occurrence as the calendar DISPLAYS it — the OUTPUT of expansion.
 *
 * Built field by field from the stored row: every key here is one a calendar
 * surface reads (both grids, the event card, the link list, the edit modal, the
 * MCP calendar reads, the ICS feed). The stored link relations are not among
 * them; linked content travels as the visibility-filtered, occurrence-filtered
 * `pages`/`slides`/`assignments` arrays, and the `_raw*Links` arrays exist only
 * for callers that asked for them.
 */
interface CalendarExpandedEvent extends CalendarDisplayLinks {
  id: string;
  created_by: string;
  event_type: EventType;
  title: string;
  description: string | null;
  start_time: Date;
  end_time: Date;
  location: string | null;
  meeting_link: string | null;
  is_recurring: boolean;
  recurrence_rule: Prisma.JsonValue | null;
  creator: { id: string; name: string | null; image?: string | null; login: string | null } | null;
  is_overridden: boolean;
  featured_resource: CalendarFeaturedResource | null;
  occurrence_date?: Date;
  _rawPageLinks?: CalendarRawPageLink[];
  _rawSlideLinks?: CalendarRawSlideLink[];
  _rawAssignmentLinks?: CalendarRawAssignmentLink[];
}

interface CalendarDeadlineItem {
  id: string;
  event_type: 'DEADLINE';
  title: string;
  description: string;
  start_time: Date;
  end_time: Date;
  is_deadline: true;
  is_unpublished: boolean;
  assignment_id: string;
  /** Null for quiz/form assignments, which have no repository. */
  repository_id: string | null;
  pages: CalendarDisplayPage[];
  slides: CalendarDisplaySlide[];
  /**
   * Always null. A deadline is not an event somebody links resources to — its
   * pages and decks come from the assignment — so there is no chip to star and
   * the month view shows nothing under it. Declared rather than omitted: these
   * items carry no index signature, so a caller reading `featured_resource`
   * across the union needs the key to exist on every variant.
   */
  featured_resource: null;
  github_issue_url: string | null;
  /**
   * A repository assignment, for a learner with no Github or Gitlab account:
   * the item says it needs one and carries no page, deck or issue link.
   */
  needs_git_account?: true;
}

/**
 * A form's `closes_at`, synthesized as a calendar item the same way an
 * assignment's `student_deadline` is. There is no CalendarEvent row behind it.
 *
 * `event_type: 'DEADLINE'` is deliberately reused rather than inventing a sixth
 * type: it is already a synthetic literal (not a value of the Prisma EventType
 * enum), it is already in the calendar's event-type filter list, and the ICS
 * generator already renders it as an all-day event. A form close IS a deadline.
 *
 * `is_form_close` is what tells the two apart. It matters: `is_deadline` alone
 * makes an item draggable in the admin calendar, and that drag handler parses
 * an assignment id out of the event id. Form closes opt out of the drag.
 */
interface CalendarFormCloseItem {
  id: string;
  event_type: 'DEADLINE';
  title: string;
  description: string;
  start_time: Date;
  end_time: Date;
  is_deadline: true;
  is_form_close: true;
  is_unpublished: boolean;
  form_id: string;
  form_slug: string;
  form_status: string;
  form_access: string;
  /** Where clicking through goes: the responses view for staff, the fill page otherwise. */
  form_url: string;
  pages: CalendarDisplayPage[];
  slides: CalendarDisplaySlide[];
  /** Always null, for the same reason a deadline's is. */
  featured_resource: null;
  github_issue_url: null;
}

interface CalendarEventCreateData {
  event_type: EventType;
  title: string;
  description?: string | null;
  start_time: DateInput;
  end_time: DateInput;
  location?: string | null;
  meeting_link?: string | null;
  is_recurring?: boolean;
  recurrence_rule?: Prisma.InputJsonObject | null;
}

interface CalendarEventUpdateData {
  event_type?: EventType;
  title?: string;
  description?: string | null;
  start_time?: DateInput;
  end_time?: DateInput;
  location?: string | null;
  meeting_link?: string | null;
  is_recurring?: boolean;
  recurrence_rule?: Prisma.InputJsonObject | null;
}

interface CalendarOverrideData {
  is_cancelled?: boolean;
  new_start_time?: DateInput | null;
  new_end_time?: DateInput | null;
  new_location?: string | null;
  new_meeting_link?: string | null;
}

interface DeadlineRepositoryAssignment {
  provider_issue_number: number | null;
  git_repo: {
    name: string;
  };
}

/**
 * The write policy lives in a dependency-free module so the three surfaces that
 * enforce it — both web calendar actions and the MCP tools — can import the
 * real decision rather than a copy. Re-exported here because this is where
 * callers already look for it.
 */
export {
  ASSISTANT_EVENT_TYPE,
  ASSISTANT_EVENT_TYPE_MESSAGE,
  assistantMayChangeEventType,
  assistantMayCreateEventType,
  CalendarDateEditError,
  CalendarMeetingLinkError,
  CalendarTimeRangeError,
  EDIT_SCOPE_THIS_ONLY,
  FEATURED_LINK_KINDS,
  isCalendarMeetingLinkError,
  isCalendarTimeRangeError,
  isFeaturedLinkRow,
  resolveFeaturedLink,
  scopeCarriesLinks,
  toFeaturedLinkRef,
} from './calendarPolicy.ts';
export type { FeaturedLinkKind, FeaturedLinkRef } from './calendarPolicy.ts';

/**
 * An event must end strictly after it starts; a zero-length or inverted range
 * is refused.
 *
 * Only checked when BOTH edges are supplied, which is recurrence-independent.
 * A single moved edge is deliberately NOT compared against the stored row: for
 * a recurring series the stored `start_time`/`end_time` are the TEMPLATE's
 * absolute datetimes (dated at the series start), not this occurrence's, so the
 * comparison would refuse valid edits. calendar_event_update in apps/mcp draws
 * the same line, for the same reason.
 */
const assertEndAfterStart = (
  start: DateInput | null | undefined,
  end: DateInput | null | undefined
): void => {
  if (start === undefined || start === null || end === undefined || end === null) return;

  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    throw new CalendarTimeRangeError();
  }
};

type MeetingLinkDecision = Extract<MeetingLinkCheck, { ok: true }>;

/**
 * Apply the meeting-link rule (`checkMeetingLink`) to a write. Null means the
 * write does not touch the link.
 *
 * `stored` is the value the edit form showed. It is asked for only when the
 * value would otherwise be refused, because all it can change is whether an
 * unchanged note with no link is let through.
 */
const decideMeetingLink = async (
  raw: string | null | undefined,
  stored: () => Promise<string | null | undefined> | string | null | undefined
): Promise<MeetingLinkDecision | null> => {
  if (raw === undefined) return null;
  let check = checkMeetingLink(raw);
  if (!check.ok) check = checkMeetingLink(raw, await stored());
  if (!check.ok) throw new CalendarMeetingLinkError(check.message);
  return check;
};

/**
 * The description a write stores. Without pasted invitation text it is what
 * the write sent (undefined still leaves the column alone). With it, the text
 * joins the description the event ends up with: the one sent, or the stored
 * one when the write sent none.
 */
const descriptionWithMeetingText = (
  decision: MeetingLinkDecision | null,
  sent: string | null | undefined,
  stored: string | null | undefined
): string | null | undefined =>
  decision?.text ? addToDescription(sent !== undefined ? sent : stored, decision.text) : sent;

const isJsonObject = (
  value: Prisma.JsonValue | Prisma.InputJsonValue | null | undefined
): value is Prisma.JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const getRecurrenceRule = (
  value: Prisma.JsonValue | null | undefined
): CalendarRecurrenceRule | null => {
  if (!isJsonObject(value)) {
    return null;
  }

  const days = Array.isArray(value.days)
    ? value.days.filter((day): day is string => typeof day === 'string')
    : undefined;
  const until = typeof value.until === 'string' ? value.until : null;

  return {
    ...value,
    days,
    until,
  };
};

/** The classroom's IANA zone, or null when it has none (UTC then). */
const classroomTimeZone = async (classroomId: string): Promise<string | null> =>
  (
    await getPrisma().classroomSettings.findUnique({
      where: { classroom_id: classroomId },
      select: { timezone: true },
    })
  )?.timezone ?? null;

/**
 * The `until` that ends a series the day before `occurrence`, as a date: the
 * classroom's calendar day, which is what a date-only `until` is read in. A
 * UTC date would keep an evening meeting that falls on the next UTC day.
 */
const untilDayBefore = async (classroomId: string, occurrence: Date): Promise<string> => {
  const { year, month, day } = localTimeParts(occurrence, await classroomTimeZone(classroomId));
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
};

/**
 * The last instant a recurrence may produce. A date-only `until` ("2026-11-16")
 * is inclusive: "until Nov 16" means through Nov 16, so it runs to the end of
 * that day in the zone occurrences are expanded in. Anything else is a full
 * instant and used as is. Null when unparseable.
 */
const recurrenceUntilLimit = (until: string, timeZone: string | null): Date | null => {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(until);
  const limit = dateOnly
    ? new Date(
        zonedWallClockToInstant(
          Number(dateOnly[1]),
          Number(dateOnly[2]),
          Number(dateOnly[3]) + 1,
          0,
          0,
          timeZone
        ).getTime() - 1
      )
    : new Date(until);
  return isNaN(limit.getTime()) ? null : limit;
};

const toInputJsonObject = (value: Prisma.JsonValue | null | undefined): Prisma.InputJsonObject => {
  if (!isJsonObject(value)) {
    return {};
  }

  return Object.fromEntries(Object.entries(value)) as Prisma.InputJsonObject;
};

const toDate = (value: DateInput): Date => new Date(value);
const toOptionalUpdateDate = (value: DateInput | null | undefined): Date | undefined =>
  value ? new Date(value) : undefined;
const toOptionalDate = (
  value: DateInput | null | undefined,
  nullWhenMissing: boolean = false
): Date | null | undefined => {
  if (value === undefined) return nullWhenMissing ? null : undefined;
  if (value === null) return null;
  return new Date(value);
};

const toNullableJsonInput = (
  value: Prisma.InputJsonObject | null | undefined
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return Prisma.JsonNull;
  return value;
};

const DAY_MS = 86_400_000;

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * Check if two dates are the same day (ignoring time)
 * Uses UTC methods to avoid timezone issues when comparing dates from DB (UTC) with local dates
 */
const isSameDate = (date1: Date, date2: Date): boolean => {
  return (
    date1.getUTCFullYear() === date2.getUTCFullYear() &&
    date1.getUTCMonth() === date2.getUTCMonth() &&
    date1.getUTCDate() === date2.getUTCDate()
  );
};

/**
 * Normalize a date to midnight UTC for comparison (strips time component)
 * Uses UTC methods to avoid timezone issues when comparing dates from DB (UTC) with local dates
 */
const normalizeDate = (date: Date): Date => {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

/**
 * Filter links for a specific occurrence date
 * - For non-recurring events: NULL occurrence_date links match (template links)
 * - For recurring events: Only links with matching occurrence_date
 *   (NULL links are ignored - they were created before the event became recurring)
 * @param {Array} links - Array of link objects with occurrence_date
 * @param {Date} occurrenceDate - The date of the occurrence to filter for
 * @param {boolean} isRecurring - Whether the event is recurring
 */
const filterLinksForOccurrence = <T extends OccurrenceLink>(
  links: T[],
  occurrenceDate: Date,
  isRecurring: boolean = false
): T[] => {
  if (!links || links.length === 0) return [];

  const normalizedOccurrence = normalizeDate(occurrenceDate);

  // For recurring events: only use links with matching occurrence_date
  // (NULL links are stale from before the event was made recurring)
  if (isRecurring) {
    return links.filter(
      link =>
        link.occurrence_date &&
        normalizeDate(link.occurrence_date).getTime() === normalizedOccurrence.getTime()
    );
  }

  // For non-recurring events: use NULL links (template) and any dated links that match
  return links.filter(
    link =>
      !link.occurrence_date ||
      normalizeDate(link.occurrence_date).getTime() === normalizedOccurrence.getTime()
  );
};

/**
 * Build the linked-content arrays the calendar renders, from the stored link
 * rows for one occurrence.
 *
 * Each entry is assembled field by field, so a column added to the query later
 * does not become part of what the calendar hands out.
 *
 * @param {boolean} [canSeeDrafts=false] - Whether the viewer may see unpublished
 *   linked content: draft pages, draft decks, and assignments (or repositories)
 *   that are not published yet. Defaults to false, so a caller that says nothing
 *   gets the published-only view.
 */
const mapLinksToDisplayFormat = (
  pageLinks: CalendarPageLink[],
  slideLinks: CalendarSlideLink[],
  assignmentLinks: CalendarAssignmentLink[],
  canSeeDrafts: boolean = false
): CalendarDisplayLinksWithFeatured => {
  /**
   * The starred rows that SURVIVED the visibility filter, in the order the
   * three kinds are mapped. Pushed from inside the filters below, so a
   * resource this viewer may not see cannot become their starred resource —
   * not even as an id.
   */
  const starred: Array<CalendarFeaturedResource & { dated: boolean }> = [];

  const pages = (pageLinks || []).flatMap(l => {
    if (!l.page || (!canSeeDrafts && l.page.is_draft)) return [];
    if (l.featured) {
      starred.push({
        kind: 'page',
        id: l.page.id,
        title: l.page.title,
        is_draft: l.page.is_draft,
        dated: Boolean(l.occurrence_date),
      });
    }
    return [{ page: { id: l.page.id, title: l.page.title, is_draft: l.page.is_draft } }];
  });

  const slides = (slideLinks || []).flatMap(l => {
    if (!l.slide || (!canSeeDrafts && l.slide.is_draft)) return [];
    if (l.featured) {
      starred.push({
        kind: 'slide',
        id: l.slide.id,
        title: l.slide.title,
        is_draft: l.slide.is_draft,
        dated: Boolean(l.occurrence_date),
      });
    }
    return [{ slide: { id: l.slide.id, title: l.slide.title, is_draft: l.slide.is_draft } }];
  });

  // An assignment link follows the student-visibility rule every student
  // surface applies (`openToStudents`): the assignment published, a REPO one's
  // repository published too, and a quiz or form neither a draft nor before
  // its release date. Links to quiz assignments where quizzes are hidden were
  // already dropped by the caller, so quizzes count as visible here.
  const now = new Date();
  const assignments = (assignmentLinks || []).flatMap(l => {
    const assignment = l.assignment;
    if (!assignment) return [];
    const published = openToStudents(assignment, now, { quizzesVisible: true });
    if (!canSeeDrafts && !published) return [];

    if (l.featured) {
      starred.push({
        kind: 'assignment',
        id: assignment.id,
        title: assignment.title,
        // "The class cannot see this yet" — the pair the link list marks
        // together, so an assignment in an unpublished repository counts.
        is_draft: !published,
        dated: Boolean(l.occurrence_date),
      });
    }

    return [
      {
        assignment: {
          id: assignment.id,
          type: assignment.type,
          title: assignment.title,
          slug: assignment.slug,
          // Whether students can see it, which is what the link's Draft
          // treatment marks: a draft quiz or a quiz not yet released reads as
          // a draft to staff even while its assignment row is published.
          is_published: assignment.type === 'REPO' ? assignment.is_published : published,
        },
        repository: assignment.repository
          ? {
              id: assignment.repository.id,
              title: assignment.repository.title,
              slug: assignment.repository.slug,
              is_published: assignment.repository.is_published,
            }
          : null,
      },
    ];
  });

  // Normally there is at most one, which the write and the database both hold
  // to. One case can surface two: a NON-recurring event reads its undated
  // links AND any dated link that falls on its own date, and those are two
  // buckets with a star apiece — a series that was flattened back to a single
  // event, say. The dated row wins, because it was written against the date
  // being shown; without a rule the answer would depend on row order.
  const featuredMatch = starred.find(s => s.dated) ?? starred[0] ?? null;
  const featured = featuredMatch
    ? {
        kind: featuredMatch.kind,
        id: featuredMatch.id,
        title: featuredMatch.title,
        is_draft: featuredMatch.is_draft,
      }
    : null;

  return { pages, slides, assignments, featured };
};

/**
 * The description one date shows. An empty one on the override is "no
 * description on this date"; null is "as the series".
 */
const descriptionForDate = (
  event: { description: string | null },
  override: { new_description: string | null } | undefined
): string | null =>
  override?.new_description === '' ? null : (override?.new_description ?? event.description);

/**
 * The dates a repeating event happens on, in the classroom's zone; null when
 * its rule names no weekdays (it is then shown once, off its own date).
 *
 * The series is a local date, a time of day and a weekday set, so each
 * occurrence's instant is worked out for its own date. Adding 24 hours to the
 * first one would hold the UTC time of day and put every occurrence after a
 * daylight-saving change an hour off.
 */
const seriesDates = (
  event: {
    start_time: Date | string;
    end_time: Date | string;
    is_recurring: boolean;
    recurrence_rule: Prisma.JsonValue | null;
  },
  timeZone: string | null
) => {
  const { days, until } = getRecurrenceRule(event.recurrence_rule) ?? {};
  if (!event.is_recurring || !days) return null;

  const start = new Date(event.start_time);
  const template = localTimeParts(start, timeZone);
  return {
    start,
    duration: new Date(event.end_time).getTime() - start.getTime(),
    /** The last instant of the series; null when it has no (readable) end. */
    limit: until ? recurrenceUntilLimit(until, timeZone) : null,
    /** The instant `day` days after the first. */
    occurrenceAt: (day: number): Date =>
      zonedWallClockToInstant(
        template.year,
        template.month,
        template.day + day,
        template.hour,
        template.minute,
        timeZone
      ),
    /** Whether the series happens on that day's weekday. */
    happensOn: (day: number): boolean => {
      const weekday = new Date(Date.UTC(template.year, template.month - 1, template.day + day));
      return days.includes(DAY_NAMES[weekday.getUTCDay()]);
    },
  };
};

/**
 * The occurrence an edit names by its date, as the series sets it: when it
 * starts and ends before any change of its own. Null when the event does not
 * happen on that date. Matched on the UTC day, as overrides and links are.
 */
const seriesOccurrenceOn = (
  event: Parameters<typeof seriesDates>[0],
  date: Date,
  timeZone: string | null
): { start: Date; end: Date } | null => {
  const series = seriesDates(event, timeZone);
  if (!series) return null;

  const near = Math.floor((date.getTime() - series.start.getTime()) / DAY_MS);
  const distance = (start: Date) => Math.abs(start.getTime() - date.getTime());
  let found: Date | null = null;
  for (let day = Math.max(0, near - 1); day <= near + 2; day += 1) {
    const start = series.occurrenceAt(day);
    if (!series.happensOn(day) || !isSameDate(start, date)) continue;
    if (series.limit && start > series.limit) continue;
    // Around a clock change two evenings can share a UTC day: the nearest.
    if (!found || distance(start) < distance(found)) found = start;
  }
  return found && { start: found, end: new Date(found.getTime() + series.duration) };
};

/**
 * Build one occurrence's display object from the stored row.
 *
 * The stored row's own relations (`pageLinks`, `slideLinks`, `assignmentLinks`,
 * `overrides`) are deliberately not copied across: linked content travels as
 * the already-filtered arrays in `links`, and the raw rows go out only under
 * `_raw*Links`, only when the caller asked for them.
 */
const buildOccurrence = (
  event: CalendarEventWithLinks,
  occurrence: {
    start_time: Date;
    end_time: Date;
    location: string | null;
    meeting_link: string | null;
    occurrence_date?: Date;
    override?: CalendarEventOverrideShape;
  },
  links: CalendarDisplayLinksWithFeatured,
  includeRawLinks: boolean
): CalendarExpandedEvent => {
  const { override } = occurrence;
  const expanded: CalendarExpandedEvent = {
    id: event.id,
    created_by: event.created_by,
    event_type: override?.new_event_type ?? event.event_type,
    title: override?.new_title ?? event.title,
    description: descriptionForDate(event, override),
    start_time: occurrence.start_time,
    end_time: occurrence.end_time,
    location: occurrence.location,
    meeting_link: occurrence.meeting_link,
    is_recurring: event.is_recurring,
    recurrence_rule: event.recurrence_rule,
    creator: event.creator ?? null,
    is_overridden: Boolean(override),
    ...(occurrence.occurrence_date ? { occurrence_date: occurrence.occurrence_date } : {}),
    pages: links.pages,
    slides: links.slides,
    assignments: links.assignments,
    featured_resource: links.featured,
  };

  // Only for callers editing the event: which resource is attached to which
  // occurrence, and which of them is starred, so the edit modal can prefill one
  // date's pickers.
  if (includeRawLinks) {
    expanded._rawPageLinks = event.pageLinks.map(l => ({
      page_id: l.page_id,
      occurrence_date: l.occurrence_date,
      featured: l.featured,
    }));
    expanded._rawSlideLinks = event.slideLinks.map(l => ({
      slide_id: l.slide_id,
      occurrence_date: l.occurrence_date,
      featured: l.featured,
    }));
    expanded._rawAssignmentLinks = event.assignmentLinks.map(l => ({
      assignment_id: l.assignment_id,
      occurrence_date: l.occurrence_date,
      featured: l.featured,
    }));
  }

  return expanded;
};

/**
 * Expand recurring event into individual occurrences within date range
 * @param {object} event - The calendar event to expand
 * @param {Date} startDate - Start of date range
 * @param {Date} endDate - End of date range
 * @param {boolean} includeRawLinks - Whether to include raw link data for admin UI editing
 * @param {boolean} canSeeDrafts - Whether the viewer may see unpublished linked content
 * @param {string|null} timeZone - The classroom's zone, which the days and the time of day are
 *   read in: a 14:10 class stays at 14:10 across a daylight-saving change. UTC when unset.
 */
const expandRecurringEvent = (
  event: CalendarEventWithLinks,
  startDate: Date,
  endDate: Date,
  includeRawLinks: boolean = false,
  canSeeDrafts: boolean = false,
  timeZone: string | null = null
): CalendarExpandedEvent[] => {
  /** The links for one date, filtered for the occurrence and for the viewer. */
  const linksFor = (occurrenceDate: Date, isRecurring: boolean): CalendarDisplayLinksWithFeatured =>
    mapLinksToDisplayFormat(
      filterLinksForOccurrence(event.pageLinks, occurrenceDate, isRecurring),
      filterLinksForOccurrence(event.slideLinks, occurrenceDate, isRecurring),
      filterLinksForOccurrence(event.assignmentLinks, occurrenceDate, isRecurring),
      canSeeDrafts
    );

  /** The single occurrence an event without a usable recurrence rule has. */
  const singleOccurrence = (): CalendarExpandedEvent[] => [
    buildOccurrence(
      event,
      {
        start_time: event.start_time,
        end_time: event.end_time,
        location: event.location,
        meeting_link: event.meeting_link,
      },
      // isRecurring=false, so NULL occurrence_date links are included
      linksFor(event.start_time, false),
      includeRawLinks
    ),
  ];

  // A single event, or a rule that names no weekdays: shown once, off its own date.
  const series = seriesDates(event, timeZone);
  if (!series) return singleOccurrence();

  const occurrences = [];
  const rangeStart = new Date(startDate);
  const rangeEnd = new Date(endDate);
  const effectiveEndDate = series.limit && series.limit < rangeEnd ? series.limit : rangeEnd;
  // Nothing before the range is shown, so start a day short of it, not at the
  // series' first day.
  const firstDay = Math.max(
    0,
    Math.floor((rangeStart.getTime() - series.start.getTime()) / DAY_MS) - 1
  );

  for (let day = firstDay; ; day += 1) {
    const templateOccurrence = series.occurrenceAt(day);
    if (templateOccurrence > effectiveEndDate) break;
    if (!series.happensOn(day) || templateOccurrence < rangeStart) continue;

    const override = overrideForDate(event.overrides, templateOccurrence);
    if (override?.is_cancelled) continue;

    // Filter and map links for this specific occurrence
    // Pass isRecurring=true so only occurrence-specific links are included
    const occurrenceDate = new Date(templateOccurrence);
    const links = linksFor(occurrenceDate, true);
    const occurrenceStart = override?.new_start_time
      ? new Date(override.new_start_time)
      : templateOccurrence;
    const occurrenceEnd = override?.new_end_time
      ? new Date(override.new_end_time)
      : new Date(occurrenceStart.getTime() + series.duration);

    occurrences.push(
      buildOccurrence(
        event,
        {
          start_time: occurrenceStart,
          end_time: occurrenceEnd,
          location: override ? override.new_location || event.location : event.location,
          meeting_link: override
            ? override.new_meeting_link || event.meeting_link
            : event.meeting_link,
          override,
          occurrence_date: occurrenceDate,
        },
        links,
        includeRawLinks
      )
    );
  }

  return occurrences;
};

/**
 * Get all calendar events for a classroom within a date range
 * Includes recurring event expansion and deadline integration
 * @param {string} classroomId - The classroom ID
 * @param {Date} startDate - Start of date range
 * @param {Date} endDate - End of date range
 * @param {string} [userId] - Optional user ID to include their GitHub issue links for deadlines
 * @param {boolean} [includeRawLinks=false] - Include raw link data for admin UI editing
 * @param {boolean} [includeUnpublished=false] - Include unpublished assignments (for admin view)
 * @param {boolean} [options.canSeeDrafts=false] - Whether the viewer may see unpublished LINKED
 *   content: draft pages, draft decks, and links to assignments that are not published yet. All
 *   staff may (OWNER, TEACHER and ASSISTANT alike); students may not. Kept separate from
 *   `includeUnpublished`, which decides whether unpublished assignments get a DEADLINE item of
 *   their own — the two answer different questions and are free to diverge. Defaults to false, so
 *   a caller that says nothing gets the student view.
 */
export const getClassroomCalendar = async (
  classroomId: string,
  startDate: Date,
  endDate: Date,
  userId: string | null = null,
  includeRawLinks: boolean = false,
  includeUnpublished: boolean = false,
  {
    canManageForms = false,
    canSeeDrafts = false,
  }: { canManageForms?: boolean; canSeeDrafts?: boolean } = {}
) => {
  // Get all calendar events that could appear in this range
  const events = await getPrisma().calendarEvent.findMany({
    where: {
      classroom_id: classroomId,
      OR: [
        // One-time events in range
        {
          is_recurring: false,
          start_time: {
            gte: startDate,
            lte: endDate,
          },
        },
        // Recurring events that started before range end and recur until after range start
        {
          is_recurring: true,
          start_time: {
            lte: endDate,
          },
        },
      ],
    },
    include: {
      creator: {
        select: {
          id: true,
          name: true,
          image: true,
          ...GIT_IDENTITY,
        },
      },
      overrides: true,
      pageLinks: {
        include: {
          page: {
            select: { id: true, title: true, is_draft: true },
          },
        },
        orderBy: { order: 'asc' },
      },
      slideLinks: {
        include: {
          slide: {
            select: { id: true, title: true, is_draft: true },
          },
        },
        orderBy: { order: 'asc' },
      },
      assignmentLinks: {
        include: {
          // The student-visibility rule decides whether this link is shown at
          // all: `is_published` on both rows, for a quiz or form its
          // `release_at`, and a form's draft status. A link students cannot
          // see is staff-only. `type` is what drops a quiz assignment's link
          // where quizzes are hidden, and it travels on to the display row.
          assignment: {
            select: {
              id: true,
              type: true,
              title: true,
              slug: true,
              is_published: true,
              release_at: true,
              form: { select: { status: true } },
              repository: {
                select: { id: true, title: true, slug: true, is_published: true },
              },
            },
          },
        },
        orderBy: { order: 'asc' },
      },
    },
    orderBy: {
      start_time: 'asc',
    },
  });

  // Quiz visibility, asked at most once for this call and only when a quiz
  // shows up in range; the event links and the deadlines share the answer.
  let quizzesVisibleAnswer: Promise<boolean> | undefined;
  const quizzesVisible = () =>
    (quizzesVisibleAnswer ??= entitlementService.quizzesVisible(classroomId));

  // A link to a quiz assignment goes where quizzes are hidden, before the rows
  // are expanded: the displayed chips, the starred resource and the raw links
  // the edit modal prefills from all read these rows.
  const hideQuizLinks =
    events.some(event => event.assignmentLinks.some(l => l.assignment?.type === 'QUIZ')) &&
    !(await quizzesVisible());
  const shownEvents = hideQuizLinks
    ? events.map(event => ({
        ...event,
        assignmentLinks: event.assignmentLinks.filter(l => l.assignment?.type !== 'QUIZ'),
      }))
    : events;

  // The classroom's zone decides what "every Monday at 2:10" means. Asked only
  // when a series has to be expanded.
  const timeZone = shownEvents.some(event => event.is_recurring)
    ? await classroomTimeZone(classroomId)
    : null;

  // Whether the named viewer has no git account, asked at most once for this
  // call and only when a repository assignment is linked or due in range. A
  // failed lookup keeps the links, as on the other student screens.
  let launchOnlyAnswer: Promise<boolean> | undefined;
  const viewerIsLaunchOnly = () =>
    userId === null
      ? Promise.resolve(false)
      : (launchOnlyAnswer ??= isLaunchOnlyUser(userId).catch(() => false));

  // Expand recurring events (pass includeRawLinks for admin UI editing)
  const expandedEvents = shownEvents.flatMap(event =>
    expandRecurringEvent(
      { ...event, creator: withLogin(event.creator) },
      startDate,
      endDate,
      includeRawLinks,
      canSeeDrafts,
      timeZone
    )
  );
  const linkedWork = expandedEvents.flatMap(event => event.assignments);
  if (linkedWork.some(l => assignmentNeedsGitAccount(l.assignment.type, true))) {
    const launchOnly = await viewerIsLaunchOnly();
    for (const { assignment } of linkedWork) {
      if (assignmentNeedsGitAccount(assignment.type, launchOnly)) {
        assignment.needs_git_account = true;
      }
    }
  }

  // Get deadlines from Assignments (pass userId to include GitHub issue links)
  const deadlines = await getDeadlinesForRange(
    classroomId,
    startDate,
    endDate,
    userId,
    includeUnpublished,
    { canSeeDrafts, quizzesVisible, viewerIsLaunchOnly }
  );

  // Get form close dates. Where the click-through goes is a role question, and
  // deliberately NOT keyed off `includeUnpublished`: the assistant calendar
  // passes that too, but the forms responses view is OWNER|TEACHER only
  // (apps/pages formAuth.server), so an assistant sent there would get a 403.
  // Callers pass `canManageForms` from the resolved membership role.
  const formCloses = await getFormCloseEventsForRange(classroomId, startDate, endDate, {
    forStaff: canManageForms,
    includeUnpublished,
  });

  // Combine and sort by start time
  const allEvents = [...expandedEvents, ...deadlines, ...formCloses].sort(
    (a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime()
  );

  return allEvents;
};

/**
 * One item as the calendar hands it to a caller: an expanded CalendarEvent
 * occurrence, a synthesized assignment deadline, or a synthesized form close.
 *
 * Derived from the function rather than written out, so it cannot describe a
 * payload the service no longer returns. The webapp keeps its own client-side
 * shape (`CalendarEventWithLinks`) — importing this one into a component would
 * pull the service graph into the browser bundle — and a type-level conformance
 * test in the webapp checks the two still agree where they must.
 */
export type ClassroomCalendarItem = Awaited<ReturnType<typeof getClassroomCalendar>>[number];

/**
 * Get form close dates as calendar items.
 *
 * Mirrors getDeadlinesForRange: no CalendarEvent rows are written, the items are
 * synthesized per request from `Form.closes_at`.
 *
 * Which forms appear:
 *   - OPEN and CLOSED forms with a `closes_at` in range. A CLOSED form keeps its
 *     event on purpose — the date it closed is real history, and having an event
 *     vanish from the calendar the moment an instructor closes the form would be
 *     worse than showing it. This matches assignment deadlines, which stay on the
 *     calendar after they pass.
 *   - DRAFT forms never appear, in either view. A draft has never been published,
 *     has no revision to render, and its close date is not yet a commitment. It
 *     is not surfaced to staff either — unlike an unpublished assignment, which
 *     staff see flagged via `is_unpublished` — because a draft form's close date
 *     is routinely a placeholder from the builder.
 *   - A form with no `closes_at` has no deadline and therefore no event.
 *   - A form that is an assignment follows the student-visibility rule
 *     (`openToStudents`) like the assignment's own deadline: the student view
 *     leaves its close out while the assignment is unpublished or before its
 *     `release_at`; the staff view keeps it, flagged `is_unpublished`.
 *
 * @param {string} classroomId - The classroom ID
 * @param {Date} startDate - Start of date range
 * @param {Date} endDate - End of date range
 * @param {boolean} [options.forStaff=false] - Point the link at the responses view instead of the
 *   fill page. Only for callers who have established the viewer is OWNER or TEACHER: the responses
 *   view in apps/pages is gated to those two roles, so an assistant sent there gets a 403.
 * @param {boolean} [options.includeUnpublished=false] - The staff view: keep the close of a form
 *   whose assignment students cannot see yet, flagged. Defaults to the student view.
 */
export const getFormCloseEventsForRange = async (
  classroomId: string,
  startDate: Date,
  endDate: Date,
  {
    forStaff = false,
    includeUnpublished = false,
  }: { forStaff?: boolean; includeUnpublished?: boolean } = {}
): Promise<CalendarFormCloseItem[]> => {
  const forms = await getPrisma().form.findMany({
    where: {
      classroom_id: classroomId,
      status: { in: ['OPEN', 'CLOSED'] },
      closes_at: { gte: startDate, lte: endDate },
    },
    select: {
      id: true,
      title: true,
      slug: true,
      description: true,
      status: true,
      access: true,
      closes_at: true,
      classroom: { select: { slug: true } },
      // A form that is an assignment: what the visibility rule reads.
      assignment: { select: { type: true, is_published: true, release_at: true } },
    },
    orderBy: { closes_at: 'asc' },
  });

  const base = pagesUrl();
  const now = new Date();
  // Visible to students: a standalone form always (drafts are filtered above);
  // a form that is an assignment only once that assignment is.
  const visibleToStudents = (form: (typeof forms)[number]) =>
    !form.assignment ||
    openToStudents({ ...form.assignment, form: { status: form.status } }, now, {
      quizzesVisible: false,
    });

  const shown = includeUnpublished ? forms : forms.filter(visibleToStudents);

  return shown.map(form => {
    const closesAt = form.closes_at!;
    const formPath = `${base}/${form.classroom.slug}/forms/${form.slug}`;

    return {
      id: `form-close-${form.id}`,
      event_type: 'DEADLINE' as const,
      title: `${form.title} closes`,
      description: form.description ?? 'Form',
      start_time: closesAt,
      end_time: closesAt,
      is_deadline: true as const,
      is_form_close: true as const,
      // Draft forms are filtered out above; what can still be unseen by
      // students is a form whose assignment is not visible yet (staff view).
      is_unpublished: !visibleToStudents(form),
      form_id: form.id,
      form_slug: form.slug,
      form_status: form.status,
      form_access: form.access,
      form_url: forStaff ? `${formPath}/responses` : formPath,
      pages: [],
      slides: [],
      featured_resource: null,
      github_issue_url: null,
    };
  });
};

/**
 * Get assignment deadlines as calendar items
 *
 * A quiz assignment's deadline appears only where quizzes do
 * (`entitlement.quizzesVisible`). Every calendar surface — the web calendars,
 * the student dashboard's week, the ICS feed and the MCP calendar reads — takes
 * its deadlines from here, so this is the one place they are dropped.
 *
 * The student view (`includeUnpublished` false) lists only what students can
 * see under `openToStudents`: a quiz deadline whose quiz is a DRAFT, or a quiz
 * or form deadline before its `release_at`, is left out. The staff view keeps
 * every deadline and flags those as `is_unpublished`.
 *
 * @param {string} classroomId - The classroom ID
 * @param {Date} startDate - Start of date range
 * @param {Date} endDate - End of date range
 * @param {string} [userId] - Optional user ID to include their GitHub issue links
 * @param {boolean} [includeUnpublished=false] - Include unpublished assignments (for admin view)
 * @param {boolean} [options.canSeeDrafts=false] - Whether the viewer may see draft pages and decks
 *   attached to the assignment. Separate from `includeUnpublished`, which decides whether the
 *   assignment appears at all — see `getClassroomCalendar`.
 * @param {Function} [options.quizzesVisible] - How to ask whether this classroom's quizzes are
 *   visible. `getClassroomCalendar` passes its own so one call asks once; defaults to asking
 *   `entitlement.quizzesVisible` directly.
 * @param {Function} [options.viewerIsLaunchOnly] - Whether `userId` has no git account, shared the
 *   same way; a repository deadline then says it needs one and carries no link.
 */
export const getDeadlinesForRange = async (
  classroomId: string,
  startDate: Date,
  endDate: Date,
  userId: string | null = null,
  includeUnpublished: boolean = false,
  {
    canSeeDrafts = false,
    quizzesVisible = () => entitlementService.quizzesVisible(classroomId),
    viewerIsLaunchOnly = () =>
      userId === null ? Promise.resolve(false) : isLaunchOnlyUser(userId).catch(() => false),
  }: {
    canSeeDrafts?: boolean;
    quizzesVisible?: () => Promise<boolean>;
    viewerIsLaunchOnly?: () => Promise<boolean>;
  } = {}
) => {
  const assignments = await getPrisma().assignment.findMany({
    where: {
      module: { classroom_id: classroomId },
      // Only filter by is_published if not including unpublished. A REPO
      // assignment also needs its repository published; quiz/form assignments
      // have no repository and stand on their own flag.
      ...(includeUnpublished
        ? {}
        : {
            is_published: true,
            OR: [{ repository: null }, { repository: { is_published: true } }],
          }),
      student_deadline: {
        gte: startDate,
        lte: endDate,
      },
    },
    include: {
      module: {
        select: {
          title: true,
          classroom: {
            select: {
              git_namespace: true,
              git_organization: {
                select: {
                  login: true,
                  provider: true,
                  base_url: true,
                },
              },
            },
          },
        },
      },
      repository: {
        select: {
          id: true,
          title: true,
          is_published: true,
        },
      },
      // Read by the student-visibility rule: a form that is still a draft is
      // not visible to students. (A quiz's publish state is the assignment's.)
      form: { select: { status: true } },
      pages: {
        // Draft pages are staff-only, the same rule the event-link leg applies
        ...(canSeeDrafts
          ? {}
          : {
              where: {
                page: {
                  is_draft: false,
                },
              },
            }),
        include: {
          page: {
            select: {
              id: true,
              title: true,
              // Selected so a draft the viewer IS allowed to see can be shown
              // as one; the flag is what the Draft treatment reads.
              is_draft: true,
            },
          },
        },
        orderBy: {
          order: 'asc',
        },
      },
      slides: {
        // Draft decks are staff-only, same as the pages above
        ...(canSeeDrafts
          ? {}
          : {
              where: {
                slide: {
                  is_draft: false,
                },
              },
            }),
        include: {
          slide: {
            select: {
              id: true,
              title: true,
              is_draft: true,
            },
          },
        },
        orderBy: {
          order: 'asc',
        },
      },
      // Include user's gitRepo assignment if userId provided
      ...(userId && {
        git_repo_assignments: {
          where: {
            git_repo: {
              student_id: userId,
            },
          },
          include: {
            git_repo: {
              select: {
                name: true,
              },
            },
          },
          take: 1,
        },
      }),
    },
    orderBy: {
      student_deadline: 'asc',
    },
  });

  // Asked once, and only when a quiz deadline is in range, so a classroom with
  // none pays nothing for the lookup.
  const showQuizzes =
    assignments.some(assignment => assignment.type === 'QUIZ') && (await quizzesVisible());
  const now = new Date();
  // Hidden quizzes leave no trace in either view. Students then see only what
  // the visibility rule admits; staff keep the rest, flagged below.
  const shown = assignments.filter(
    assignment =>
      (assignment.type !== 'QUIZ' || showQuizzes) &&
      (includeUnpublished || openToStudents(assignment, now, { quizzesVisible: showQuizzes }))
  );

  // Asked only when a repository deadline is in range.
  const launchOnly =
    shown.some(a => assignmentNeedsGitAccount(a.type, true)) && (await viewerIsLaunchOnly());

  return shown.map(assignment => {
    const needsGitAccount = assignmentNeedsGitAccount(assignment.type, launchOnly);
    const repoAssignment = (
      'git_repo_assignments' in assignment ? (assignment.git_repo_assignments?.[0] ?? null) : null
    ) as DeadlineRepositoryAssignment | null;
    const classroomRow = assignment.module?.classroom;
    const gitOrgLogin = classroomRow?.git_organization?.login;

    // The student's submission on GitHub: their issue (ISSUE mode) or their
    // repo (REPO mode, no issue exists).
    let github_issue_url = null;
    if (repoAssignment && gitOrgLogin && !needsGitAccount) {
      // Github org or GitLab class subgroup, whichever the classroom is on.
      const web = gitWeb(gitContextFor(classroomRow as ClassroomLike));
      github_issue_url =
        repoAssignment.provider_issue_number != null
          ? web.issue(repoAssignment.git_repo.name, repoAssignment.provider_issue_number)
          : web.repo(repoAssignment.git_repo.name);
    }

    // Flag, for the staff view, what students cannot see yet: an unpublished
    // assignment or repository, a draft quiz, a quiz or form not yet released.
    const isUnpublished = !openToStudents(assignment, now, { quizzesVisible: showQuizzes });

    const deadline: CalendarDeadlineItem = {
      id: `deadline-${assignment.id}`,
      event_type: 'DEADLINE',
      title: `Due: ${assignment.title}`,
      description: assignment.repository?.title ?? assignment.module?.title ?? '',
      start_time: assignment.student_deadline!,
      end_time: assignment.student_deadline!,
      is_deadline: true,
      is_unpublished: isUnpublished,
      assignment_id: assignment.id,
      repository_id: assignment.repository?.id ?? null,
      // Built entry by entry, like the event-link leg: the stored link row
      // carries columns (ids, ordering, timestamps) the calendar never renders.
      pages: (needsGitAccount ? [] : assignment.pages).flatMap(l =>
        l.page ? [{ page: { id: l.page.id, title: l.page.title, is_draft: l.page.is_draft } }] : []
      ),
      slides: (needsGitAccount ? [] : assignment.slides).flatMap(l =>
        l.slide
          ? [{ slide: { id: l.slide.id, title: l.slide.title, is_draft: l.slide.is_draft } }]
          : []
      ),
      featured_resource: null,
      github_issue_url,
      ...(needsGitAccount ? { needs_git_account: true as const } : {}),
    };

    return deadline;
  });
};

/**
 * Create a new calendar event
 */
export const createEvent = async (
  classroomId: string,
  userId: string,
  eventData: CalendarEventCreateData
) => {
  const {
    event_type,
    title,
    description,
    start_time,
    end_time,
    location,
    meeting_link,
    is_recurring,
    recurrence_rule,
  } = eventData;

  assertEndAfterStart(start_time, end_time);
  const link = await decideMeetingLink(meeting_link, () => null);

  return withLogins(
    await getPrisma().calendarEvent.create({
      data: {
        classroom_id: classroomId,
        created_by: userId,
        event_type,
        title,
        description: descriptionWithMeetingText(link, description, null),
        start_time: toDate(start_time),
        end_time: toDate(end_time),
        location,
        meeting_link: link?.meetingLink,
        is_recurring: is_recurring || false,
        recurrence_rule: is_recurring ? toNullableJsonInput(recurrence_rule) : Prisma.JsonNull,
      },
      include: {
        creator: {
          select: {
            id: true,
            name: true,
            image: true,
            ...GIT_IDENTITY,
          },
        },
      },
    })
  );
};

/**
 * Update an existing calendar event
 */
export const updateEvent = async (eventId: string, eventData: CalendarEventUpdateData) => {
  const {
    event_type,
    title,
    description,
    start_time,
    end_time,
    location,
    meeting_link,
    is_recurring,
    recurrence_rule,
  } = eventData;

  assertEndAfterStart(start_time, end_time);

  // The stored row is read at most once, and only when the link rule needs it:
  // to recognise an unchanged note, or to find the description that text joins
  // when this update leaves the description out.
  let storedRow:
    | Promise<{ meeting_link: string | null; description: string | null } | null>
    | undefined;
  const readStored = () =>
    (storedRow ??= getPrisma().calendarEvent.findUnique({
      where: { id: eventId },
      select: { meeting_link: true, description: true },
    }));

  const link = await decideMeetingLink(
    meeting_link,
    async () => (await readStored())?.meeting_link
  );
  const storedDescription =
    link?.text && description === undefined ? (await readStored())?.description : undefined;

  return withLogins(
    await getPrisma().calendarEvent.update({
      where: { id: eventId },
      data: {
        event_type,
        title,
        description: descriptionWithMeetingText(link, description, storedDescription),
        start_time: toOptionalUpdateDate(start_time),
        end_time: toOptionalUpdateDate(end_time),
        location,
        meeting_link: link?.meetingLink,
        is_recurring,
        recurrence_rule: is_recurring ? toNullableJsonInput(recurrence_rule) : Prisma.JsonNull,
      },
      include: {
        creator: {
          select: {
            id: true,
            name: true,
            image: true,
            ...GIT_IDENTITY,
          },
        },
        overrides: true,
      },
    })
  );
};

/**
 * Delete a calendar event
 */
export const deleteEvent = async (eventId: string) => {
  return getPrisma().calendarEvent.delete({
    where: { id: eventId },
  });
};

/** The event columns an edit can write, in the order `updated_fields` lists them. */
const EVENT_FIELDS = [
  'title',
  'description',
  'event_type',
  'start_time',
  'end_time',
  'location',
  'meeting_link',
  'is_recurring',
  'recurrence_rule',
] as const satisfies ReadonlyArray<keyof CalendarEventUpdateData>;

type EventField = (typeof EVENT_FIELDS)[number];

/** Which event field each override column changes. */
const OVERRIDE_FIELDS = {
  new_title: 'title',
  new_description: 'description',
  new_event_type: 'event_type',
  new_start_time: 'start_time',
  new_end_time: 'end_time',
  new_location: 'location',
  new_meeting_link: 'meeting_link',
} as const satisfies Record<string, EventField>;

type OverrideColumn = keyof typeof OVERRIDE_FIELDS;
const OVERRIDE_COLUMNS = Object.keys(OVERRIDE_FIELDS) as OverrideColumn[];

type StoredOverride = Prisma.CalendarEventOverrideGetPayload<object>;
type OverrideValues = Pick<StoredOverride, OverrideColumn>;

/**
 * Write an override's changed columns, then remove the row if nothing of its
 * own is left. That is decided by the row as it then stands, so a change or a
 * cancellation another save made meanwhile is never removed with it.
 */
const saveOverride = async (
  db: Prisma.TransactionClient,
  id: string,
  changes: Partial<OverrideValues>
): Promise<void> => {
  await db.calendarEventOverride.update({ where: { id }, data: changes });
  if (Object.values(changes).some(value => value !== null)) return;
  await db.calendarEventOverride.deleteMany({
    where: {
      id,
      is_cancelled: false,
      new_title: null,
      new_description: null,
      new_event_type: null,
      new_start_time: null,
      new_end_time: null,
      new_location: null,
      new_meeting_link: null,
    },
  });
};

/** The weekdays a rule names, in one order, to compare two rules by. */
const repeatDays = (rule: Prisma.JsonValue | null): string =>
  [...(getRecurrenceRule(rule)?.days ?? [])].sort().join();

/**
 * The times a series edit writes, from the ones sent for the date it was made
 * on. Undefined where the series' times stay as they are.
 *
 * A form sends the absolute times of the date it was opened on. Written to the
 * series as they are they would start it on that date and lose the dates before
 * it. So the series keeps its first day ('all') or starts on this date
 * ('this_and_future'), and takes the new time of day. Which weekdays it meets is
 * the rule's to say: a date moved to another day is refused unless it is where
 * the edit starts and the rule names the new day (the series then starts there),
 * or the repeat days change with it, and then the first day only moves when the date was moved
 * back and the rule no longer names that first weekday. A date moved by a week or
 * more is a new start, as sent.
 */
const seriesTimesFor = (
  event: { start_time: Date; recurrence_rule: Prisma.JsonValue | null },
  occurrence: { start: Date; end: Date } | null,
  ownStart: Date | null | undefined,
  sent: CalendarEventUpdateData,
  editScope: Exclude<CalendarEditScope, 'this_only'>,
  timeZone: string | null
): { start?: Date; end?: Date } => {
  const sentStart = toOptionalUpdateDate(sent.start_time);
  const sentEnd = toOptionalUpdateDate(sent.end_time);
  // An event that stops repeating is the one date the form showed.
  if (!occurrence || sent.is_recurring === false) return { start: sentStart, end: sentEnd };

  const unchanged =
    (!sentStart || sentStart.getTime() === occurrence.start.getTime()) &&
    (!sentEnd || sentEnd.getTime() === occurrence.end.getTime());
  if (unchanged) return {};

  // An end sent alone belongs to the start the date shows.
  const shownStart = ownStart ?? occurrence.start;
  const start = sentStart ?? shownStart;
  const end =
    sentEnd ?? new Date(start.getTime() + occurrence.end.getTime() - occurrence.start.getTime());
  assertEndAfterStart(start, end);

  const localDay = ({ year, month, day }: ReturnType<typeof localTimeParts>) =>
    Date.UTC(year, month - 1, day) / DAY_MS;
  const time = localTimeParts(start, timeZone);
  const daysFrom = (from: Date) => localDay(time) - localDay(localTimeParts(from, timeZone));
  // Not moved: on the day the date shows, or back on the series' own.
  const daysMoved = daysFrom(occurrence.start) === 0 ? 0 : daysFrom(shownStart);
  if (Math.abs(daysMoved) >= 7) return { start, end };

  const first = localTimeParts(editScope === 'all' ? event.start_time : occurrence.start, timeZone);
  const rule = (sent.recurrence_rule as Prisma.JsonValue | undefined) ?? event.recurrence_rule;
  if (daysMoved !== 0 && repeatDays(event.recurrence_rule) === repeatDays(rule)) {
    // Starting on another of its own days: the start was moved, not the pattern.
    const isStart =
      editScope === 'this_and_future' || daysFrom(event.start_time) === daysFrom(occurrence.start);
    const sentDay = DAY_NAMES[new Date(localDay(time) * DAY_MS).getUTCDay()];
    if (isStart && getRecurrenceRule(rule)?.days?.includes(sentDay)) return { start, end };
    throw new CalendarDateEditError(
      'To move the series to another day, change its repeat days too. To move one date, save it for only this event.'
    );
  }
  const firstWeekday = new Date(Date.UTC(first.year, first.month - 1, first.day)).getUTCDay();
  const keepsFirstDay = getRecurrenceRule(rule)?.days?.includes(DAY_NAMES[firstWeekday]);
  const seriesStart = zonedWallClockToInstant(
    first.year,
    first.month,
    first.day + (keepsFirstDay ? 0 : Math.min(0, daysMoved)),
    time.hour,
    time.minute,
    timeZone
  );
  return {
    start: seriesStart,
    end: new Date(seriesStart.getTime() + end.getTime() - start.getTime()),
  };
};

/**
 * Does an edit of one date also ask for a different repeat pattern? The form
 * sends the pattern with every save, an end date it did not touch as stored. A
 * page opened before that was so sends a stored day back as an instant.
 */
const changesRepeat = (
  event: { is_recurring: boolean; recurrence_rule: Prisma.JsonValue | null },
  sent: CalendarEventUpdateData
): boolean => {
  if (sent.is_recurring !== undefined && sent.is_recurring !== event.is_recurring) return true;
  if (!sent.recurrence_rule) return false;
  const stored = getRecurrenceRule(event.recurrence_rule);
  const asked = getRecurrenceRule(sent.recurrence_rule as Prisma.JsonValue);
  if (repeatDays(event.recurrence_rule) !== repeatDays(sent.recurrence_rule as Prisma.JsonValue)) {
    return true;
  }
  const [from, to] = [stored?.until ?? null, asked?.until ?? null];
  if (!from || !to) return from !== to;
  const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
  return from !== to && !(isDay(from) && !isDay(to));
};

/**
 * What an edit of one date stores on its override: each field only where it
 * differs from the series, and null where it matches, so the date follows the
 * series in everything it did not change. A field the edit does not mention is
 * absent from the result and keeps what the date has.
 */
const overrideValuesFor = (
  event: Prisma.CalendarEventGetPayload<object>,
  occurrence: { start: Date; end: Date },
  stored: StoredOverride | undefined,
  sent: CalendarEventUpdateData,
  link: MeetingLinkDecision | null
): Partial<OverrideValues> => {
  const values: Partial<OverrideValues> = {};

  if (sent.title) values.new_title = sent.title === event.title ? null : sent.title;
  if (sent.event_type) {
    values.new_event_type = sent.event_type === event.event_type ? null : sent.event_type;
  }

  const description = descriptionWithMeetingText(
    link,
    sent.description,
    descriptionForDate(event, stored)
  );
  if (description !== undefined) {
    // '' is this date having none, where the series does.
    values.new_description =
      (description || '') === (event.description || '') ? null : description || '';
  }

  // An override's empty location or link shows the series' one, so neither can
  // be emptied for one date while the series has it.
  const placeValue = (value: string | null, ofSeries: string | null, name: string) => {
    if (!value && ofSeries) {
      throw new CalendarDateEditError(
        `One date can't be left without the ${name} the event has. Enter another ${name} for this date, or clear it for all events.`
      );
    }
    return !value || value === ofSeries ? null : value;
  };
  if (sent.location !== undefined) {
    values.new_location = placeValue(sent.location, event.location, 'location');
  }
  if (link)
    values.new_meeting_link = placeValue(link.meetingLink, event.meeting_link, 'meeting link');

  if (sent.start_time || sent.end_time) {
    const currentStart = stored?.new_start_time ?? occurrence.start;
    const currentEnd =
      stored?.new_end_time ??
      new Date(currentStart.getTime() + occurrence.end.getTime() - occurrence.start.getTime());
    const start = sent.start_time ? toDate(sent.start_time) : currentStart;
    // A start moved on its own takes the date's length with it.
    const end = sent.end_time
      ? toDate(sent.end_time)
      : new Date(start.getTime() + currentEnd.getTime() - currentStart.getTime());
    assertEndAfterStart(start, end);

    const asSeries =
      start.getTime() === occurrence.start.getTime() && end.getTime() === occurrence.end.getTime();
    values.new_start_time = asSeries ? null : start;
    values.new_end_time = asSeries ? null : end;
  }

  return values;
};

/** Same stored value? Dates by their instant; a missing one as null. */
const sameStored = (a: unknown, b: unknown): boolean =>
  a instanceof Date && b instanceof Date
    ? a.getTime() === b.getTime()
    : (a ?? null) === (b ?? null);

/**
 * Update a recurring event with scope handling
 *
 * Returns the id of the event the edit landed on (a new one for 'this_and_future') and
 * `updated_fields`: what was really stored. For 'this_only' that is what
 * changed on that date; empty when the date already read that way.
 * @param {number} eventId - The event ID
 * @param {object} eventData - The updated event data
 * @param {string} editScope - 'this_only', 'this_and_future', or 'all'
 * @param {Date} occurrenceDate - The date of the specific occurrence being edited
 */
export const updateEventWithScope = async (
  eventId: string,
  eventData: CalendarEventUpdateData,
  editScope: CalendarEditScope,
  occurrenceDate: Date
) => {
  assertEndAfterStart(eventData.start_time, eventData.end_time);

  const event = await getPrisma().calendarEvent.findUnique({
    where: { id: eventId },
    include: { overrides: true },
  });

  if (!event) {
    throw new Error('Event not found');
  }

  const existingOverride = overrideForDate(event.overrides, occurrenceDate);
  const overrideMeetingLink = existingOverride?.new_meeting_link ?? null;

  // A one-date edit is compared with the link the form showed for that date, as
  // the calendar expands it. A series edit is compared with the series link. A
  // note only this date's override holds, sent back unchanged from a series
  // edit, is not the series' to take: the link counts as not mentioned.
  const sendsOverrideNote = (): boolean => {
    if (eventData.meeting_link === undefined || !overrideMeetingLink) return false;
    if (checkMeetingLink(eventData.meeting_link, event.meeting_link).ok) return false;
    const asOccurrence = checkMeetingLink(eventData.meeting_link, overrideMeetingLink);
    return asOccurrence.ok && asOccurrence.unchangedNote;
  };
  // Sent back as the form showed it, a one-date link is no edit at all: an
  // older stored value is not tidied into a difference of that date.
  const shownLink = overrideMeetingLink || event.meeting_link;
  const link =
    editScope === 'this_only'
      ? await decideMeetingLink(
          shownLink && eventData.meeting_link === shownLink ? undefined : eventData.meeting_link,
          () => shownLink
        )
      : sendsOverrideNote()
        ? null
        : await decideMeetingLink(eventData.meeting_link, () => event.meeting_link);

  const timeZone = await classroomTimeZone(event.classroom_id);
  const occurrence = seriesOccurrenceOn(event, occurrenceDate, timeZone);
  const notOnThisDate = () =>
    new CalendarDateEditError(
      getRecurrenceRule(event.recurrence_rule)?.days
        ? 'The event does not happen on this date. Use the date of one of its occurrences.'
        : 'This event has no repeat days, so there is no single date to edit. Edit all events instead.'
    );

  const sendsTimes = Boolean(eventData.start_time || eventData.end_time);
  // A split, or times to move the series by, need the date they are read from.
  if (
    !occurrence &&
    seriesDates(event, timeZone) &&
    eventData.is_recurring !== false &&
    (editScope === 'this_and_future' || (editScope === 'all' && sendsTimes))
  ) {
    throw notOnThisDate();
  }

  const times =
    editScope === 'this_only'
      ? {}
      : seriesTimesFor(
          event,
          occurrence,
          existingOverride?.new_start_time,
          eventData,
          editScope,
          timeZone
        );
  const ownTimesReplaced =
    sendsTimes && Boolean(existingOverride?.new_start_time || existingOverride?.new_end_time);

  // The fields a series edit writes. A link left out (null) is not one, and a
  // pasted invitation also writes the description.
  const seriesFields = EVENT_FIELDS.filter(field => {
    if (field === 'meeting_link') return link !== null;
    if (field === 'start_time') return Boolean(times.start) || ownTimesReplaced;
    if (field === 'end_time') return Boolean(times.end) || ownTimesReplaced;
    return eventData[field] !== undefined || (field === 'description' && Boolean(link?.text));
  });
  // What the edit sets for the series from this date shows on it too: the
  // date's own value is dropped, not left covering the edit. Only for a field
  // the edit names, so a pasted link leaves the date's own description.
  const replacedOnDate: Partial<OverrideValues> = {
    ...(eventData.title !== undefined ? { new_title: null } : {}),
    ...(eventData.description !== undefined ? { new_description: null } : {}),
    ...(eventData.event_type !== undefined ? { new_event_type: null } : {}),
    ...(eventData.location !== undefined ? { new_location: null } : {}),
    ...(link ? { new_meeting_link: null } : {}),
    ...(ownTimesReplaced ? { new_start_time: null, new_end_time: null } : {}),
  };
  const dropReplacedOnDate = async (tx: Prisma.TransactionClient) => {
    if (existingOverride && Object.keys(replacedOnDate).length > 0) {
      await saveOverride(tx, existingOverride.id, replacedOnDate);
    }
  };

  switch (editScope) {
    case 'this_only': {
      if (existingOverride?.is_cancelled) {
        throw new CalendarDateEditError("This date was cancelled, so it can't be edited.");
      }
      if (!occurrence) throw notOnThisDate();
      if (changesRepeat(event, eventData)) {
        throw new CalendarDateEditError(
          "How the event repeats can't be changed for one date. Save it for all events, or for this and future events."
        );
      }

      // An unchanged note in the link field is left where it is: editing one
      // date does not rewrite the series.
      const values = overrideValuesFor(
        event,
        occurrence,
        existingOverride,
        eventData,
        link?.unchangedNote ? null : link
      );
      const changed = OVERRIDE_COLUMNS.filter(
        column => column in values && !sameStored(values[column], existingOverride?.[column])
      );

      if (changed.length > 0) {
        if (existingOverride) {
          const { id } = existingOverride;
          await getPrisma().$transaction(tx => saveOverride(tx, id, values));
        } else {
          await getPrisma().calendarEventOverride.create({
            data: { event_id: eventId, date: occurrenceDate, ...values },
          });
        }
      }
      return { id: event.id, updated_fields: changed.map(column => OVERRIDE_FIELDS[column]) };
    }

    case 'this_and_future': {
      // Update the recurrence rule to end just before this occurrence
      // and create a new event starting from this date. Its first date is this
      // one, not the original series' first, which would show earlier dates twice.
      const newStart = times.start ?? occurrence?.start ?? event.start_time;
      const newEnd = times.end ?? occurrence?.end ?? event.end_time;
      const untilBefore = await untilDayBefore(event.classroom_id, occurrenceDate);

      // Links and overrides are both stored per occurrence date, so the split
      // has to divide them too: everything from this date on belongs to the new
      // event, and the dates before it stay behind. One boundary for both, at
      // midnight UTC — the normalisation the link writes already use, and the
      // one an override needs as well, since an override's `date` carries the
      // occurrence's time of day and would fall the wrong side of a bare
      // instant comparison.
      const splitFrom = normalizeDate(occurrenceDate);

      return getPrisma().$transaction(async tx => {
        // Update original event to end before this occurrence
        await tx.calendarEvent.update({
          where: { id: eventId },
          data: {
            recurrence_rule: {
              ...toInputJsonObject(event.recurrence_rule),
              until: untilBefore,
            },
          },
        });

        // Create new event starting from this occurrence
        const newEvent = await tx.calendarEvent.create({
          data: {
            classroom_id: event.classroom_id,
            created_by: event.created_by,
            event_type: eventData.event_type || event.event_type,
            title: eventData.title || event.title,
            description: descriptionWithMeetingText(
              link,
              eventData.description !== undefined ? eventData.description : event.description,
              event.description
            ),
            start_time: newStart,
            end_time: newEnd,
            location: eventData.location !== undefined ? eventData.location : event.location,
            // A cleared field clears the link here too; only a write that does
            // not mention the link carries the old one over.
            meeting_link: link ? link.meetingLink : event.meeting_link,
            is_recurring: eventData.is_recurring ?? event.is_recurring,
            recurrence_rule: toNullableJsonInput(
              eventData.recurrence_rule ?? toInputJsonObject(event.recurrence_rule)
            ),
          },
        });

        // A NULL occurrence_date never matches `gte`, so the undated bucket
        // stays with the original event — which is where a non-recurring
        // event's links live.
        const laterOccurrences = {
          event_id: eventId,
          occurrence_date: { gte: splitFrom },
        };
        const moveToNewEvent = { event_id: newEvent.id };

        await tx.calendarEventPageLink.updateMany({
          where: laterOccurrences,
          data: moveToNewEvent,
        });
        await tx.calendarEventSlideLink.updateMany({
          where: laterOccurrences,
          data: moveToNewEvent,
        });
        await tx.calendarEventAssignmentLink.updateMany({
          where: laterOccurrences,
          data: moveToNewEvent,
        });

        // The overrides for those dates go with them. Left behind they would
        // hang off a series that no longer reaches their date — invisible, and
        // a cancelled occurrence would quietly come back on the new event.
        await tx.calendarEventOverride.updateMany({
          where: { event_id: eventId, date: { gte: splitFrom } },
          data: moveToNewEvent,
        });
        await dropReplacedOnDate(tx);

        return { id: newEvent.id, updated_fields: [...seriesFields] };
      });
    }

    case 'all': {
      // Update the entire event template. When the caller didn't address
      // recurrence at all (is_recurring undefined), leave recurrence_rule
      // untouched — forcing JsonNull here would wipe a recurring series on a
      // partial (e.g. title-only) update while is_recurring stayed true.
      return getPrisma().$transaction(async tx => {
        const updated = await tx.calendarEvent.update({
          where: { id: eventId },
          data: {
            event_type: eventData.event_type,
            title: eventData.title,
            description: descriptionWithMeetingText(link, eventData.description, event.description),
            start_time: times.start,
            end_time: times.end,
            location: eventData.location,
            meeting_link: link?.meetingLink,
            is_recurring: eventData.is_recurring,
            recurrence_rule:
              eventData.is_recurring === undefined
                ? undefined
                : eventData.is_recurring
                  ? toNullableJsonInput(eventData.recurrence_rule)
                  : Prisma.JsonNull,
          },
        });
        await dropReplacedOnDate(tx);

        return { id: updated.id, updated_fields: [...seriesFields] };
      });
    }

    default:
      throw new Error(`Invalid edit scope: ${editScope}`);
  }
};

/**
 * Delete a recurring event with scope handling
 * @param {number} eventId - The event ID
 * @param {string} editScope - 'this_only', 'this_and_future', or 'all'
 * @param {Date} occurrenceDate - The date of the specific occurrence being deleted
 */
export const deleteEventWithScope = async (
  eventId: string,
  editScope: CalendarEditScope,
  occurrenceDate: Date
) => {
  const event = await getPrisma().calendarEvent.findUnique({
    where: { id: eventId },
    include: { overrides: true },
  });

  if (!event) {
    throw new Error('Event not found');
  }

  switch (editScope) {
    case 'this_only': {
      // Create a cancellation override for this specific occurrence
      const existingOverride = overrideForDate(event.overrides, occurrenceDate);

      if (existingOverride) {
        await getPrisma().calendarEventOverride.update({
          where: { id: existingOverride.id },
          data: { is_cancelled: true },
        });
      } else {
        await getPrisma().calendarEventOverride.create({
          data: {
            event_id: eventId,
            date: occurrenceDate,
            is_cancelled: true,
          },
        });
      }
      return { cancelled: true, occurrenceDate };
    }

    case 'this_and_future': {
      // Update the recurrence rule to end just before this occurrence
      const untilBefore = await untilDayBefore(event.classroom_id, occurrenceDate);

      // The occurrences from this date on are gone, so their per-date rows go
      // with them. One boundary at midnight UTC for links AND overrides: an
      // override's `date` carries the occurrence's time of day, so comparing it
      // against the bare instant would spare the ones earlier in the same day.
      // The undated bucket (NULL occurrence_date) is not matched by `gte`.
      const deleteFrom = normalizeDate(occurrenceDate);
      const laterOccurrences = {
        event_id: eventId,
        occurrence_date: { gte: deleteFrom },
      };

      return getPrisma().$transaction(async tx => {
        // Also delete any overrides on or after this date
        await tx.calendarEventOverride.deleteMany({
          where: {
            event_id: eventId,
            date: { gte: deleteFrom },
          },
        });

        await tx.calendarEventPageLink.deleteMany({ where: laterOccurrences });
        await tx.calendarEventSlideLink.deleteMany({ where: laterOccurrences });
        await tx.calendarEventAssignmentLink.deleteMany({ where: laterOccurrences });

        return tx.calendarEvent.update({
          where: { id: eventId },
          data: {
            recurrence_rule: {
              ...toInputJsonObject(event.recurrence_rule),
              until: untilBefore,
            },
          },
        });
      });
    }

    case 'all': {
      // Delete the entire event (cascade will delete overrides)
      return getPrisma().calendarEvent.delete({
        where: { id: eventId },
      });
    }

    default:
      throw new Error(`Invalid edit scope: ${editScope}`);
  }
};

/**
 * Get a single calendar event by ID
 */
export const getEventById = async (eventId: string) => {
  return withLogins(
    await getPrisma().calendarEvent.findUnique({
      where: { id: eventId },
      include: {
        creator: {
          select: {
            id: true,
            name: true,
            image: true,
            ...GIT_IDENTITY,
          },
        },
        overrides: true,
      },
    })
  );
};

/**
 * Create an override for a specific occurrence of a recurring event
 */
export const createOverride = async (
  eventId: string,
  date: Date | string,
  overrideData: CalendarOverrideData
) => {
  const { is_cancelled, new_start_time, new_end_time, new_location, new_meeting_link } =
    overrideData;
  // Only the link of pasted text is kept here.
  const link = await decideMeetingLink(new_meeting_link, () => null);

  return getPrisma().calendarEventOverride.create({
    data: {
      event_id: eventId,
      date: new Date(date),
      is_cancelled: is_cancelled || false,
      new_start_time: toOptionalDate(new_start_time, true),
      new_end_time: toOptionalDate(new_end_time, true),
      new_location,
      new_meeting_link: link?.meetingLink,
    },
  });
};

/**
 * Update an existing override
 */
export const updateOverride = async (overrideId: string, overrideData: CalendarOverrideData) => {
  const { is_cancelled, new_start_time, new_end_time, new_location, new_meeting_link } =
    overrideData;
  // Only the link of pasted text is kept here.
  const link = await decideMeetingLink(new_meeting_link, () => null);

  return getPrisma().calendarEventOverride.update({
    where: { id: overrideId },
    data: {
      is_cancelled,
      new_start_time: toOptionalDate(new_start_time),
      new_end_time: toOptionalDate(new_end_time),
      new_location,
      new_meeting_link: link?.meetingLink,
    },
  });
};

/**
 * Delete an override
 */
export const deleteOverride = async (overrideId: string) => {
  return getPrisma().calendarEventOverride.delete({
    where: { id: overrideId },
  });
};

/**
 * Get all events created by a specific user
 */
export const getUserEvents = async (userId: string, classroomId: string) => {
  return getPrisma().calendarEvent.findMany({
    where: {
      created_by: userId,
      classroom_id: classroomId,
    },
    include: {
      overrides: true,
    },
    orderBy: {
      start_time: 'asc',
    },
  });
};

/**
 * Update resource links for a calendar event
 * For recurring events, links are stored per-occurrence using occurrence_date
 * @param {string} eventId - The calendar event ID
 * @param {string} classroomId - The classroom ID for validation
 * @param {object} linkData - Object containing pageIds, slideIds, assignmentIds arrays
 * @param {Date|null} occurrenceDate - For recurring events, the specific occurrence date
 * @param {object|null} featured - Which of those links the month view shows under the event on
 *   this date, as `{ kind, id }`. At most one, across all three kinds. A ref naming something
 *   this write is not linking is dropped silently rather than refused — see `resolveFeaturedLink`.
 * @returns {object} `linked`: how many links of each kind this write created, once the ids that
 *   did not validate were dropped. The web actions' audit rows record these counts.
 *
 * Where the classroom's quizzes are hidden (`entitlement.quizzesVisible`) the calendar read drops
 * links to quiz assignments, so an edit made there saves without them. This write leaves such a
 * link on this date in place instead of deleting it, and adds no new one, so the date's quiz
 * links are back as they were when quizzes show again.
 */
export const updateEventLinks = async (
  eventId: string,
  classroomId: string,
  linkData: { pageIds?: string[]; slideIds?: string[]; assignmentIds?: string[] },
  occurrenceDate: Date | null = null,
  featured: FeaturedLinkRef | null = null
) => {
  const { pageIds = [], slideIds = [], assignmentIds = [] } = linkData;

  // The TARGET has to be in this classroom too, not just the resources being
  // linked. Without this the id checks below would happily rewrite another
  // classroom's event — deleting its links for that date and writing this
  // classroom's in their place — for anyone holding an id.
  //
  // This is the EARLY refusal: it fails before the validation queries and
  // before a transaction is opened. The authoritative check is the same
  // question asked again under the row lock inside the transaction, which is
  // where a concurrent delete would otherwise slip through.
  const target = await getPrisma().calendarEvent.findFirst({
    where: { id: eventId, classroom_id: classroomId },
    select: { id: true },
  });

  if (!target) {
    throw new Error('Calendar event not found in this classroom');
  }

  // Normalize occurrence_date for storage (date-only, no time)
  const normalizedDate = occurrenceDate
    ? new Date(new Date(occurrenceDate).toISOString().split('T')[0])
    : null;

  // Validate all resources belong to this classroom. An assignment belongs to
  // one through its module: quiz and form assignments have no repository.
  // Alongside, how many quiz links this date already holds — the one fact the
  // quiz rule below needs about what is stored.
  const [pages, slides, assignments, storedQuizLinks] = await Promise.all([
    pageIds.length > 0
      ? getPrisma().page.findMany({
          where: { id: { in: pageIds }, classroom_id: classroomId },
          select: { id: true },
        })
      : [],
    slideIds.length > 0
      ? getPrisma().slide.findMany({
          where: { id: { in: slideIds }, classroom_id: classroomId },
          select: { id: true },
        })
      : [],
    assignmentIds.length > 0
      ? getPrisma().assignment.findMany({
          where: { id: { in: assignmentIds }, module: { classroom_id: classroomId } },
          select: { id: true, type: true },
        })
      : [],
    getPrisma().calendarEventAssignmentLink.count({
      where: { event_id: eventId, occurrence_date: normalizedDate, assignment: { type: 'QUIZ' } },
    }),
  ]);

  // The count above runs on every save: even one that links no assignment has
  // to keep the stored quiz links where quizzes are hidden. The entitlement
  // lookup is asked only when a quiz link is part of this write, as one being
  // added or one already stored on this date. Asked before the transaction,
  // not inside it: the star below is resolved against the ids that survive
  // this rule.
  const quizzesHidden =
    (storedQuizLinks > 0 || assignments.some(a => a.type === 'QUIZ')) &&
    !(await entitlementService.quizzesVisible(classroomId));

  // Only use validated IDs (filter out any that don't belong to this classroom).
  // A quiz assignment is dropped the same way where quizzes are hidden.
  const validPageIds = pages.map(p => p.id);
  const validSlideIds = slides.map(s => s.id);
  const validAssignmentIds = assignments
    .filter(a => !(quizzesHidden && a.type === 'QUIZ'))
    .map(a => a.id);

  // The star is resolved against the VALIDATED lists, so an id this write is
  // not actually linking — including one from another classroom, already
  // dropped above — cannot carry it.
  const featuredLink = resolveFeaturedLink(featured, {
    pageIds: validPageIds,
    slideIds: validSlideIds,
    assignmentIds: validAssignmentIds,
  });

  return getPrisma().$transaction(async tx => {
    // Take the parent event's row lock BEFORE anything else in here, and take
    // it as the real existence check.
    //
    // Two jobs, one statement. The first is the star: at most one link row per
    // (event, date) may carry it, and that rule spans three tables, so no
    // unique index can hold it on its own (the partial indexes the migration
    // adds only cover one table each). Under Read Committed two concurrent
    // saves of the same event would not see each other's uncommitted rows and
    // could each insert a star into a different table. Locking the event row
    // first makes them queue: the second save starts after the first has
    // committed and rewritten the date's links, so it rewrites a state it can
    // see.
    //
    // The second is the gap between the findFirst above and this transaction.
    // An event deleted in that window — or moved to another classroom — left
    // the inserts below to fail on a foreign key, which reaches the user as a
    // 500 about a constraint. Asking here, under the lock, with the SAME
    // classroom condition, turns that race into the refusal the caller already
    // handles.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM calendar_events
      WHERE id = ${eventId} AND classroom_id = ${classroomId}
      FOR UPDATE
    `;

    if (locked.length === 0) {
      throw new Error('Calendar event not found in this classroom');
    }

    // Delete existing links for this event/occurrence combination
    await tx.calendarEventPageLink.deleteMany({
      where: { event_id: eventId, occurrence_date: normalizedDate },
    });
    await tx.calendarEventSlideLink.deleteMany({
      where: { event_id: eventId, occurrence_date: normalizedDate },
    });
    // Where quizzes are hidden the caller never saw this date's quiz links, so
    // leaving them out of the save is not a request to remove them.
    await tx.calendarEventAssignmentLink.deleteMany({
      where: {
        event_id: eventId,
        occurrence_date: normalizedDate,
        ...(quizzesHidden ? { assignment: { type: { not: 'QUIZ' } } } : {}),
      },
    });

    // A kept quiz link may hold this date's star. A save that stars something
    // else takes it over: one star per date, and the partial unique index on
    // this table would refuse a second starred assignment row. Cleared before
    // the inserts below for that reason.
    if (quizzesHidden && featuredLink) {
      await tx.calendarEventAssignmentLink.updateMany({
        where: {
          event_id: eventId,
          occurrence_date: normalizedDate,
          featured: true,
          assignment: { type: 'QUIZ' },
        },
        data: { featured: false },
      });
    }

    // Create new links (only for validated IDs, preserving order)
    if (validPageIds.length > 0) {
      await tx.calendarEventPageLink.createMany({
        data: validPageIds.map((id, idx) => ({
          event_id: eventId,
          page_id: id,
          occurrence_date: normalizedDate,
          order: idx,
          featured: isFeaturedLinkRow(featuredLink, 'page', id),
        })),
      });
    }
    if (validSlideIds.length > 0) {
      await tx.calendarEventSlideLink.createMany({
        data: validSlideIds.map((id, idx) => ({
          event_id: eventId,
          slide_id: id,
          occurrence_date: normalizedDate,
          order: idx,
          featured: isFeaturedLinkRow(featuredLink, 'slide', id),
        })),
      });
    }
    if (validAssignmentIds.length > 0) {
      // Kept quiz links keep their order, and the new rows go after them: the
      // read sorts on `order` alone, so starting again at 0 would tie with the
      // kept rows and leave the two to interleave when quizzes show again.
      // After the delete above, the kept rows are all this bucket holds.
      let firstOrder = 0;
      if (quizzesHidden) {
        const kept = await tx.calendarEventAssignmentLink.aggregate({
          where: { event_id: eventId, occurrence_date: normalizedDate },
          _max: { order: true },
        });
        firstOrder = (kept._max.order ?? -1) + 1;
      }
      await tx.calendarEventAssignmentLink.createMany({
        data: validAssignmentIds.map((id, idx) => ({
          event_id: eventId,
          assignment_id: id,
          occurrence_date: normalizedDate,
          order: firstOrder + idx,
          featured: isFeaturedLinkRow(featuredLink, 'assignment', id),
        })),
      });
    }

    return {
      success: true,
      linked: {
        pages: validPageIds.length,
        slides: validSlideIds.length,
        assignments: validAssignmentIds.length,
      },
    };
  });
};

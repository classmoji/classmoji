/**
 * Saving ONE date of a repeating event from the web form, against a REAL
 * Postgres: what the edit modal submits goes through each calendar's own
 * action and the real service, and is read back from the calendar. Both
 * calendars are run: the owner/teacher one and the assistant one.
 *
 * Only the gate, the refusal rows and the audit writer are stood in for.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildMovePayload,
  buildScopedEventData,
  type CalendarEditScope,
} from '~/components/features/calendar/eventScope';

const state = vi.hoisted(() => ({
  classroom: null as null | { id: string },
  userId: '',
  role: 'OWNER',
  audit: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: async () => ({
    userId: state.userId,
    classroom: state.classroom,
    membership: { role: state.role },
  }),
  assertClassroomMutationAllowed: () => {},
  addClassroomAuditLog: state.audit,
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMutationRefusal: async () => {},
  recordRefusal: async () => {},
}));
vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: async () => true,
  quizzesVisibleOrThrow: async () => true,
}));
// The pages' views only need to import.
vi.mock('@classmoji/ui-components', () => ({ useCallout: () => ({}), Button: () => null }));
vi.mock('~/utils/calendar.server', () => ({}));
vi.mock('~/utils/classroomStatusModals', () => ({ useClassroomStatusModals: () => ({}) }));
vi.mock('antd', () => ({ Modal: () => null }));
vi.mock('@ant-design/icons', () => ({ PlusOutlined: () => null }));
vi.mock('~/components/features/calendar/CourseCalendar', () => ({ default: () => null }));
vi.mock('~/components/features/calendar/CalendarSubscriptionCard', () => ({ default: () => null }));
vi.mock('~/components/features/calendar/AddEventModal', () => ({ default: () => null }));
vi.mock('~/components/features/calendar/EditEventModal', () => ({ default: () => null }));
vi.mock('~/components/features/calendar/EventCard', () => ({ default: () => null }));
vi.mock('~/components/features/calendar/EventLinks', () => ({ default: () => null }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const DATE = '2026-09-28';
const at = (day: string, time: string) => new Date(`${day}T${time}:00.000Z`);
const NO_LINKS = { linkedPageIds: [], linkedSlideIds: [], linkedAssignmentIds: [] };

interface Row {
  id: string;
  title: string;
  description?: string | null;
  event_type: string;
  start_time: Date;
  end_time: Date;
  location?: string | null;
  meeting_link?: string | null;
  occurrence_date?: Date;
  recurrence_rule?: unknown;
  is_recurring?: boolean;
}

describe.skipIf(!RUN).each([
  ['admin', 'OWNER'],
  ['assistant', 'ASSISTANT'],
] as const)('one date saved from the %s calendar (integration)', (calendar, role) => {
  const suite = randomUUID().slice(0, 8);
  let orgId = '';
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let service: (typeof import('@classmoji/services'))['ClassmojiService']['calendar'];
  let action: (args: never) => Promise<unknown>;

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    service = (await import('@classmoji/services')).ClassmojiService.calendar;
    action = (
      calendar === 'admin'
        ? await import('../route.tsx')
        : await import('../../assistant.$class_.calendar/route.tsx')
    ).action as never;
    orgId = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: `webcal-${suite}`, login: `webcal-${suite}` },
      })
    ).id;
    state.classroom = await prisma.classroom.create({
      data: {
        slug: `webcal-${suite}`,
        git_org_id: orgId,
        name: `Web calendar ${suite}`,
        content_namespace: `webcal-${suite}`,
        content_repo: `content-webcal-${suite}`,
      },
    });
    state.userId = (
      await prisma.user.create({
        data: { email: `webcal-${suite}@example.test`, name: 'Calendar Staff' },
      })
    ).id;
    state.role = role;
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } });
    if (state.userId) await prisma.user.delete({ where: { id: state.userId } });
  });

  beforeEach(() => state.audit.mockClear());

  const makeSeries = async () =>
    (
      await service.createEvent(state.classroom!.id, state.userId, {
        event_type: 'OFFICE_HOURS',
        title: 'Office hours',
        description: 'Drop in',
        location: 'Room 1',
        start_time: at('2026-09-21', '14:00'),
        end_time: at('2026-09-21', '15:00'),
        is_recurring: true,
        recurrence_rule: { days: ['monday'], until: '2026-10-05' },
      })
    ).id;

  const shown = async () =>
    (
      (await service.getClassroomCalendar(
        state.classroom!.id,
        at('2026-09-01', '00:00'),
        at('2026-10-31', '00:00')
      )) as unknown as Row[]
    ).sort((a, b) => a.start_time.getTime() - b.start_time.getTime());
  const rowsOf = async (...ids: string[]) => (await shown()).filter(e => ids.includes(e.id));
  const eventIds = async () =>
    (
      await prisma.calendarEvent.findMany({
        where: { classroom_id: state.classroom!.id },
        select: { id: true },
      })
    ).map(e => e.id);
  const dateOf = async (id: string) =>
    (await rowsOf(id)).find(e => e.occurrence_date?.toISOString().startsWith(DATE))!;

  const submit = async (eventId: string, eventData: Record<string, unknown>) => {
    const body = new FormData();
    body.append('intent', 'update');
    body.append('eventId', eventId);
    body.append('eventData', JSON.stringify(eventData));
    const request = new Request('http://localhost/calendar', { method: 'POST', body });
    return (await action({ request, params: { class: `webcal-${suite}` } } as never)) as {
      data: { success: boolean; error?: string };
      init: { status?: number } | null;
    };
  };

  /** What the modal sends: every field as the date shows it, with the user's changes. */
  const save = (row: Row, changes: Record<string, unknown>, scope: CalendarEditScope) =>
    submit(
      row.id,
      buildScopedEventData(
        {
          event_type: row.event_type,
          title: row.title,
          description: row.description || null,
          start_time: row.start_time.toISOString(),
          end_time: row.end_time.toISOString(),
          location: row.location || null,
          meeting_link: row.meeting_link || null,
          is_recurring: true,
          recurrence_rule: row.recurrence_rule,
          ...changes,
        },
        scope,
        row.occurrence_date!.toISOString(),
        NO_LINKS
      )
    );
  const fields = () => state.audit.mock.calls.at(-1)?.[0].metadata.fields;

  it('renames that date only, and records only what was stored', async () => {
    const id = await makeSeries();
    const answer = await save(
      await dateOf(id),
      { title: 'Exam review', description: 'Past papers' },
      'this_only'
    );

    expect(answer.data.success).toBe(true);
    expect((await rowsOf(id)).map(r => [r.title, r.description])).toEqual([
      ['Office hours', 'Drop in'],
      ['Exam review', 'Past papers'],
      ['Office hours', 'Drop in'],
    ]);
    expect([...fields()].sort()).toEqual(['description', 'title']);
  });

  it.each(['all', 'this_and_future'] as const)(
    "'%s' saved from a changed date leaves that date's own text and type on that date",
    async scope => {
      const id = await makeSeries();
      const before = await eventIds();
      // Set by an owner: an assistant may not choose the type.
      await service.updateEventWithScope(
        id,
        {
          title: 'Exam review',
          description: 'Past papers',
          event_type: 'LAB',
          location: 'Hall',
          start_time: at(DATE, '18:00'),
          end_time: at(DATE, '19:00'),
        },
        'this_only',
        at(DATE, '14:00')
      );
      const answer = await save(
        await dateOf(id),
        { meeting_link: 'https://zoom.us/j/123456789' },
        scope
      );

      expect(answer.data).toEqual({ success: true });
      const created = (await eventIds()).filter(other => !before.includes(other));
      expect(created).toHaveLength(scope === 'all' ? 0 : 1);
      const link = 'https://zoom.us/j/123456789';
      expect(
        (await rowsOf(id, ...created)).map(r => [
          r.start_time.toISOString().slice(0, 16),
          r.title,
          r.description,
          r.event_type,
          r.location,
          r.meeting_link,
        ])
      ).toEqual([
        [
          '2026-09-21T14:00',
          'Office hours',
          'Drop in',
          'OFFICE_HOURS',
          'Room 1',
          scope === 'all' ? link : null,
        ],
        [`${DATE}T18:00`, 'Exam review', 'Past papers', 'LAB', 'Hall', link],
        ['2026-10-05T14:00', 'Office hours', 'Drop in', 'OFFICE_HOURS', 'Room 1', link],
      ]);
      expect(fields()).toContain('meeting_link');
      expect(fields()).not.toContain('title');
    }
  );

  it("'all' with a new time moves every date, the ones before it included", async () => {
    const id = await makeSeries();
    await save(
      await dateOf(id),
      { start_time: at(DATE, '16:00').toISOString(), end_time: at(DATE, '17:00').toISOString() },
      'all'
    );
    expect((await rowsOf(id)).map(r => r.start_time)).toEqual([
      at('2026-09-21', '16:00'),
      at(DATE, '16:00'),
      at('2026-10-05', '16:00'),
    ]);
  });

  it('reads an older row that holds only a start time as the date shows it', async () => {
    const id = await makeSeries();
    await prisma.calendarEventOverride.create({
      data: { event_id: id, date: at(DATE, '14:00'), new_start_time: at(DATE, '18:00') },
    });
    const row = await dateOf(id);
    // Untouched: the date's own time stays its own.
    await save(row, { location: 'Room 9' }, 'all');
    expect((await rowsOf(id)).map(r => r.start_time.getUTCHours())).toEqual([14, 18, 14]);
    // Changed: the times are one value, so the series takes both.
    await save(await dateOf(id), { end_time: at(DATE, '19:30').toISOString() }, 'all');
    expect((await rowsOf(id)).map(r => r.end_time.toISOString().slice(11, 16))).toEqual(
      Array(3).fill('19:30')
    );
  });

  it('an event that stops repeating keeps what the form showed', async () => {
    const id = await makeSeries();
    await submit(
      id,
      buildScopedEventData(
        {
          title: 'Exam review',
          start_time: at(DATE, '14:00').toISOString(),
          end_time: at(DATE, '15:00').toISOString(),
        },
        'this_only',
        at(DATE, '14:00').toISOString(),
        NO_LINKS
      )
    );
    await save(await dateOf(id), { is_recurring: false, recurrence_rule: null }, 'all');

    expect(await rowsOf(id)).toMatchObject([
      { title: 'Exam review', start_time: at(DATE, '14:00') },
    ]);
  });

  it('records a split even when it changed no field', async () => {
    const id = await makeSeries();
    await submit(id, { editScope: 'this_and_future', occurrenceDate: at(DATE, '14:00') });
    expect(state.audit).toHaveBeenCalledTimes(1);
  });

  it('answers a cancelled date with the reason', async () => {
    const id = await makeSeries();
    const row = await dateOf(id);
    await service.deleteEventWithScope(id, 'this_only', at(DATE, '14:00'));
    const answer = await save(row, { title: 'Exam review' }, 'this_only');

    expect(answer.init?.status).toBe(400);
    expect(answer.data.error).toMatch(/cancelled/);
  });

  it('a drag stores the new time and nothing else', async () => {
    const id = await makeSeries();
    await submit(
      id,
      buildMovePayload(await dateOf(id), at(DATE, '16:00'), at(DATE, '17:00')) as never
    );

    expect((await dateOf(id)).start_time).toEqual(at(DATE, '16:00'));
    expect([...fields()].sort()).toEqual(['end_time', 'start_time']);
    const [stored] = await prisma.calendarEventOverride.findMany({ where: { event_id: id } });
    expect(stored.new_location).toBeNull();
  });

  it('answers a cleared location with the reason, and stores nothing', async () => {
    const id = await makeSeries();
    const answer = await save(
      await dateOf(id),
      { title: 'Exam review', location: null },
      'this_only'
    );

    expect(answer.init?.status).toBe(400);
    expect(answer.data.error).toMatch(/location/);
    expect((await dateOf(id)).title).toBe('Office hours');
    expect(state.audit).not.toHaveBeenCalled();
  });
});

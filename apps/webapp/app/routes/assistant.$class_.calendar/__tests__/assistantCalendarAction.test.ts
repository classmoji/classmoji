/**
 * The assistant calendar action's own gates.
 *
 * This route serves assistants only, so every caller it admits is subject to
 * the office-hours limit — there is no `isAdmin` branch to fall through. The
 * limit has to hold on UPDATE as well as create, or it is only as strong as the
 * create form: add office hours, then change the type.
 *
 * The same policy is applied by the admin action (which serves this screen to
 * owners and teachers as well) and by the MCP calendar tools. All three ask the
 * same dependency-free module, which is NOT mocked here, so this asserts the
 * real decision rather than a copy of it.
 *
 * Each write it makes is recorded with the rows the owner/teacher calendar
 * writes for the same write (`calendarAudit.ts`), with the assistant's role.
 *
 * The last block pins the loader's link picker: no quiz assignment on offer
 * where the classroom's quizzes are hidden.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  loadQuizzesVisible: vi.fn(),
  assignmentFindMany: vi.fn(),
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  updateEventWithScope: vi.fn(),
  updateEventLinks: vi.fn(),
  deleteEvent: vi.fn(),
  deleteEventWithScope: vi.fn(),
  getEventById: vi.fn(),
  addClassroomAuditLog: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));

vi.mock('~/utils/classroomProFlag.server', () => ({
  loadQuizzesVisible: (...a: unknown[]) => mocks.loadQuizzesVisible(...a),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    calendar: {
      createEvent: (...a: unknown[]) => mocks.createEvent(...a),
      updateEvent: (...a: unknown[]) => mocks.updateEvent(...a),
      updateEventWithScope: (...a: unknown[]) => mocks.updateEventWithScope(...a),
      updateEventLinks: (...a: unknown[]) => mocks.updateEventLinks(...a),
      deleteEvent: (...a: unknown[]) => mocks.deleteEvent(...a),
      deleteEventWithScope: (...a: unknown[]) => mocks.deleteEventWithScope(...a),
      getEventById: (...a: unknown[]) => mocks.getEventById(...a),
      getClassroomCalendar: vi.fn(),
    },
  },
}));

const { ASSISTANT_EVENT_TYPE_MESSAGE, CalendarMeetingLinkError, MEETING_LINK_MESSAGE } =
  await import('@classmoji/services/calendar-policy');

vi.mock('@classmoji/database', () => ({
  default: () => ({
    page: { findMany: vi.fn(async () => []) },
    slide: { findMany: vi.fn(async () => []) },
    assignment: { findMany: (...a: unknown[]) => mocks.assignmentFindMany(...a) },
  }),
}));

// The view layer only needs to import; every calendar module the route pulls in
// at runtime is stubbed, or this node test drags antd and a React tree with it.
vi.mock('@classmoji/ui-components', () => ({ useCallout: () => ({ show: vi.fn() }) }));
vi.mock('~/utils/calendar.server', () => ({
  buildCalendarUrl: () => 'webcal://example.test/cal.ics',
  getCalendarDateRange: () => ({ start: new Date(0), end: new Date(0) }),
}));
vi.mock('~/utils/classroomStatusModals', () => ({
  useClassroomStatusModals: () => ({ showStatusErrorFromResponse: vi.fn() }),
}));
vi.mock('antd', () => ({ Button: () => null, Modal: () => null }));
vi.mock('@ant-design/icons', () => ({ PlusOutlined: () => null }));
vi.mock('~/components/features/calendar/CourseCalendar', () => ({ default: () => null }));
vi.mock('~/components/features/calendar/CalendarSubscriptionCard', () => ({ default: () => null }));
vi.mock('~/components/features/calendar/AddEventModal', () => ({ default: () => null }));
vi.mock('~/components/features/calendar/EditEventModal', () => ({ default: () => null }));
vi.mock('~/components/features/calendar/EventCard', () => ({ default: () => null }));
vi.mock('~/components/features/calendar/EventLinks', () => ({ default: () => null }));
vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  return {
    data: actual.data,
    useFetcher: () => ({ submit: vi.fn() }),
    useParams: () => ({ class: 'cs52-26f' }),
  };
});

const route = await import('../route.tsx');

const CLASS_SLUG = 'cs52-26f';
const CLASSROOM = { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE' };

const submit = (body: Record<string, string>) => {
  const formData = new FormData();
  for (const [key, value] of Object.entries(body)) formData.append(key, value);
  return route.action({
    params: { class: CLASS_SLUG },
    request: new Request(`http://localhost/assistant/${CLASS_SLUG}/calendar`, {
      method: 'POST',
      body: formData,
    }),
  } as unknown as Parameters<typeof route.action>[0]) as Promise<{
    data?: { error?: string };
    init?: { status?: number };
  }>;
};

/** The assistant's own office-hours event, as the action loads it. */
const ownOfficeHours = (over: Record<string, unknown> = {}) => ({
  id: 'event-1',
  classroom_id: 'class-1',
  created_by: 'ta-1',
  event_type: 'OFFICE_HOURS',
  title: 'Office hours',
  ...over,
});

/** The scoped write, which answers with the event it landed on and what it stored. */
const scopedWriteLandsOn = (id: string) =>
  mocks.updateEventWithScope.mockImplementation(async (_id: string, updates: object) => ({
    id,
    updated_fields: Object.keys(updates),
  }));

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  scopedWriteLandsOn('event-1');
  mocks.assertClassroomAccess.mockResolvedValue({
    userId: 'ta-1',
    classroom: CLASSROOM,
    membership: { id: 'm-2', role: 'ASSISTANT' },
  });
  mocks.createEvent.mockResolvedValue({ id: 'event-new' });
  mocks.getEventById.mockResolvedValue(ownOfficeHours());
  mocks.loadQuizzesVisible.mockResolvedValue(true);
  mocks.assignmentFindMany.mockResolvedValue([]);
});

describe('the office-hours limit holds on create', () => {
  it('refuses another event type', async () => {
    const response = await submit({
      intent: 'create',
      eventData: JSON.stringify({ event_type: 'LECTURE', title: 'Lecture 4' }),
    });

    expect(response.init?.status).toBe(403);
    expect(response.data?.error).toBe(ASSISTANT_EVENT_TYPE_MESSAGE);
    expect(mocks.createEvent).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('allows office hours', async () => {
    await submit({
      intent: 'create',
      eventData: JSON.stringify({ event_type: 'OFFICE_HOURS', title: 'OH' }),
    });

    expect(mocks.createEvent).toHaveBeenCalled();
  });
});

describe('the office-hours limit holds on update', () => {
  it('refuses retyping an office-hours event as a lecture', async () => {
    const response = await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({ title: 'Office hours', event_type: 'LECTURE' }),
    });

    expect(response.init?.status).toBe(403);
    expect(response.data?.error).toBe(ASSISTANT_EVENT_TYPE_MESSAGE);
    expect(mocks.updateEvent).not.toHaveBeenCalled();
    expect(mocks.updateEventWithScope).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('allows an edit that leaves the type alone', async () => {
    await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({ title: 'Office hours (moved)', location: 'ECSC 004' }),
    });

    expect(mocks.updateEvent).toHaveBeenCalled();
  });

  it('allows re-sending the type the event already has', async () => {
    await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({ title: 'Office hours', event_type: 'OFFICE_HOURS' }),
    });

    expect(mocks.updateEvent).toHaveBeenCalled();
  });

  it('lets an assistant move an event somebody else retyped back to office hours', async () => {
    mocks.getEventById.mockResolvedValue(ownOfficeHours({ event_type: 'LECTURE' }));

    await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({ title: 'Office hours', event_type: 'OFFICE_HOURS' }),
    });

    expect(mocks.updateEvent).toHaveBeenCalled();
  });
});

describe('a refused meeting link reaches the user', () => {
  it('answers a create with the message, not a 500', async () => {
    mocks.createEvent.mockRejectedValue(new CalendarMeetingLinkError());

    const response = await submit({
      intent: 'create',
      eventData: JSON.stringify({
        event_type: 'OFFICE_HOURS',
        title: 'OH',
        meeting_link: 'Meeting ID: 912 3456 7890',
      }),
    });

    expect(response.init?.status).toBe(400);
    expect(response.data?.error).toBe(MEETING_LINK_MESSAGE);
  });

  it('answers an update the same way', async () => {
    mocks.updateEvent.mockRejectedValue(new CalendarMeetingLinkError());

    const response = await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({ title: 'Office hours', meeting_link: 'See Canvas' }),
    });

    expect(response.init?.status).toBe(400);
    expect(response.data?.error).toBe(MEETING_LINK_MESSAGE);
  });
});

describe('resource links follow the scope here too', () => {
  it.each(['all', 'this_and_future'])('ignores link keys sent with a %s edit', async scope => {
    scopedWriteLandsOn('event-2');

    await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({
        title: 'Office hours',
        editScope: scope,
        occurrenceDate: '2026-09-28T00:00:00.000Z',
        linkedPageIds: ['p-1'],
      }),
    });

    expect(mocks.updateEventLinks).not.toHaveBeenCalled();
  });

  it('writes them for a this-only edit, against the event the service returned', async () => {
    scopedWriteLandsOn('event-2');

    await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({
        title: 'Office hours',
        editScope: 'this_only',
        occurrenceDate: '2026-09-28T00:00:00.000Z',
        linkedPageIds: ['p-1'],
      }),
    });

    expect(mocks.updateEventLinks).toHaveBeenCalledWith(
      'event-2',
      'class-1',
      { pageIds: ['p-1'], slideIds: [], assignmentIds: [] },
      new Date('2026-09-28T00:00:00.000Z'),
      null
    );
  });

  it('carries the starred link to the same write', async () => {
    scopedWriteLandsOn('event-2');

    await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({
        title: 'Office hours',
        editScope: 'this_only',
        occurrenceDate: '2026-09-28T00:00:00.000Z',
        linkedPageIds: ['p-1'],
        featuredKind: 'page',
        featuredId: 'p-1',
      }),
    });

    expect(mocks.updateEventLinks.mock.calls[0][4]).toEqual({ kind: 'page', id: 'p-1' });
  });

  it('keeps the star out of the event write, as it keeps the link ids out', async () => {
    await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({
        title: 'Office hours',
        linkedPageIds: ['p-1'],
        featuredKind: 'page',
        featuredId: 'p-1',
      }),
    });

    expect(Object.keys(mocks.updateEvent.mock.calls[0][1] as Record<string, unknown>)).toEqual([
      'title',
    ]);
  });
});

describe('an event still has to be this assistant’s own, in this classroom', () => {
  it('refuses another classroom’s event', async () => {
    mocks.getEventById.mockResolvedValue(ownOfficeHours({ classroom_id: 'other-class' }));

    const response = await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({ title: 'Office hours' }),
    });

    expect(response.init?.status).toBe(404);
    expect(mocks.updateEvent).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('refuses somebody else’s event', async () => {
    mocks.getEventById.mockResolvedValue(ownOfficeHours({ created_by: 'owner-1' }));

    const response = await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({ title: 'Office hours' }),
    });

    expect(response.init?.status).toBe(403);
    expect(mocks.updateEvent).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });
});

describe('the rows it records: the owner/teacher calendar’s, with the assistant’s role', () => {
  /** The one row the action wrote. */
  const row = () => {
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    return mocks.addClassroomAuditLog.mock.calls[0][0] as Record<string, unknown>;
  };
  const WHO = { classroomId: 'class-1', userId: 'ta-1', role: 'ASSISTANT' };

  it('records a create, with the links the service saved', async () => {
    mocks.updateEventLinks.mockResolvedValue({ linked: { pages: 1, slides: 0, assignments: 0 } });
    await submit({
      intent: 'create',
      eventData: JSON.stringify({
        title: 'Office hours',
        event_type: 'OFFICE_HOURS',
        linkedPageIds: ['p-1'],
      }),
    });
    expect(row()).toEqual({
      request: expect.any(Request),
      ...WHO,
      action: 'CREATE',
      resourceType: 'CALENDAR',
      resourceId: 'event-new',
      metadata: {
        tool: 'web:calendar.create_event',
        title: 'Office hours',
        event_type: 'OFFICE_HOURS',
        is_recurring: false,
        linked: { pages: 1, slides: 0, assignments: 0 },
      },
    });
    expect(mocks.createEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.addClassroomAuditLog.mock.invocationCallOrder[0]
    );
  });

  it('records an update and a delete', async () => {
    await submit({
      intent: 'update',
      eventId: 'event-1',
      eventData: JSON.stringify({ title: 'Office hours (moved)' }),
    });
    expect(row()).toEqual({
      request: expect.any(Request),
      ...WHO,
      action: 'UPDATE',
      resourceType: 'CALENDAR',
      resourceId: 'event-1',
      metadata: {
        tool: 'web:calendar.update_event',
        fields: ['title'],
        edit_scope: null,
        occurrence_date: null,
        links_updated: false,
        linked: null,
      },
    });

    mocks.addClassroomAuditLog.mockReset();
    await submit({ intent: 'delete', eventId: 'event-1' });
    expect(row()).toEqual({
      request: expect.any(Request),
      ...WHO,
      action: 'DELETE',
      resourceType: 'CALENDAR',
      resourceId: 'event-1',
      metadata: {
        tool: 'web:calendar.delete_event',
        title: 'Office hours',
        delete_scope: null,
        occurrence_date: null,
      },
    });
  });

  it('records nothing for a write it refused', async () => {
    mocks.getEventById.mockResolvedValue(ownOfficeHours({ created_by: 'someone-else' }));
    expect((await submit({ intent: 'delete', eventId: 'event-1' })).init?.status).toBe(403);
    const created = await submit({
      intent: 'create',
      eventData: JSON.stringify({ title: 'Lecture', event_type: 'LECTURE' }),
    });
    expect(created.init?.status).toBe(403);
    mocks.getEventById.mockResolvedValue(ownOfficeHours({ classroom_id: 'other-class' }));
    expect((await submit({ intent: 'delete', eventId: 'event-1' })).init?.status).toBe(404);
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
    expect(mocks.deleteEvent).not.toHaveBeenCalled();
    expect(mocks.createEvent).not.toHaveBeenCalled();
  });
});

describe('the link picker where quizzes are hidden', () => {
  const load = () =>
    route.loader({
      params: { class: CLASS_SLUG },
      request: new Request(`http://localhost/assistant/${CLASS_SLUG}/calendar`),
    } as unknown as Parameters<typeof route.loader>[0]);

  /** The `where` the picker's assignment query ran with. */
  const assignmentWhere = () =>
    (mocks.assignmentFindMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;

  it('offers no quiz assignment', async () => {
    mocks.loadQuizzesVisible.mockResolvedValue(false);

    await load();

    expect(mocks.loadQuizzesVisible).toHaveBeenCalledWith('class-1');
    expect(assignmentWhere()).toEqual({
      module: { classroom_id: 'class-1' },
      is_published: true,
      type: { not: 'QUIZ' },
    });
  });

  it('offers every published assignment where quizzes show', async () => {
    await load();

    expect(assignmentWhere()).toEqual({ module: { classroom_id: 'class-1' }, is_published: true });
  });
});

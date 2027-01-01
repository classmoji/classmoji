import { useState, useEffect } from 'react';
import { Modal } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import invariant from 'tiny-invariant';
import { data, useFetcher, useParams } from 'react-router';
import type { Route } from './+types/route';
import { ClassmojiService } from '@classmoji/services';
import PageTitle from '~/components/ui/display/PageTitle';
// Pure write policy, imported straight from its own module: the decisions the
// admin action and the MCP calendar tools apply too.
import {
  ASSISTANT_EVENT_TYPE_MESSAGE,
  assistantMayChangeEventType,
  assistantMayCreateEventType,
  eventTypeBeingEdited,
  isCalendarWriteRefusal,
  scopeCarriesLinks,
  toFeaturedLinkRef,
  withoutDateOwnValues,
} from '@classmoji/services/calendar-policy';
import { Button, useCallout } from '@classmoji/ui-components';
import getPrisma from '@classmoji/database';
import {
  addClassroomAuditLog,
  assertClassroomAccess,
  assertClassroomMutationAllowed,
  type AuditMetadata,
} from '~/utils/helpers';
import {
  calendarCreateAudit,
  calendarDeleteAudit,
  calendarUpdateAudit,
} from '~/utils/calendarAudit';
import { loadQuizzesVisible } from '~/utils/classroomProFlag.server';
import { buildCalendarUrl, getCalendarDateRange } from '~/utils/calendar.server';
import CourseCalendar from '~/components/features/calendar/CourseCalendar';
import { useAskMojiViewing } from '~/components/features/ask-moji/viewing';
import CalendarSubscriptionCard from '~/components/features/calendar/CalendarSubscriptionCard';
import AddEventModal, { type AddEventDefaults } from '~/components/features/calendar/AddEventModal';
import EditEventModal, {
  type EventDeleteOptions,
  type EventFormData,
} from '~/components/features/calendar/EditEventModal';
import EventCard from '~/components/features/calendar/EventCard';
import EventLinks from '~/components/features/calendar/EventLinks';
import type { CalendarEventWithLinks } from '~/components/features/calendar/types';
import { buildMovePayload } from '~/components/features/calendar/eventScope';
import { useClassroomStatusModals } from '~/utils/classroomStatusModals';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';

export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const { class: classSlug } = params;
  invariant(classSlug, 'Classroom is required');

  const { userId, classroom } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['ASSISTANT', 'OWNER', 'TEACHER'],
    resourceType: 'CALENDAR',
    attemptedAction: 'view',
  });

  // Check for date params in URL (for fetching specific month)
  const url = new URL(request.url);
  const yearParam = url.searchParams.get('year');
  const monthParam = url.searchParams.get('month');

  const today = new Date();
  const year = yearParam ? parseInt(yearParam) : today.getFullYear();
  const month = monthParam ? parseInt(monthParam) : today.getMonth();

  const { start, end } = getCalendarDateRange(year, month);

  let events: Awaited<ReturnType<typeof ClassmojiService.calendar.getClassroomCalendar>> = [];
  try {
    // Pass includeRawLinks=true for assistant UI editing, includeUnpublished=true to see draft assignments
    events = await ClassmojiService.calendar.getClassroomCalendar(
      classroom.id,
      start,
      end,
      null, // userId not needed for assistant
      true, // includeRawLinks for editing UI
      true, // includeUnpublished to see draft/unpublished assignments
      {
        // Draft pages/decks and links to unpublished assignments are shown to
        // assistants too — they teach from the same material.
        canSeeDrafts: true,
        // canManageForms deliberately left at its false default: the forms
        // responses view is OWNER|TEACHER only, so an assistant's form-close
        // event links to the form itself rather than to a 403.
      }
    );
  } catch (error: unknown) {
    console.error(
      'Calendar service error (likely missing migration):',
      error instanceof Error ? error.message : error
    );
    events = [];
  }

  // What the modals offer to link. Draft pages and decks are in, tagged as
  // drafts — the same list the admin calendar offers, for the same reasons, and
  // to the same set of roles: assistants already SEE those drafts on the
  // calendar this loader builds. Assignments stay published-only, and quiz
  // assignments are left out where the classroom's quizzes are hidden.
  const quizzesVisible = await loadQuizzesVisible(classroom.id);
  const [pages, slides, assignments] = await Promise.all([
    getPrisma().page.findMany({
      where: { classroom_id: classroom.id },
      select: { id: true, title: true, is_draft: true },
      orderBy: { title: 'asc' },
    }),
    getPrisma().slide.findMany({
      where: { classroom_id: classroom.id },
      select: { id: true, title: true, is_draft: true },
      orderBy: { title: 'asc' },
    }),
    getPrisma().assignment.findMany({
      where: {
        module: { classroom_id: classroom.id },
        is_published: true,
        ...(quizzesVisible ? {} : { type: { not: 'QUIZ' } }),
      },
      select: { id: true, title: true, repository: { select: { title: true, slug: true } } },
      orderBy: { title: 'asc' },
    }),
  ]);

  // Build subscription URL
  const subscriptionUrl = buildCalendarUrl(classSlug);

  return data({
    events,
    userId,
    subscriptionUrl,
    slidesUrl: process.env.SLIDES_URL || 'http://localhost:6500',
    pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
    pages,
    slides,
    assignments,
  });
};

export const action = async ({ request, params }: Route.ActionArgs) => {
  const { class: classSlug } = params;
  invariant(classSlug, 'Classroom is required');

  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['ASSISTANT', 'OWNER', 'TEACHER'],
    resourceType: 'CALENDAR',
    attemptedAction: 'modify',
  });
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:assistant.calendar'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
  // A refusal below is recorded (an ACCESS_DENIED row with its reason code).
  const refuse = (reason: 'role' | 'not_owner' | 'other_classroom') =>
    recordRefusal(
      request,
      { userId, classroom, role: membership?.role },
      { tool: 'web:assistant.calendar', reason }
    );

  // Each write is recorded once it has landed, as the owner/teacher calendar
  // records it (the same rows, `calendarAudit.ts`), with the role this
  // request's gate resolved.
  const audit = (action: string, resourceId: string, metadata: AuditMetadata) =>
    addClassroomAuditLog({
      request,
      classroomId: classroom.id,
      userId,
      role: membership!.role,
      action,
      resourceType: 'CALENDAR',
      resourceId,
      metadata,
    });

  const formData = await request.formData();
  const intent = formData.get('intent');

  if (intent === 'create') {
    const eventData = JSON.parse(formData.get('eventData') as string);

    // Assistants can only create Office Hours events
    if (!assistantMayCreateEventType(eventData.event_type)) {
      await refuse('role');
      return data({ success: false, error: ASSISTANT_EVENT_TYPE_MESSAGE }, { status: 403 });
    }

    // `featuredKind`/`featuredId` come out with the link ids and for the same
    // reason: they describe the LINKS, not the event.
    const {
      linkedPageIds,
      linkedSlideIds,
      linkedAssignmentIds,
      featuredKind,
      featuredId,
      ...createData
    } = eventData;

    let newEvent;
    try {
      newEvent = await ClassmojiService.calendar.createEvent(classroom.id, userId, createData);
    } catch (error: unknown) {
      // A refused time range or meeting link is the user's to fix, so it comes
      // back as a message the fetcher shows rather than as a 500.
      if (isCalendarWriteRefusal(error)) {
        return data({ success: false, error: error.message }, { status: 400 });
      }
      throw error;
    }

    // If links were provided (non-recurring events only), add them
    const hasLinks = linkedPageIds?.length || linkedSlideIds?.length || linkedAssignmentIds?.length;
    const saved = hasLinks
      ? await ClassmojiService.calendar.updateEventLinks(
          newEvent.id,
          classroom.id,
          {
            pageIds: linkedPageIds || [],
            slideIds: linkedSlideIds || [],
            assignmentIds: linkedAssignmentIds || [],
          },
          null,
          toFeaturedLinkRef(featuredKind, featuredId)
        )
      : null;

    await audit('CREATE', newEvent.id, calendarCreateAudit(createData, saved));

    return data({ success: true });
  }

  if (intent === 'update') {
    const eventId = formData.get('eventId') as string;
    const eventData = JSON.parse(formData.get('eventData') as string);

    // Validate eventId is present
    if (!eventId) {
      console.error('[Calendar Update] Missing eventId in form data');
      return data({ success: false, error: 'Missing event ID' }, { status: 400 });
    }

    try {
      // Verify event exists and user owns it
      const event = await ClassmojiService.calendar.getEventById(eventId as string);

      // Must exist AND belong to this classroom (prevents cross-classroom edits
      // via a crafted eventId).
      if (!event || event.classroom_id !== classroom.id) {
        console.error(`[Calendar Update] Event not found: ${eventId}`);
        return data({ success: false, error: 'Event not found' }, { status: 404 });
      }

      // Compare as strings (UUIDs)
      if (String(event.created_by) !== String(userId)) {
        await refuse('not_owner');
        return data(
          { success: false, error: 'Unauthorized - you can only edit your own events' },
          { status: 403 }
        );
      }

      // Handle edit scope for recurring events
      const {
        editScope,
        occurrenceDate,
        linkedPageIds,
        linkedSlideIds,
        linkedAssignmentIds,
        featuredKind,
        featuredId,
        ...sentData
      } = eventData;

      // The form sends back every field the date shows. Saved for the series, the
      // ones that are that date's own stay on the date.
      const updateData = withoutDateOwnValues(sentData, event, editScope, occurrenceDate);

      // The office-hours limit holds on update too, or it is only as strong as
      // the create form: an assistant could add office hours and then retype
      // the event as a lecture. This route serves assistants only, so the check
      // is unconditional here.
      if (
        !assistantMayChangeEventType(
          updateData.event_type,
          eventTypeBeingEdited(event, editScope, occurrenceDate)
        )
      ) {
        await refuse('role');
        return data({ success: false, error: ASSISTANT_EVENT_TYPE_MESSAGE }, { status: 403 });
      }

      // A 'this_and_future' edit SPLITS the series: the service ends the old
      // event and returns a NEW one carrying the occurrences from this date on.
      // Any link write below has to land on that event, not on the old id.
      let linkTargetId = eventId as string;
      let updatedFields = Object.keys(updateData);
      if (editScope && occurrenceDate) {
        const scoped = await ClassmojiService.calendar.updateEventWithScope(
          eventId as string,
          updateData,
          editScope,
          new Date(occurrenceDate)
        );
        linkTargetId = scoped.id;
        updatedFields = scoped.updated_fields;
      } else {
        await ClassmojiService.calendar.updateEvent(eventId as string, updateData);
      }

      // Resource links belong to ONE occurrence date, and only a 'this_only'
      // edit names one. A series-wide edit's link keys are ignored rather than
      // written to the undated bucket, which a recurring event's occurrences
      // never read — writing there would look like saving them and behave like
      // discarding them.
      // One rule, shared with the modal and the sibling action.
      const hasLinkUpdates =
        scopeCarriesLinks(editScope) &&
        (linkedPageIds !== undefined ||
          linkedSlideIds !== undefined ||
          linkedAssignmentIds !== undefined);
      const linkOccurrenceDate =
        editScope === 'this_only' && occurrenceDate ? new Date(occurrenceDate) : null;
      const saved = hasLinkUpdates
        ? await ClassmojiService.calendar.updateEventLinks(
            linkTargetId,
            classroom.id,
            {
              pageIds: linkedPageIds || [],
              slideIds: linkedSlideIds || [],
              assignmentIds: linkedAssignmentIds || [],
            },
            linkOccurrenceDate,
            // Ignored wherever the link keys are: a star with no date to sit on
            // is as meaningless as a link with none.
            toFeaturedLinkRef(featuredKind, featuredId)
          )
        : null;

      // A save that changed nothing is not recorded.
      if (updatedFields.length > 0 || hasLinkUpdates) {
        await audit(
          'UPDATE',
          eventId,
          calendarUpdateAudit(
            updatedFields,
            { editScope, occurrenceDate, linksUpdated: Boolean(hasLinkUpdates) },
            saved
          )
        );
      }

      return data({ success: true });
    } catch (error: unknown) {
      // A refused time range or meeting link is the user's to fix, not a
      // server fault.
      if (isCalendarWriteRefusal(error)) {
        return data({ success: false, error: error.message }, { status: 400 });
      }
      console.error('Update event error:', error);
      return data(
        { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
        { status: 500 }
      );
    }
  }

  if (intent === 'delete') {
    const eventId = formData.get('eventId') as string;
    const deleteOptions = formData.get('deleteOptions') as string | null;
    const options = deleteOptions ? JSON.parse(deleteOptions) : null;

    try {
      // Verify user owns this event
      const event = await ClassmojiService.calendar.getEventById(eventId as string);

      // Must exist AND belong to this classroom (prevents cross-classroom
      // deletes via a crafted eventId).
      if (!event || event.classroom_id !== classroom.id) {
        return data({ success: false, error: 'Event not found' }, { status: 404 });
      }

      // Compare as strings (UUIDs)
      if (String(event.created_by) !== String(userId)) {
        await refuse('not_owner');
        return data(
          { success: false, error: 'Unauthorized - you can only delete your own events' },
          { status: 403 }
        );
      }

      // Handle delete scope for recurring events
      if (options?.editScope && options?.occurrenceDate) {
        await ClassmojiService.calendar.deleteEventWithScope(
          eventId as string,
          options.editScope,
          new Date(options.occurrenceDate)
        );
      } else {
        await ClassmojiService.calendar.deleteEvent(eventId as string);
      }

      await audit('DELETE', eventId, calendarDeleteAudit(event, options));

      return data({ success: true });
    } catch (error: unknown) {
      console.error('Delete event error:', error);
      return data(
        { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
        { status: 500 }
      );
    }
  }

  throw new Response('Invalid intent', { status: 400 });
};

const AssistantCalendar = ({ loaderData }: Route.ComponentProps) => {
  useAskMojiViewing({ kind: 'calendar' });
  const {
    events: initialEvents,
    userId,
    subscriptionUrl,
    slidesUrl,
    pagesUrl,
    pages,
    slides,
    assignments,
  } = loaderData;
  const { class: classSlug } = useParams();
  const fetcher = useFetcher();
  const eventsFetcher = useFetcher();
  const callout = useCallout();
  const { showStatusErrorFromResponse } = useClassroomStatusModals();
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addEventDefaults, setAddEventDefaults] = useState<AddEventDefaults | null>(null);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [selectedEvent, setSelectedEvent] = useState<CalendarEventWithLinks | null>(null);
  const [viewModalOpen, setViewModalOpen] = useState(false);
  const [optimisticEvents, setOptimisticEvents] = useState<CalendarEventWithLinks[] | null>(null);

  // Track current view month/year for refreshing after mutations
  const today = new Date();
  const [currentViewYear, setCurrentViewYear] = useState(today.getFullYear());
  const [currentViewMonth, setCurrentViewMonth] = useState(today.getMonth());

  // Use optimistic events if available, then fetched, then initial loader events
  const events = optimisticEvents || eventsFetcher.data?.events || initialEvents;

  const loading = fetcher.state !== 'idle';

  // Handle month navigation - fetch new events
  const handleMonthChange = (year: number, month: number) => {
    setCurrentViewYear(year);
    setCurrentViewMonth(month);
    eventsFetcher.load(`?year=${year}&month=${month}`);
  };

  // Close modals and show toast when fetcher completes
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data) {
      showStatusErrorFromResponse(fetcher.data as { error?: string } | undefined);
      if (fetcher.data.success) {
        setOptimisticEvents(null); // Clear optimistic state, let fresh data take over
        setAddModalOpen(false);
        setAddEventDefaults(null);
        setEditModalOpen(false);
        setSelectedEvent(null);
        // Refresh events for current view month after mutation
        eventsFetcher.load(`?year=${currentViewYear}&month=${currentViewMonth}`);
      } else if (fetcher.data.error) {
        setOptimisticEvents(null); // Revert on error
        callout.show({ variant: 'error', title: fetcher.data.error });
      }
    }
  }, [fetcher.data, fetcher.state]);

  const handleAddEvent = (eventData: Record<string, unknown>) => {
    const formData = new FormData();
    formData.append('intent', 'create');
    formData.append('eventData', JSON.stringify(eventData));

    fetcher.submit(formData, { method: 'POST' });
  };

  const handleUpdateEvent = (eventData: EventFormData) => {
    if (!selectedEvent?.id) {
      console.error('[Calendar] Cannot update: selectedEvent.id is missing');
      callout.show({ variant: 'error', title: 'Unable to update event - please try again' });
      return;
    }

    const formData = new FormData();
    formData.append('intent', 'update');
    formData.append('eventId', selectedEvent.id);
    formData.append('eventData', JSON.stringify(eventData));

    fetcher.submit(formData, { method: 'POST' });
  };

  const handleDeleteEvent = (eventId: string, options?: EventDeleteOptions) => {
    const formData = new FormData();
    formData.append('intent', 'delete');
    formData.append('eventId', eventId);
    if (options) {
      formData.append('deleteOptions', JSON.stringify(options));
    }

    fetcher.submit(formData, { method: 'POST' });
  };

  const handleEventDrop = (event: CalendarEventWithLinks, newStartTime: Date, newEndTime: Date) => {
    // Only allow dragging user's own events (not deadlines)
    if (event.is_deadline || String(event.created_by) !== String(userId)) {
      callout.show({ variant: 'error', title: 'You can only move your own events' });
      return;
    }
    // A persisted event always has an id; the shared type leaves it optional
    // because synthesized items (deadlines, form closes) build theirs.
    if (!event.id) return;

    // Optimistically update events immediately for smooth UI
    const updatedEvents = (events as CalendarEventWithLinks[]).map((e: CalendarEventWithLinks) => {
      const isSameEvent =
        e.id === event.id &&
        ((!e.occurrence_date && !event.occurrence_date) ||
          (e.occurrence_date &&
            event.occurrence_date &&
            new Date(e.occurrence_date).getTime() === new Date(event.occurrence_date).getTime()));

      if (isSameEvent) {
        return {
          ...e,
          start_time: newStartTime.toISOString(),
          end_time: newEndTime.toISOString(),
        };
      }
      return e;
    });
    setOptimisticEvents(updatedEvents);

    // Times only, and a recurring occurrence on its own (see buildMovePayload).
    const eventPayload = buildMovePayload(event, newStartTime, newEndTime);

    const formData = new FormData();
    formData.append('intent', 'update');
    formData.append('eventId', event.id);
    formData.append('eventData', JSON.stringify(eventPayload));

    fetcher.submit(formData, { method: 'POST' });
  };

  // Drag-selected time range on the week view → open the add modal prefilled.
  const handleRangeSelect = (start: Date, end: Date) => {
    setAddEventDefaults({
      date: dayjs(start),
      start_time: dayjs(start),
      end_time: dayjs(end),
    });
    setAddModalOpen(true);
  };

  const handleEventClick = (event: CalendarEventWithLinks) => {
    // Compare as strings (UUIDs)
    const isOwnEvent = String(event.created_by) === String(userId);

    if (event.is_deadline) {
      // Deadlines are read-only, just show info
      setSelectedEvent(event);
      setViewModalOpen(true);
    } else if (isOwnEvent) {
      // User can edit their own events
      setSelectedEvent(event);
      setEditModalOpen(true);
    } else {
      // Just view the event
      setSelectedEvent(event);
      setViewModalOpen(true);
    }
  };

  return (
    <div className="min-h-full">
      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <PageTitle>Calendar</PageTitle>
        <div className="flex gap-2">
          <CalendarSubscriptionCard subscriptionUrl={subscriptionUrl} />
          <Button
            variant="primary"
            onClick={() => {
              setAddEventDefaults(null);
              setAddModalOpen(true);
            }}
          >
            <PlusOutlined />
            Add Event
          </Button>
        </div>
      </div>

      <CourseCalendar
        events={events}
        onEventClick={handleEventClick}
        onEventDrop={handleEventDrop}
        onMonthChange={handleMonthChange}
        onRangeSelect={handleRangeSelect}
        classSlug={classSlug}
        rolePrefix="assistant"
        pagesUrl={pagesUrl}
        slidesUrl={slidesUrl}
      />

      <AddEventModal
        open={addModalOpen}
        onClose={() => {
          setAddModalOpen(false);
          setAddEventDefaults(null);
        }}
        onSubmit={handleAddEvent}
        loading={loading}
        allowedEventTypes={['OFFICE_HOURS']}
        pages={pages}
        slides={slides}
        assignments={assignments}
        defaultValues={addEventDefaults}
      />

      <EditEventModal
        open={editModalOpen}
        event={selectedEvent}
        onClose={() => {
          setEditModalOpen(false);
          setSelectedEvent(null);
        }}
        onSubmit={handleUpdateEvent}
        onDelete={handleDeleteEvent}
        loading={loading}
        allowedEventTypes={['OFFICE_HOURS']}
        classSlug={classSlug!}
        rolePrefix="assistant"
        slidesUrl={slidesUrl}
        pagesUrl={pagesUrl}
        pages={pages}
        slides={slides}
        assignments={assignments}
      />

      <Modal
        title="Event Details"
        open={viewModalOpen}
        onCancel={() => {
          setViewModalOpen(false);
          setSelectedEvent(null);
        }}
        footer={null}
      >
        {selectedEvent && (
          <>
            <EventCard event={selectedEvent} showCreator={true} compact={false} />
            <EventLinks
              event={selectedEvent}
              classSlug={classSlug}
              rolePrefix="assistant"
              slidesUrl={slidesUrl}
              pagesUrl={pagesUrl}
            />
          </>
        )}
      </Modal>
    </div>
  );
};

export default AssistantCalendar;

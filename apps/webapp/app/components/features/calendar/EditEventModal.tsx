import { useState, useEffect, useMemo } from 'react';
import {
  Modal,
  Form,
  Input,
  Select,
  DatePicker,
  TimePicker,
  Checkbox,
  Button,
  Space,
  Radio,
} from 'antd';
import {
  IconInfoCircle,
  IconCalendarEvent,
  IconClock,
  IconMapPin,
  IconVideo,
  IconRepeat,
  IconLink,
  IconTrash,
} from '@tabler/icons-react';
import dayjs from 'dayjs';
import {
  buildEventWindow,
  getEventTypeLabel,
  getEventTypeChipClass,
  meetingLinkRule,
} from './utils';
import EventLinks from './EventLinks';
import type { CalendarEventWithLinks } from './types';
import {
  buildScopedEventData,
  EDIT_SCOPES,
  filterLinksForOccurrence,
  isExpandedOccurrence,
  linkSelectionChanged,
  type EventLinkIds,
} from './eventScope';
import {
  buildLinkOptions,
  createLinkTagRender,
  eventLinkMeta,
  mergeLinkMeta,
  renderLinkOption,
  useFeaturedLink,
  type FeaturedRef,
} from './linkTagRender';

const { TextArea } = Input;

const ALL_EVENT_TYPES = ['OFFICE_HOURS', 'LECTURE', 'LAB', 'ASSESSMENT'];

const DAYS_OF_WEEK = [
  { value: 'monday', label: 'Mon' },
  { value: 'tuesday', label: 'Tue' },
  { value: 'wednesday', label: 'Wed' },
  { value: 'thursday', label: 'Thu' },
  { value: 'friday', label: 'Fri' },
  { value: 'saturday', label: 'Sat' },
  { value: 'sunday', label: 'Sun' },
];

interface CalendarResource {
  id: string;
  title: string;
  /** Staff pickers offer drafts, marked as such. See the calendar loaders. */
  is_draft?: boolean;
}

interface CalendarAssignment {
  id: string;
  title: string;
  /** Always published today — the loaders do not offer unpublished ones. */
  is_draft?: boolean;
  /** Null for quiz/form assignments, which have no repository. */
  repository?: { title: string } | null;
}

interface EventFormValues {
  event_type: string;
  title: string;
  description?: string;
  date: dayjs.Dayjs;
  start_time: dayjs.Dayjs;
  end_time: dayjs.Dayjs;
  location?: string;
  meeting_link?: string;
  recurrence_days?: string[];
  recurrence_until?: dayjs.Dayjs | null;
}

interface EventFormData {
  event_type: string;
  title: string;
  description: string | null;
  start_time: string;
  end_time: string;
  location: string | null;
  meeting_link: string | null;
  is_recurring: boolean;
  recurrence_rule: { days: string[]; until: string | null } | null;
  linkedPageIds?: string[];
  linkedSlideIds?: string[];
  linkedAssignmentIds?: string[];
  /**
   * Which of those links the month view shows under the event. Two flat fields
   * rather than an object because they travel with the link ids through the
   * same form payload, and are dropped by the same rule when a scope cannot
   * hold links.
   */
  featuredKind?: string | null;
  featuredId?: string | null;
}

/** What a recurring delete carries back to the route. */
interface EventDeleteOptions {
  editScope: string;
  occurrenceDate: string | null;
}

interface EditEventModalProps {
  open: boolean;
  event: CalendarEventWithLinks | null;
  onClose: () => void;
  // The routes' handlers submit through a fetcher and return nothing; awaiting a
  // plain `undefined` is harmless, and demanding a Promise here is what forced
  // every call site to cast.
  onSubmit: (data: EventFormData) => void | Promise<void>;
  onDelete: (id: string, opts?: EventDeleteOptions) => void | Promise<void>;
  loading?: boolean;
  allowedEventTypes?: string[];
  classSlug: string;
  rolePrefix?: string;
  slidesUrl?: string;
  pagesUrl?: string;
  pages?: CalendarResource[];
  slides?: CalendarResource[];
  assignments?: CalendarAssignment[];
}

const InlineRow = ({
  icon: Icon,
  iconMarginTop = 'mt-2.5',
  children,
}: {
  icon: React.ComponentType<{ size?: number; className?: string; strokeWidth?: number }>;
  /**
   * The icon's `mt-*` class, tuned per-row against its content's actual
   * rendered height: plain text/inputs line up at the default `mt-2.5`, but
   * the event-type row's pill badge is taller, so its icon needs less.
   */
  iconMarginTop?: string;
  children: React.ReactNode;
}) => (
  <div className="flex items-start gap-3 py-1.5">
    <Icon size={18} strokeWidth={1.75} className={`shrink-0 ${iconMarginTop} text-ink-4`} />
    <div className="flex-1 min-w-0">{children}</div>
  </div>
);

const EditEventModal = ({
  open,
  event,
  onClose,
  onSubmit,
  onDelete,
  loading = false,
  allowedEventTypes = ALL_EVENT_TYPES,
  classSlug,
  rolePrefix = 'assistant',
  slidesUrl,
  pagesUrl = 'http://localhost:7100',
  pages = [],
  slides = [],
  assignments = [],
}: EditEventModalProps) => {
  const eventTypes = allowedEventTypes.length > 0 ? allowedEventTypes : ALL_EVENT_TYPES;
  const [form] = Form.useForm();
  const [isRecurring, setIsRecurring] = useState(false);
  const [hasEndDate, setHasEndDate] = useState(false);
  const [editScope, setEditScope] = useState(EDIT_SCOPES.THIS_ONLY);
  const [showScopeModal, setShowScopeModal] = useState(false);
  const [scopeAction, setScopeAction] = useState<'edit' | 'delete' | null>(null);
  const [pendingFormData, setPendingFormData] = useState<EventFormData | null>(null);

  const [linkedPageIds, setLinkedPageIds] = useState<string[]>([]);
  const [linkedSlideIds, setLinkedSlideIds] = useState<string[]>([]);
  const [linkedAssignmentIds, setLinkedAssignmentIds] = useState<string[]>([]);

  // One star across all three pickers — see useFeaturedLink.
  const { featured, setFeatured, toggleFeatured, keepFeaturedWithin } = useFeaturedLink();

  /**
   * What the pickers held when this occurrence was loaded.
   *
   * Only used to decide whether the scope dialog owes the user a warning: a
   * series-wide edit cannot carry link or star changes, and saying nothing
   * makes that look like a successful save.
   */
  const [prefilledLinks, setPrefilledLinks] = useState<EventLinkIds>({
    linkedPageIds: [],
    linkedSlideIds: [],
    linkedAssignmentIds: [],
    featuredKind: null,
    featuredId: null,
  });

  const pagePicker = useMemo(() => buildLinkOptions(pages), [pages]);
  const slidePicker = useMemo(() => buildLinkOptions(slides), [slides]);
  const assignmentPicker = useMemo(
    () =>
      buildLinkOptions(assignments, a =>
        a.repository?.title ? `${a.repository.title}: ${a.title}` : a.title
      ),
    [assignments]
  );

  // A chip has to be able to name a resource the pickers no longer offer — an
  // assignment linked while published and unpublished since, say. The event
  // itself carries the title; a live option still wins where there is one.
  const chipMeta = useMemo(() => {
    const fromEvent = eventLinkMeta(event ?? {});
    return {
      page: mergeLinkMeta(fromEvent.page, pagePicker.meta),
      slide: mergeLinkMeta(fromEvent.slide, slidePicker.meta),
      assignment: mergeLinkMeta(fromEvent.assignment, assignmentPicker.meta),
    };
  }, [event, pagePicker.meta, slidePicker.meta, assignmentPicker.meta]);

  const isRecurringOccurrence = event?.is_recurring && event?.occurrence_date;

  useEffect(() => {
    if (event) {
      const startDate = dayjs(event.start_time);
      const endDate = dayjs(event.end_time);

      setIsRecurring(event.is_recurring || false);
      setHasEndDate(!!event.recurrence_rule?.until);
      setEditScope(EDIT_SCOPES.THIS_ONLY);

      form.setFieldsValue({
        event_type: event.event_type,
        title: event.title,
        description: event.description,
        date: startDate,
        start_time: startDate,
        end_time: endDate,
        location: event.location,
        meeting_link: event.meeting_link,
        recurrence_days: event.recurrence_rule?.days || [],
        recurrence_until: event.recurrence_rule?.until ? dayjs(event.recurrence_rule.until) : null,
      });

      const occurrenceDate = event.occurrence_date || event.start_time;
      // How the calendar read this item's links — see isExpandedOccurrence.
      const isOccurrence = isExpandedOccurrence(event);

      const pageLinks = filterLinksForOccurrence(event._rawPageLinks, occurrenceDate, isOccurrence);
      const slideLinks = filterLinksForOccurrence(
        event._rawSlideLinks,
        occurrenceDate,
        isOccurrence
      );
      const assignmentLinks = filterLinksForOccurrence(
        event._rawAssignmentLinks,
        occurrenceDate,
        isOccurrence
      );

      setLinkedPageIds(pageLinks.map(l => l.page_id));
      setLinkedSlideIds(slideLinks.map(l => l.slide_id));
      setLinkedAssignmentIds(assignmentLinks.map(l => l.assignment_id));

      // The star is prefilled from the same occurrence-filtered rows the
      // pickers are, so it can only land on a chip that is actually on screen.
      // At most one row carries it, and the database holds that; the order
      // below only decides what a hand-written row would look like.
      const starredPage = pageLinks.find(l => l.featured);
      const starredSlide = slideLinks.find(l => l.featured);
      const starredAssignment = assignmentLinks.find(l => l.featured);
      const starred: FeaturedRef | null = starredPage
        ? { kind: 'page', id: starredPage.page_id }
        : starredSlide
          ? { kind: 'slide', id: starredSlide.slide_id }
          : starredAssignment
            ? { kind: 'assignment', id: starredAssignment.assignment_id }
            : null;
      setFeatured(starred);
      setPrefilledLinks({
        linkedPageIds: pageLinks.map(l => l.page_id),
        linkedSlideIds: slideLinks.map(l => l.slide_id),
        linkedAssignmentIds: assignmentLinks.map(l => l.assignment_id),
        featuredKind: starred?.kind ?? null,
        featuredId: starred?.id ?? null,
      });
    }
  }, [event, form, setFeatured]);

  /** The current picker state, in the shape the scope helpers compare. */
  const currentLinks: EventLinkIds = {
    linkedPageIds,
    linkedSlideIds,
    linkedAssignmentIds,
    featuredKind: featured?.kind ?? null,
    featuredId: featured?.id ?? null,
  };
  const linksTouched = linkSelectionChanged(currentLinks, prefilledLinks);

  const buildEventData = (values: EventFormValues, includeLinks = true) => {
    const { start, end } = buildEventWindow(
      values.date.toDate(),
      values.start_time.toDate(),
      values.end_time.toDate()
    );

    const eventData: EventFormData = {
      event_type: values.event_type,
      title: values.title,
      description: values.description || null,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
      location: values.location || null,
      meeting_link: values.meeting_link || null,
      is_recurring: isRecurring,
      recurrence_rule: isRecurring
        ? {
            days: values.recurrence_days || [],
            until:
              hasEndDate && values.recurrence_until
                ? values.recurrence_until.toDate().toISOString()
                : null,
          }
        : null,
    };

    if (includeLinks) {
      eventData.linkedPageIds = linkedPageIds;
      eventData.linkedSlideIds = linkedSlideIds;
      eventData.linkedAssignmentIds = linkedAssignmentIds;
      eventData.featuredKind = featured?.kind ?? null;
      eventData.featuredId = featured?.id ?? null;
    }

    return eventData;
  };

  const handleSubmit = async () => {
    try {
      const values = await form.validateFields();

      if (isRecurringOccurrence) {
        // Links are per-occurrence, and only the 'this_only' scope has an
        // occurrence to attach them to. Build the pending data WITHOUT them and
        // let handleScopeConfirm add them for that one scope — carrying them in
        // here would send link arrays with an 'all' or 'this and future' edit,
        // which stores them against no date at all.
        setPendingFormData(buildEventData(values, false));
        setScopeAction('edit');
        setShowScopeModal(true);
        return;
      }

      await onSubmit(buildEventData(values));
    } catch (error: unknown) {
      console.error('Form validation failed:', error);
    }
  };

  const handleScopeConfirm = async () => {
    if (!event) return;
    if (scopeAction === 'edit' && pendingFormData) {
      // `pendingFormData` was built WITHOUT links; buildScopedEventData adds
      // them back for the one scope that has an occurrence to store them under.
      await onSubmit(
        buildScopedEventData(
          pendingFormData,
          editScope,
          event.occurrence_date ? new Date(event.occurrence_date).toISOString() : null,
          currentLinks
        )
      );
    } else if (scopeAction === 'delete' && event.id) {
      await onDelete(event.id, {
        editScope,
        occurrenceDate: event.occurrence_date
          ? new Date(event.occurrence_date).toISOString()
          : null,
      });
    }
    setShowScopeModal(false);
    setPendingFormData(null);
    setScopeAction(null);
  };

  const handleDelete = async () => {
    if (!event) return;
    if (isRecurringOccurrence) {
      setScopeAction('delete');
      setShowScopeModal(true);
      return;
    }

    // Only an unsaved event lacks an id, and one of those cannot reach this
    // modal — but the shared type allows it, so say so rather than assert.
    if (!event.id) return;
    await onDelete(event.id);
  };

  const handleCancel = () => {
    form.resetFields();
    setShowScopeModal(false);
    setPendingFormData(null);
    setScopeAction(null);
    onClose();
  };

  if (!event) return null;

  const hasLinks = pages.length > 0 || slides.length > 0 || assignments.length > 0;
  const hasExistingLinks =
    (event._rawPageLinks?.length ?? 0) > 0 ||
    (event._rawSlideLinks?.length ?? 0) > 0 ||
    (event._rawAssignmentLinks?.length ?? 0) > 0 ||
    Boolean(event.meeting_link);

  return (
    <Modal
      open={open}
      onCancel={handleCancel}
      title={null}
      footer={null}
      width={560}
      centered
      closable={false}
      mask={{ closable: true }}
      styles={{
        container: { padding: 0, borderRadius: 16, overflow: 'hidden' },
        body: { padding: 0 },
        header: { display: 'none' },
        footer: { display: 'none' },
      }}
    >
      <Form form={form} layout="vertical" requiredMark={false}>
        {/* Gmail-style header */}
        <div className="flex items-center justify-between gap-3 px-5 py-3 bg-stone-50 dark:bg-neutral-800/60 border-b border-line">
          <span className="text-sm font-semibold text-ink-0">Edit event</span>
          <button
            type="button"
            onClick={handleCancel}
            aria-label="Close"
            className="p-1 rounded hover:bg-line text-ink-3 transition-colors"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        {/* Body */}
        <div className="px-5 pt-4 pb-2 max-h-[70vh] overflow-y-auto">
          {hasExistingLinks && (
            <div className="mb-3">
              <EventLinks
                event={event}
                classSlug={classSlug}
                rolePrefix={rolePrefix}
                slidesUrl={slidesUrl ?? ''}
                pagesUrl={pagesUrl}
              />
            </div>
          )}

          <Form.Item
            name="title"
            rules={[{ required: true, message: 'Please enter a title' }]}
            className="!mb-3"
          >
            <Input
              variant="borderless"
              placeholder="Add title"
              className="!text-lg !font-semibold !px-0"
              style={{ paddingLeft: 0, paddingRight: 0 }}
            />
          </Form.Item>

          <div className="h-px bg-line" />

          <InlineRow icon={IconCalendarEvent} iconMarginTop="mt-[7px]">
            <Form.Item
              name="event_type"
              rules={[{ required: true, message: 'Please select an event type' }]}
              className="!mb-0"
            >
              <Select
                variant="borderless"
                disabled={eventTypes.length === 1}
                options={eventTypes.map(type => ({
                  value: type,
                  label: (
                    <span className={`chip chip-status ${getEventTypeChipClass(type)}`}>
                      {getEventTypeLabel(type)}
                    </span>
                  ),
                }))}
              />
            </Form.Item>
          </InlineRow>

          <InlineRow icon={IconClock} iconMarginTop="mt-[7px]">
            <div className="grid grid-cols-[1fr_auto_auto] gap-2 items-center">
              <Form.Item
                name="date"
                rules={[{ required: true, message: 'Required' }]}
                className="!mb-0"
              >
                <DatePicker variant="borderless" className="w-full" />
              </Form.Item>
              <Form.Item
                name="start_time"
                rules={[{ required: true, message: 'Required' }]}
                className="!mb-0"
              >
                <TimePicker variant="borderless" format="h:mm A" use12Hours className="w-28" />
              </Form.Item>
              <Form.Item
                name="end_time"
                rules={[{ required: true, message: 'Required' }]}
                className="!mb-0"
              >
                <TimePicker variant="borderless" format="h:mm A" use12Hours className="w-28" />
              </Form.Item>
            </div>
          </InlineRow>

          <InlineRow icon={IconRepeat}>
            <Checkbox
              checked={isRecurring}
              onChange={e => setIsRecurring(e.target.checked)}
              className="!mt-2"
            >
              <span className="text-sm">Repeat</span>
            </Checkbox>
            {isRecurring && (
              <div className="mt-2 rounded-lg bg-stone-50 dark:bg-neutral-800/40 border border-line px-3 py-3 space-y-3">
                <Form.Item
                  name="recurrence_days"
                  label="Repeat on"
                  rules={[{ required: true, message: 'Please select at least one day' }]}
                  className="!mb-0"
                >
                  <Checkbox.Group options={DAYS_OF_WEEK} />
                </Form.Item>
                <div>
                  <div className="text-sm mb-2 text-ink-1">Ends</div>
                  <Radio.Group
                    value={hasEndDate ? 'on' : 'never'}
                    onChange={e => setHasEndDate(e.target.value === 'on')}
                    className="flex gap-4"
                  >
                    <Radio value="never">Never</Radio>
                    <Radio value="on">On date</Radio>
                  </Radio.Group>
                  {hasEndDate && (
                    <Form.Item
                      name="recurrence_until"
                      rules={[{ required: true, message: 'Please select an end date' }]}
                      className="!mb-0 !mt-2"
                    >
                      <DatePicker className="w-full" />
                    </Form.Item>
                  )}
                </div>
              </div>
            )}
          </InlineRow>

          <InlineRow icon={IconMapPin}>
            <Form.Item name="location" className="!mb-0 !mt-1">
              <Input variant="borderless" placeholder="Add location" className="!px-0" />
            </Form.Item>
          </InlineRow>

          <InlineRow icon={IconVideo}>
            <Form.Item
              name="meeting_link"
              rules={[meetingLinkRule(event.meeting_link)]}
              validateTrigger="onBlur"
              className="!mb-0 !mt-1"
            >
              <Input variant="borderless" placeholder="Add meeting link" className="!px-0" />
            </Form.Item>
          </InlineRow>

          <InlineRow icon={IconInfoCircle}>
            <Form.Item name="description" className="!mb-0 !mt-1">
              <TextArea
                variant="borderless"
                autoSize={{ minRows: 1, maxRows: 4 }}
                placeholder="Add description"
                className="!px-0"
              />
            </Form.Item>
          </InlineRow>

          {hasLinks && (
            <>
              <div className="h-px bg-line my-2" />

              <InlineRow icon={IconLink}>
                {isRecurringOccurrence && (
                  <div className="flex items-start gap-2 rounded-lg bg-[#FEF3EC] dark:bg-amber-900/20 border border-[#F4D8C5] dark:border-amber-800/40 px-3 py-2 text-xs text-[#8a5b3a] dark:text-amber-200 mb-2">
                    <IconInfoCircle size={14} className="shrink-0 mt-0.5" />
                    <div>
                      Resource links are specific to this occurrence. They won&apos;t affect other
                      dates in the series.
                    </div>
                  </div>
                )}
                <div className="space-y-2">
                  {pages.length > 0 && (
                    <Select
                      mode="multiple"
                      placeholder="Link pages"
                      // The placeholder is a span in antd, not an input
                      // attribute, so a spec cannot find this picker by it.
                      // Prefixed per modal: both are mounted at once, and an
                      // unprefixed id would match two elements.
                      data-testid="edit-calendar-link-pages"
                      value={linkedPageIds}
                      onChange={ids => {
                        setLinkedPageIds(ids);
                        keepFeaturedWithin('page', ids);
                      }}
                      options={pagePicker.options}
                      optionRender={renderLinkOption}
                      tagRender={createLinkTagRender({
                        kind: 'page',
                        meta: chipMeta.page,
                        featured,
                        onToggleFeatured: toggleFeatured,
                      })}
                      showSearch={{ optionFilterProp: 'label' }}
                      allowClear
                      className="w-full"
                    />
                  )}
                  {slides.length > 0 && (
                    <Select
                      mode="multiple"
                      placeholder="Link slide decks"
                      // The placeholder is a span in antd, not an input attribute,
                      // so a spec cannot find this picker by it.
                      data-testid="edit-calendar-link-slides"
                      value={linkedSlideIds}
                      onChange={ids => {
                        setLinkedSlideIds(ids);
                        keepFeaturedWithin('slide', ids);
                      }}
                      options={slidePicker.options}
                      optionRender={renderLinkOption}
                      tagRender={createLinkTagRender({
                        kind: 'slide',
                        meta: chipMeta.slide,
                        featured,
                        onToggleFeatured: toggleFeatured,
                      })}
                      showSearch={{ optionFilterProp: 'label' }}
                      allowClear
                      className="w-full"
                    />
                  )}
                  {assignments.length > 0 && (
                    <Select
                      mode="multiple"
                      placeholder="Link assignments"
                      // The placeholder is a span in antd, not an input attribute,
                      // so a spec cannot find this picker by it.
                      data-testid="edit-calendar-link-assignments"
                      value={linkedAssignmentIds}
                      onChange={ids => {
                        setLinkedAssignmentIds(ids);
                        keepFeaturedWithin('assignment', ids);
                      }}
                      options={assignmentPicker.options}
                      optionRender={renderLinkOption}
                      tagRender={createLinkTagRender({
                        kind: 'assignment',
                        meta: chipMeta.assignment,
                        featured,
                        onToggleFeatured: toggleFeatured,
                      })}
                      showSearch={{ optionFilterProp: 'label' }}
                      allowClear
                      className="w-full"
                    />
                  )}
                </div>
              </InlineRow>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 px-5 py-3 border-t border-line bg-stone-50/60 dark:bg-neutral-800/40">
          <Button
            type="text"
            danger
            icon={<IconTrash size={14} />}
            loading={loading}
            onClick={handleDelete}
          >
            Delete
          </Button>
          <Space>
            <Button onClick={handleCancel} type="text">
              Cancel
            </Button>
            <Button
              type="primary"
              loading={loading}
              onClick={handleSubmit}
              style={{ backgroundColor: '#1f883d', borderColor: '#1f883d' }}
            >
              Save changes
            </Button>
          </Space>
        </div>
      </Form>

      {/* Scope selection modal for recurring events */}
      <Modal
        title={scopeAction === 'delete' ? 'Delete Recurring Event' : 'Edit Recurring Event'}
        open={showScopeModal}
        onCancel={() => {
          setShowScopeModal(false);
          setPendingFormData(null);
          setScopeAction(null);
        }}
        onOk={handleScopeConfirm}
        okText={scopeAction === 'delete' ? 'Delete' : 'Save'}
        okButtonProps={{ danger: scopeAction === 'delete', loading }}
        cancelText="Cancel"
      >
        <div className="py-4">
          <p className="text-gray-600 mb-4">
            This is a recurring event. Which occurrences do you want to{' '}
            {scopeAction === 'delete' ? 'delete' : 'update'}?
          </p>
          <Radio.Group
            value={editScope}
            onChange={e => setEditScope(e.target.value)}
            className="flex flex-col gap-2"
          >
            <Radio value={EDIT_SCOPES.THIS_ONLY}>Only this event</Radio>
            <Radio value={EDIT_SCOPES.THIS_AND_FUTURE}>This and future events</Radio>
            <Radio value={EDIT_SCOPES.ALL}>All events in series</Radio>
          </Radio.Group>

          {/*
            A link and its star belong to ONE date, so the two series-wide
            scopes cannot carry them and the save drops them without a word.
            Said here, beside the choice that decides it, and only when there
            is something to lose.
          */}
          {scopeAction === 'edit' && linksTouched && (
            <p className="mt-3 flex items-start gap-2 text-xs text-[#8a5b3a] dark:text-amber-200">
              <IconInfoCircle size={14} className="shrink-0 mt-0.5" />
              Link and star changes apply to this event only.
            </p>
          )}
        </div>
      </Modal>
    </Modal>
  );
};

export default EditEventModal;
export type { EventFormData, EventDeleteOptions };

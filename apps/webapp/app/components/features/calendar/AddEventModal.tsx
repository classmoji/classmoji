import { useEffect, useMemo, useState } from 'react';
import { Modal, Form, Input, Select, DatePicker, TimePicker, Checkbox, Button, Radio } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import {
  IconInfoCircle,
  IconCalendarEvent,
  IconClock,
  IconMapPin,
  IconVideo,
  IconRepeat,
  IconLink,
} from '@tabler/icons-react';
import {
  buildEventWindow,
  getEventTypeLabel,
  getEventTypeChipClass,
  meetingLinkRule,
} from './utils';
import {
  buildLinkOptions,
  createLinkTagRender,
  renderLinkOption,
  useFeaturedLink,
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

interface PageOption {
  id: string;
  title: string;
  /** Staff pickers offer drafts, marked as such. See the calendar loaders. */
  is_draft?: boolean;
}

interface SlideOption {
  id: string;
  title: string;
  is_draft?: boolean;
}

interface AssignmentOption {
  id: string;
  title: string;
  /** Always published today — the loaders do not offer unpublished ones. */
  is_draft?: boolean;
  /** Null for quiz/form assignments, which have no repository. */
  repository?: { title: string } | null;
}

export interface AddEventDefaults {
  date?: Dayjs;
  start_time?: Dayjs;
  end_time?: Dayjs;
}

interface AddEventModalProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (eventData: Record<string, unknown>) => void | Promise<void>;
  loading?: boolean;
  allowedEventTypes?: string[];
  pages?: PageOption[];
  slides?: SlideOption[];
  assignments?: AssignmentOption[];
  /** Prefill date/start/end (e.g. from a drag-selected calendar range). */
  defaultValues?: AddEventDefaults | null;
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

const AddEventModal = ({
  open,
  onClose,
  onSubmit,
  loading = false,
  allowedEventTypes = ALL_EVENT_TYPES,
  pages = [],
  slides = [],
  assignments = [],
  defaultValues = null,
}: AddEventModalProps) => {
  const eventTypes = allowedEventTypes.length > 0 ? allowedEventTypes : ALL_EVENT_TYPES;
  const [form] = Form.useForm();
  const [isRecurring, setIsRecurring] = useState(false);
  const [hasEndDate, setHasEndDate] = useState(false);

  // antd only applies initialValues on first mount, so push drag-selected
  // ranges into the form each time the modal opens with defaults.
  useEffect(() => {
    if (open && defaultValues) {
      form.setFieldsValue(defaultValues);
    }
  }, [open, defaultValues, form]);

  const [linkedPageIds, setLinkedPageIds] = useState<string[]>([]);
  const [linkedSlideIds, setLinkedSlideIds] = useState<string[]>([]);
  const [linkedAssignmentIds, setLinkedAssignmentIds] = useState<string[]>([]);

  // One star across all three pickers — see useFeaturedLink.
  const { featured, setFeatured, toggleFeatured, keepFeaturedWithin } = useFeaturedLink();

  const pagePicker = useMemo(() => buildLinkOptions(pages), [pages]);
  const slidePicker = useMemo(() => buildLinkOptions(slides), [slides]);
  const assignmentPicker = useMemo(
    () =>
      buildLinkOptions(assignments, a =>
        a.repository?.title ? `${a.repository.title}: ${a.title}` : a.title
      ),
    [assignments]
  );

  const resetAll = () => {
    form.resetFields();
    setIsRecurring(false);
    setHasEndDate(false);
    setLinkedPageIds([]);
    setLinkedSlideIds([]);
    setLinkedAssignmentIds([]);
    setFeatured(null);
  };

  const handleSubmit = async () => {
    try {
      const values = await form.validateFields();

      const { start, end } = buildEventWindow(
        values.date.toDate(),
        values.start_time.toDate(),
        values.end_time.toDate()
      );

      const eventData = {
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
        // Links — and the star on one of them — belong to an occurrence date,
        // and a recurring event has none until it is expanded. Both travel
        // together for exactly that reason.
        ...(isRecurring
          ? {}
          : {
              linkedPageIds,
              linkedSlideIds,
              linkedAssignmentIds,
              featuredKind: featured?.kind ?? null,
              featuredId: featured?.id ?? null,
            }),
      };

      await onSubmit(eventData);
      resetAll();
    } catch (error: unknown) {
      console.error('Form validation failed:', error);
    }
  };

  const handleCancel = () => {
    resetAll();
    onClose();
  };

  const hasLinks = pages.length > 0 || slides.length > 0 || assignments.length > 0;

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
      <Form
        form={form}
        layout="vertical"
        requiredMark={false}
        initialValues={{
          event_type: eventTypes[0] ?? 'OFFICE_HOURS',
          date: dayjs(),
          start_time: dayjs(),
          end_time: dayjs().add(1, 'hour'),
        }}
      >
        {/* Gmail-style header */}
        <div className="flex items-center justify-between gap-3 px-5 py-3 bg-stone-50 dark:bg-neutral-800/60 border-b border-line">
          <span className="text-sm font-semibold text-ink-0">New event</span>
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
          {/* Big title field — Gmail "Subject" style */}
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
              rules={[meetingLinkRule()]}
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
                {isRecurring ? (
                  <div className="flex items-start gap-2 rounded-lg bg-[#FEF3EC] dark:bg-amber-900/20 border border-[#F4D8C5] dark:border-amber-800/40 px-3 py-2 text-xs text-[#8a5b3a] dark:text-amber-200">
                    <IconInfoCircle size={14} className="shrink-0 mt-0.5" />
                    <div>
                      For recurring events, link resources to individual dates after creation.
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {pages.length > 0 && (
                      <Select
                        mode="multiple"
                        placeholder="Link pages"
                        // The placeholder is a span in antd, not an input
                        // attribute, so a spec cannot find this picker by it.
                        // Prefixed per modal: both are mounted at once, and an
                        // unprefixed id would match two elements.
                        data-testid="add-calendar-link-pages"
                        value={linkedPageIds}
                        onChange={ids => {
                          setLinkedPageIds(ids);
                          keepFeaturedWithin('page', ids);
                        }}
                        options={pagePicker.options}
                        optionRender={renderLinkOption}
                        tagRender={createLinkTagRender({
                          kind: 'page',
                          meta: pagePicker.meta,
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
                        data-testid="add-calendar-link-slides"
                        value={linkedSlideIds}
                        onChange={ids => {
                          setLinkedSlideIds(ids);
                          keepFeaturedWithin('slide', ids);
                        }}
                        options={slidePicker.options}
                        optionRender={renderLinkOption}
                        tagRender={createLinkTagRender({
                          kind: 'slide',
                          meta: slidePicker.meta,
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
                        data-testid="add-calendar-link-assignments"
                        value={linkedAssignmentIds}
                        onChange={ids => {
                          setLinkedAssignmentIds(ids);
                          keepFeaturedWithin('assignment', ids);
                        }}
                        options={assignmentPicker.options}
                        optionRender={renderLinkOption}
                        tagRender={createLinkTagRender({
                          kind: 'assignment',
                          meta: assignmentPicker.meta,
                          featured,
                          onToggleFeatured: toggleFeatured,
                        })}
                        showSearch={{ optionFilterProp: 'label' }}
                        allowClear
                        className="w-full"
                      />
                    )}
                  </div>
                )}
              </InlineRow>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-line bg-stone-50/60 dark:bg-neutral-800/40">
          <Button onClick={handleCancel} type="text">
            Discard
          </Button>
          <Button
            type="primary"
            loading={loading}
            onClick={handleSubmit}
            style={{ backgroundColor: '#1f883d', borderColor: '#1f883d' }}
          >
            Save
          </Button>
        </div>
      </Form>
    </Modal>
  );
};

export default AddEventModal;

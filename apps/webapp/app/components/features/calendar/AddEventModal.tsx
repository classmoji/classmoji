import { useEffect, useMemo, useState } from 'react';
import { Modal, Form, Select, Button } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { IconInfoCircle } from '@tabler/icons-react';
import { buildEventWindow } from './utils';
import EventFormFields from './EventFormFields';
import {
  buildLinkOptions,
  createLinkTagRender,
  renderLinkOption,
  useFeaturedLink,
} from './linkTagRender';

const ALL_EVENT_TYPES = ['OFFICE_HOURS', 'LECTURE', 'LAB', 'ASSESSMENT'];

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
      title="New event"
      width={560}
      centered
      footer={[
        <Button key="cancel" onClick={handleCancel} disabled={loading}>
          Cancel
        </Button>,
        <Button key="submit" type="primary" loading={loading} onClick={handleSubmit}>
          Save
        </Button>,
      ]}
    >
      {/* Named, so its field ids differ from the Edit modal's: both are mounted at once. */}
      <Form
        form={form}
        name="add-event"
        layout="vertical"
        requiredMark={false}
        className="mt-4 max-h-[70vh] overflow-y-auto px-1 -mx-1"
        initialValues={{
          event_type: eventTypes[0] ?? 'OFFICE_HOURS',
          date: dayjs(),
          start_time: dayjs(),
          end_time: dayjs().add(1, 'hour'),
        }}
      >
        <EventFormFields
          eventTypes={eventTypes}
          isRecurring={isRecurring}
          onRecurringChange={setIsRecurring}
          hasEndDate={hasEndDate}
          onHasEndDateChange={setHasEndDate}
        />

        {hasLinks && (
          <Form.Item label="Linked resources" className="mb-0!">
            {isRecurring ? (
              <div className="cm-banner cm-banner-amber items-start! gap-2! rounded-lg! px-3! py-2! text-xs!">
                <IconInfoCircle size={14} className="shrink-0 mt-0.5" />
                <div>For recurring events, link resources to individual dates after creation.</div>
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
          </Form.Item>
        )}
      </Form>
    </Modal>
  );
};

export default AddEventModal;

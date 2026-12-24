import { Checkbox, DatePicker, Form, Input, Radio, Select, TimePicker } from 'antd';
import { getEventTypeLabel, getEventTypePillClass, meetingLinkRule } from './utils';

const DAYS_OF_WEEK = [
  { value: 'monday', label: 'Mon' },
  { value: 'tuesday', label: 'Tue' },
  { value: 'wednesday', label: 'Wed' },
  { value: 'thursday', label: 'Thu' },
  { value: 'friday', label: 'Fri' },
  { value: 'saturday', label: 'Sat' },
  { value: 'sunday', label: 'Sun' },
];

interface EventFormFieldsProps {
  eventTypes: string[];
  isRecurring: boolean;
  onRecurringChange: (isRecurring: boolean) => void;
  hasEndDate: boolean;
  onHasEndDateChange: (hasEndDate: boolean) => void;
  /** The link the event is stored with, which stays valid as it is (edit only). */
  storedMeetingLink?: string | null;
}

/**
 * The fields the Add and Edit event modals share. Rendered inside each
 * modal's own antd `Form`, which owns the values; the two recurrence switches
 * are plain state in the modal, since they decide what is submitted.
 */
const EventFormFields = ({
  eventTypes,
  isRecurring,
  onRecurringChange,
  hasEndDate,
  onHasEndDateChange,
  storedMeetingLink,
}: EventFormFieldsProps) => (
  <>
    <Form.Item
      name="title"
      label="Title"
      rules={[{ required: true, message: 'Please enter a title' }]}
    >
      <Input placeholder="e.g. Week 3 lecture" />
    </Form.Item>

    <Form.Item
      name="event_type"
      label="Type"
      rules={[{ required: true, message: 'Please select an event type' }]}
    >
      <Select
        disabled={eventTypes.length === 1}
        options={eventTypes.map(type => ({
          value: type,
          label: (
            <span className={`pill ${getEventTypePillClass(type)}`}>{getEventTypeLabel(type)}</span>
          ),
        }))}
      />
    </Form.Item>

    <div className="grid grid-cols-1 sm:grid-cols-3 gap-x-4">
      <Form.Item name="date" label="Date" rules={[{ required: true, message: 'Required' }]}>
        <DatePicker className="w-full" />
      </Form.Item>
      <Form.Item name="start_time" label="Start" rules={[{ required: true, message: 'Required' }]}>
        <TimePicker format="h:mm A" use12Hours className="w-full" />
      </Form.Item>
      <Form.Item name="end_time" label="End" rules={[{ required: true, message: 'Required' }]}>
        <TimePicker format="h:mm A" use12Hours className="w-full" />
      </Form.Item>
    </div>

    <div className="mb-6">
      <Checkbox checked={isRecurring} onChange={e => onRecurringChange(e.target.checked)}>
        Repeat
      </Checkbox>
      {isRecurring && (
        <div className="mt-3 rounded-lg bg-page-over px-4 py-3 space-y-3">
          <Form.Item
            name="recurrence_days"
            label="Repeat on"
            rules={[{ required: true, message: 'Please select at least one day' }]}
            className="mb-0!"
          >
            <Checkbox.Group options={DAYS_OF_WEEK} />
          </Form.Item>
          <div>
            <div className="text-sm mb-2 text-ink-1">Ends</div>
            <Radio.Group
              value={hasEndDate ? 'on' : 'never'}
              onChange={e => onHasEndDateChange(e.target.value === 'on')}
              className="flex gap-4"
            >
              <Radio value="never">Never</Radio>
              <Radio value="on">On date</Radio>
            </Radio.Group>
            {hasEndDate && (
              <Form.Item
                name="recurrence_until"
                rules={[{ required: true, message: 'Please select an end date' }]}
                className="mb-0! mt-2!"
              >
                <DatePicker className="w-full" />
              </Form.Item>
            )}
          </div>
        </div>
      )}
    </div>

    <Form.Item name="location" label="Location">
      <Input placeholder="Room or building (optional)" />
    </Form.Item>

    <Form.Item
      name="meeting_link"
      label="Meeting link"
      rules={[meetingLinkRule(storedMeetingLink)]}
      validateTrigger="onBlur"
    >
      <Input placeholder="https://… (optional)" />
    </Form.Item>

    <Form.Item name="description" label="Description">
      <Input.TextArea autoSize={{ minRows: 4, maxRows: 8 }} placeholder="Details (optional)" />
    </Form.Item>
  </>
);

export default EventFormFields;

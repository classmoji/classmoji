import { Form, Input, Button, Space, Typography, Radio, Popconfirm } from 'antd';
import { useGitWeb } from '~/hooks/useGitWeb';
import { useState } from 'react';

import { IconMail, IconUser } from '@tabler/icons-react';

import { useGlobalFetcher } from '~/hooks';
import { Button as ClassmojiButton } from '@classmoji/ui-components';
import { isValidEmail, INVALID_EMAIL_MESSAGE } from '@classmoji/utils/email';
import { ActionTypes } from '~/constants';
import { InlineNotice } from '~/components';

const { Text } = Typography;

/**
 * The roles this form can grant, easiest first. Assistant is the default
 * because it is the common case; the order also runs least- to most-privileged,
 * so the dangerous option is never the one under the cursor.
 */
const ROLE_OPTIONS = [
  {
    value: 'ASSISTANT',
    label: 'Assistant',
    hint: 'Grades work assigned to them and helps run the class.',
  },
  {
    value: 'TEACHER',
    label: 'Teacher',
    hint: 'Teaches the class: content, quizzes and grading, but not class settings.',
  },
  {
    value: 'OWNER',
    label: 'Co-owner',
    hint: 'Full control of this classroom, including deleting it.',
  },
] as const;

type StaffRole = (typeof ROLE_OPTIONS)[number]['value'];

interface FormStaffProps {
  close: () => void;
  /**
   * Which role the form opens on. Assistant in the app — the common case — and
   * the whole point of the prop is that the co-owner branch (its warning and
   * its confirmation) can be rendered and asserted without driving the select.
   */
  initialRole?: StaffRole;
}

/**
 * Invite someone to the teaching staff by email, at any staff role.
 *
 * The chosen role is a HINT to the server, not a decision: the action validates
 * it against the staff roles and the whole route is OWNER-gated, so only an
 * owner can grant one.
 */
const FormStaff = ({ close, initialRole = 'ASSISTANT' }: FormStaffProps) => {
  // The co-owner note names the classroom's platform.
  const web = useGitWeb();
  const { fetcher, notify } = useGlobalFetcher();
  const [form] = Form.useForm();
  const [role, setRole] = useState<StaffRole>(initialRole);

  // Granting OWNER hands over the classroom, so it does not happen on one
  // click. Same convention as the row-level removals and the danger zone.
  const grantsOwnership = role === 'OWNER';

  const onFinish = (values: { name?: string; email: string }) => {
    notify(ActionTypes.SAVE_USER, 'Sending the invitation...');

    fetcher!.submit(
      { email: values.email.trim(), role, name: values.name?.trim() || null },
      {
        method: 'post',
        action: '?/inviteStaff',
        encType: 'application/json',
      }
    );

    close();
  };

  const submitButton = (
    <ClassmojiButton
      // A Popconfirm swallows the click to show its popup, so the co-owner
      // path submits from onConfirm instead of from the button itself.
      type={grantsOwnership ? 'button' : 'submit'}
      variant={grantsOwnership ? 'danger' : 'primary'}
    >
      <IconMail size={16} />
      {grantsOwnership ? 'Invite co-owner' : 'Send invitation'}
    </ClassmojiButton>
  );

  return (
    <Form form={form} layout="vertical" onFinish={onFinish} initialValues={{ role: initialRole }}>
      <Form.Item
        label="Role"
        name="role"
        extra={
          <Text type="secondary" className="text-xs">
            {ROLE_OPTIONS.find(option => option.value === role)?.hint}
          </Text>
        }
      >
        {/* A Radio.Group rather than a Select: with three options, showing all
            of them beats hiding the consequential one behind a dropdown. Same
            control the grader flag uses on the list page. */}
        <Radio.Group
          data-testid="staff-role"
          optionType="button"
          buttonStyle="solid"
          onChange={e => setRole(e.target.value as StaffRole)}
        >
          {ROLE_OPTIONS.map(({ value, label }) => (
            <Radio.Button key={value} value={value}>
              {label}
            </Radio.Button>
          ))}
        </Radio.Group>
      </Form.Item>

      {grantsOwnership && (
        <InlineNotice tone="warning" className="mb-4 text-xs" padding="0.75rem">
          <p className="font-medium">A co-owner has full control of this classroom.</p>
          <p className="mt-1">
            That includes changing every setting, managing the whole teaching staff, and deleting
            the classroom and everything in it.
          </p>
          <p className="mt-1">
            {web.isGitLab
              ? 'Co-owner is a Classmoji role, not a Gitlab group owner. Anything that runs with the requester’s own Gitlab credentials, such as the Gitlab cleanup offered when a classroom is deleted, will fail for a co-owner who is not an owner of the Gitlab group.'
              : 'Co-owner is a Classmoji role, not a Github organization admin. Anything that runs with the requester’s own Github credentials, such as the Github cleanup offered when a classroom is deleted, will fail for a co-owner who is not an admin of the Github organization.'}
          </p>
        </InlineNotice>
      )}

      <Form.Item
        label="Email"
        name="email"
        rules={[
          { required: true, whitespace: true, message: 'Enter their email address' },
          {
            validator: (_, value?: string) =>
              !value?.trim() || isValidEmail(value.trim())
                ? Promise.resolve()
                : Promise.reject(new Error(INVALID_EMAIL_MESSAGE)),
          },
        ]}
        extra={
          <Text type="secondary" className="text-xs">
            They get an email with a link to accept. It doesn&rsquo;t have to match their{' '}
            {web.isGitLab ? 'Gitlab' : 'Github'} account.
          </Text>
        }
      >
        <Input
          type="email"
          autoComplete="off"
          placeholder="name@school.edu"
          prefix={<IconMail size={16} />}
        />
      </Form.Item>

      <Form.Item label="Name (optional)" name="name">
        <Input autoComplete="off" maxLength={200} prefix={<IconUser size={16} />} />
      </Form.Item>

      <Form.Item className="mb-0 mt-6">
        <Space className="w-full justify-end">
          <Button onClick={close}>Cancel</Button>
          {grantsOwnership ? (
            <Popconfirm
              title="Invite this person as a co-owner?"
              description={
                <div className="max-w-xs text-xs">
                  <p>
                    A co-owner has full control of this classroom: every setting, the whole teaching
                    staff, and deleting the classroom and everything in it. There is no undo for
                    what they delete.
                  </p>
                  <p className="mt-2">
                    {web.isGitLab
                      ? 'Co-owner is a Classmoji role, not a Gitlab group owner. Operations that use the requester’s own Gitlab credentials, such as the Gitlab cleanup offered when a classroom is deleted, will fail for a co-owner who is not an owner of the Gitlab group.'
                      : 'Co-owner is a Classmoji role, not a Github organization admin. Operations that use the requester’s own Github credentials, such as the Github cleanup offered when a classroom is deleted, will fail for a co-owner who is not an admin of the Github organization.'}
                  </p>
                </div>
              }
              onConfirm={() => form.submit()}
              okButtonProps={{ danger: true, className: 'btn btn-sm btn-danger' }}
              cancelButtonProps={{ className: 'btn btn-sm' }}
              okText="Invite co-owner"
              cancelText="Cancel"
              placement="topRight"
              styles={{ root: { maxWidth: 300 } }}
            >
              {submitButton}
            </Popconfirm>
          ) : (
            submitButton
          )}
        </Space>
      </Form.Item>
    </Form>
  );
};

export default FormStaff;

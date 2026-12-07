import { Modal, Form, InputNumber, Button, Select, Checkbox, Input } from 'antd';
import { IconCoin, IconUsers, IconInfoCircle } from '@tabler/icons-react';

import { useState, useEffect } from 'react';
import { auth } from '@trigger.dev/sdk';
import { namedAction } from '~/utils/namedAction.server';
import { nanoid } from 'nanoid';

import { ClassmojiService } from '@classmoji/services';
import { useGlobalFetcher, useRouteDrawer } from '~/hooks';
import Tasks from '@classmoji/tasks';
import { requireClassroomAdmin, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import { auditActor } from '~/utils/auditActor.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

const InlineRow = ({
  icon: Icon,
  children,
}: {
  icon: React.ComponentType<{ size?: number; className?: string; strokeWidth?: number }>;
  children: React.ReactNode;
}) => (
  <div className="flex items-start gap-3 py-1.5">
    <Icon size={18} strokeWidth={1.75} className="shrink-0 mt-2.5 text-ink-4" />
    <div className="flex-1 min-w-0">{children}</div>
  </div>
);

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug } = params;

  const { classroom } = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'TOKEN_GRANT',
    action: 'view_form',
  });

  const students = await ClassmojiService.classroomMembership.findUsersByRole(classroom.id, 'STUDENT', {
    // Not the class creator's test student ("Student view").
    is_test_student: false,
  });
  return { students };
};

const AdminTokensNew = ({ loaderData }: Route.ComponentProps) => {
  const { opened, close } = useRouteDrawer({});
  const { students } = loaderData;
  const [form] = Form.useForm();
  const [allStudents, setAllStudents] = useState(false);
  const { fetcher } = useGlobalFetcher();

  const isLoading = fetcher!.state === 'submitting';

  useEffect(() => {
    if (allStudents) {
      form.setFieldValue('students', []);
    }
  }, [allStudents]); // form instance is stable and doesn't need to be in dependencies

  const onFinish = (values: Record<string, unknown>) => {
    const body = {
      ...values,
      students: allStudents
        ? students.map((student: { name: string | null; id: string }) => JSON.stringify(student))
        : (values.students as string[]) || [],
    };

    fetcher!.submit(body, {
      method: 'post',
      action: '?/assignTokens',
      encType: 'application/json',
    });

    close();
  };

  const validateTokens = (_: unknown, value: number | null) => {
    if (!value || value <= 0) {
      return Promise.reject(new Error('Number of tokens must be greater than zero'));
    }
    return Promise.resolve();
  };

  const validateStudents = (_: unknown, value: string[] | null) => {
    if (!allStudents && (!value || value.length === 0)) {
      return Promise.reject(
        new Error('Please select at least one student or check "All students"')
      );
    }
    return Promise.resolve();
  };

  const handleAllStudentsChange = (e: { target: { checked: boolean } }) => {
    const checked = e.target.checked;
    setAllStudents(checked);

    if (checked) {
      form.setFieldValue('students', []);
      form.validateFields(['students']);
    }
  };

  return (
    <Modal
      open={opened}
      onCancel={close}
      title={null}
      footer={null}
      width={560}
      centered
      closable={false}
      mask={{ closable: true }}
      destroyOnHidden
      styles={{
        container: { padding: 0, borderRadius: 16, overflow: 'hidden', maxWidth: '90vw' },
        body: { padding: 0 },
        header: { display: 'none' },
        footer: { display: 'none' },
      }}
    >
      <Form
        form={form}
        layout="vertical"
        onFinish={onFinish}
        disabled={isLoading}
        requiredMark={false}
      >
        {/* Gmail-style header */}
        <div className="flex items-center justify-between gap-3 px-5 py-3 bg-stone-50 dark:bg-neutral-800/60 border-b border-line">
          <span className="text-sm font-semibold text-ink-0">Assign Extension Tokens</span>
          <button
            type="button"
            onClick={close}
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
          {/* Big amount field — Gmail "Subject" style */}
          <Form.Item
            name="num_tokens"
            rules={[
              { required: true, message: 'Please enter number of tokens' },
              { validator: validateTokens },
            ]}
            className="!mb-3"
          >
            {/* Starting focus: antd 6's modal would otherwise focus its Close button. */}
            <InputNumber
              autoFocus
              data-tour="tokens-new-amount"
              min={1}
              variant="borderless"
              placeholder="Number of tokens"
              // No padding override: antd 6 pads this root, where antd 5 padded the
              // inner input (and `!px-0` on the root did nothing).
              className="!text-lg !font-semibold"
              style={{ width: '100%' }}
            />
          </Form.Item>

          <div className="h-px bg-line" />

          <InlineRow icon={IconCoin}>
            <div className="flex items-center gap-2 py-2 text-sm text-ink-2">
              {students.length > 0
                ? `${students.length} student${students.length !== 1 ? 's' : ''} in this class`
                : 'No students enrolled yet'}
            </div>
          </InlineRow>

          <InlineRow icon={IconUsers}>
            <Form.Item className="!mb-1 !mt-1">
              <Checkbox
                data-tour="tokens-new-all-students"
                checked={allStudents}
                onChange={handleAllStudentsChange}
              >
                <span className="text-sm">Assign to all students</span>
              </Checkbox>
            </Form.Item>

            {!allStudents && (
              <Form.Item
                name="students"
                className="!mb-0"
                rules={[{ validator: validateStudents }]}
              >
                <Select
                  data-tour="tokens-new-students"
                  mode="multiple"
                  placeholder="Search and select students…"
                  showSearch={{
                    filterOption: (input, option) => {
                      return (option as { label: string })!.label
                        .toLowerCase()
                        .includes(input.toLowerCase());
                    },
                  }}
                  allowClear
                  maxTagCount="responsive"
                  className="w-full"
                  options={students.map((student: { name: string | null; id: string }) => ({
                    label: student.name,
                    value: JSON.stringify(student),
                  }))}
                />
              </Form.Item>
            )}
          </InlineRow>

          <InlineRow icon={IconInfoCircle}>
            <Form.Item name="description" className="!mb-0 !mt-1">
              <Input.TextArea
                variant="borderless"
                autoSize={{ minRows: 1, maxRows: 4 }}
                placeholder="Add description"
                className="!px-0"
                maxLength={500}
              />
            </Form.Item>
          </InlineRow>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-line bg-stone-50/60 dark:bg-neutral-800/40">
          <Button onClick={close} type="text" disabled={isLoading}>
            Discard
          </Button>
          <Button
            data-tour="tokens-new-submit"
            type="primary"
            htmlType="submit"
            loading={isLoading}
            disabled={students.length === 0}
            style={{ backgroundColor: '#1f883d', borderColor: '#1f883d' }}
          >
            {isLoading ? 'Assigning…' : 'Assign Extension Tokens'}
          </Button>
        </div>
      </Form>
    </Modal>
  );
};

/** The user id a submitted student selection names (an object or its JSON), or null. */
const studentIdOf = (selection: unknown): string | null => {
  let value = selection;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const id = (value as { id?: unknown } | null)?.id;
  return typeof id === 'string' && id !== '' ? id : null;
};

export const action = async ({ params, request }: Route.ActionArgs) => {
  const { class: classSlug } = params;

  const gate = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'TOKEN_GRANT',
    action: 'assign_tokens_bulk',
  });
  const { classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId: gate.userId, classroom, role: membership?.role },
    'web:admin.tokens.new'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();
  const sessionId = nanoid();

  const accessToken = await auth.createPublicToken({
    scopes: {
      read: {
        tags: [`session_${sessionId}`],
      },
    },
  });

  return namedAction(request, {
    async assignTokens() {
      const { num_tokens, students, description } = data;

      if (!Array.isArray(students) || students.length === 0) {
        throw new Error('No students selected for token assignment');
      }

      // Each selection is a student (or its JSON); only its id is read, and
      // only students of this classroom get a grant. The run names the student
      // (the progress panel's row) from the classroom's own records.
      const recipients = await ClassmojiService.classroomMembership.studentsInClassroomByIds(
        classroom.id,
        students.map(studentIdOf)
      );
      if (recipients.length === 0) {
        throw new Error('No students of this class were selected for token assignment');
      }

      // Each run records its grant for the owner who sent the form (one
      // TOKEN_GRANT row per student, written by token.grantTokens); built
      // before any run is queued.
      const actor = await auditActor(request, gate, 'web:tokens.grant');
      const payloads = recipients.map(student => ({
        payload: {
          student,
          classroomId: classroom.id,
          amount: parseInt(num_tokens, 10),
          // Omit when blank; sending null breaks the non-nullable description column.
          description: description || undefined,
          auditActor: actor,
        },
        options: {
          tags: [`session_${sessionId}`],
        },
      }));

      await Tasks.assignTokensToStudentTask.batchTrigger(payloads);

      return {
        triggerSession: {
          accessToken,
          id: sessionId,
          numStudentsToAssignTokens: payloads.length,
        },
      };
    },
  });
};

export default AdminTokensNew;

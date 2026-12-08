import { Modal, Button, Alert, Table, Input } from 'antd';
import { useState, useMemo } from 'react';
import { PlusOutlined, CheckCircleOutlined, CloseCircleOutlined } from '@ant-design/icons';
import { IconUserPlus } from '@tabler/icons-react';

import { useParams } from 'react-router';
import { useGlobalFetcher, useRouteDrawer } from '~/hooks';
import { ClassmojiService } from '@classmoji/services';
import { SectionHeader } from '~/components';
import { action } from './action';
import { parseStudentInput } from './utils';
import { requireClassroomAdmin } from '~/utils/routeAuth.server';
import type { Route } from './+types/route';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  const { classroom } = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'STUDENT_ROSTER',
    action: 'view_add_form',
  });

  const students = await ClassmojiService.classroomMembership.findUsersByRole(
    classroom.id,
    'STUDENT'
  );

  return { students };
};

const AddStudents = ({ loaderData }: Route.ComponentProps) => {
  const { opened, close } = useRouteDrawer({ initialOpen: true });
  const { students: currentStudents } = loaderData;
  const { fetcher, notify } = useGlobalFetcher();
  const { class: classSlug } = useParams();

  const [inputText, setInputText] = useState('');
  const [parsed, setParsed] = useState<{ name?: string; email?: string; error?: string }[] | null>(
    null
  );

  // Create lookup set for duplicate detection
  const currentByEmail = useMemo(
    () => new Set(currentStudents.map((s: { email?: string | null }) => s.email?.toLowerCase())),
    [currentStudents]
  );

  // Categorize parsed students
  const categorized = useMemo(() => {
    if (!parsed) return { valid: [], skipped: [] };

    const valid = [];
    const skipped = [];
    const seenEmails = new Set();

    for (const student of parsed) {
      if (student.error) {
        skipped.push({ ...student, reason: student.error });
      } else if (currentByEmail.has(student.email)) {
        skipped.push({ ...student, reason: 'Already enrolled' });
      } else if (seenEmails.has(student.email)) {
        skipped.push({ ...student, reason: 'Duplicate in input' });
      } else {
        valid.push(student);
        seenEmails.add(student.email);
      }
    }

    return { valid, skipped };
  }, [parsed, currentByEmail]);

  const handleParse = () => {
    const result = parseStudentInput(inputText);
    setParsed(result);
  };

  const handleSubmit = () => {
    if (categorized.valid.length === 0) return;

    notify('ADD_STUDENTS', 'Inviting students...');

    fetcher!.submit(
      { students: categorized.valid },
      {
        method: 'post',
        action: `/admin/${classSlug}/students/add`,
        encType: 'application/json',
      }
    );

    close();
  };

  const handleReset = () => {
    setInputText('');
    setParsed(null);
  };

  const columns = [
    {
      title: 'Name',
      dataIndex: 'name',
      render: (name: string) => (
        <span className="font-medium text-gray-800 dark:text-gray-100">{name || '-'}</span>
      ),
    },
    {
      title: 'Email',
      dataIndex: 'email',
      render: (email: string) => <span className="text-ink-2">{email || '-'}</span>,
    },
  ];

  const validColumns = [
    ...columns,
    {
      title: 'Status',
      width: 80,
      render: () => (
        <span className="pill pill-capsule pill-mint">
          <CheckCircleOutlined />
          OK
        </span>
      ),
    },
  ];

  const skippedColumns = [
    ...columns,
    {
      title: 'Reason',
      dataIndex: 'reason',
      width: 180,
      render: (reason: string) => (
        <span className="pill pill-capsule pill-rose" style={{ textTransform: 'none' }}>
          <CloseCircleOutlined />
          {reason}
        </span>
      ),
    },
  ];

  const submitting = fetcher!.state === 'submitting';
  const canAdd = parsed !== null && categorized.valid.length > 0;

  return (
    <Modal
      open={opened}
      onCancel={close}
      title={null}
      footer={null}
      width={720}
      centered
      closable={false}
      mask={{ closable: true }}
      styles={{
        container: { padding: 0, borderRadius: 16, overflow: 'hidden', maxWidth: '90vw' },
        body: { padding: 0 },
        header: { display: 'none' },
        footer: { display: 'none' },
      }}
    >
      {/* Gmail-style header */}
      <div className="flex items-center justify-between gap-3 px-5 py-3 bg-stone-50 dark:bg-neutral-800/60 border-b border-line">
        <div className="flex items-center gap-2.5 min-w-0">
          <IconUserPlus size={18} strokeWidth={1.75} className="shrink-0 text-ink-3" />
          <div className="min-w-0">
            <div className="text-sm font-semibold text-ink-0 truncate">Add students</div>
            <div className="text-xs text-ink-3 truncate">Bulk add students to your class</div>
          </div>
        </div>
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
      <div className="px-5 pt-4 pb-4 space-y-4 max-h-[70vh] overflow-y-auto">
        <SectionHeader
          title="Paste student information"
          subtitle="One student per line"
          size="sm"
        />

        {/* Starting focus: antd 6's modal would otherwise focus its Close button. */}
        <Input.TextArea
          autoFocus
          data-tour="students-add-roster"
          value={inputText}
          onChange={e => setInputText(e.target.value)}
          placeholder={`John Doe, john@school.edu\nJane Smith, jane@school.edu`}
          rows={6}
          className="font-mono text-sm"
          disabled={parsed !== null}
        />

        {parsed !== null && (
          <>
            {categorized.valid.length > 0 && (
              <>
                <div className="h-px bg-line" />
                <SectionHeader
                  title="Ready to add"
                  subtitle="These students will be enrolled"
                  size="sm"
                  count={categorized.valid.length}
                />
                <Table
                  columns={validColumns}
                  dataSource={categorized.valid}
                  size="small"
                  scroll={{ x: 'max-content' }}
                  rowKey="key"
                  pagination={false}
                  rowClassName="bg-green-50 dark:bg-emerald-500/[0.06]"
                />
              </>
            )}

            {categorized.skipped.length > 0 && (
              <>
                <div className="h-px bg-line" />
                <SectionHeader
                  title="Skipped"
                  subtitle="These students will not be added"
                  size="sm"
                  count={categorized.skipped.length}
                />
                <Table
                  columns={skippedColumns}
                  dataSource={categorized.skipped}
                  size="small"
                  scroll={{ x: 'max-content' }}
                  rowKey="key"
                  pagination={false}
                  rowClassName="bg-gray-50 dark:bg-neutral-800/40 opacity-70"
                />
              </>
            )}

            {categorized.valid.length === 0 && categorized.skipped.length > 0 && (
              <Alert
                title="No new students to add"
                description="All students in your input are either already enrolled or have invalid data."
                type="warning"
                showIcon
              />
            )}
          </>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-line bg-stone-50/60 dark:bg-neutral-800/40">
        {parsed !== null && (
          <Button onClick={handleReset} type="text">
            Start over
          </Button>
        )}
        <Button onClick={close} type="text">
          Discard
        </Button>
        {parsed === null ? (
          <Button
            data-tour="students-add-parse"
            type="primary"
            onClick={handleParse}
            disabled={!inputText.trim()}
            style={{ backgroundColor: '#1f883d', borderColor: '#1f883d' }}
          >
            Parse students
          </Button>
        ) : (
          <Button
            data-tour="students-add-submit"
            type="primary"
            icon={<PlusOutlined />}
            onClick={handleSubmit}
            disabled={!canAdd}
            loading={submitting}
            style={{ backgroundColor: '#1f883d', borderColor: '#1f883d' }}
          >
            Add {categorized.valid.length} student{categorized.valid.length !== 1 && 's'}
          </Button>
        )}
      </div>
    </Modal>
  );
};

export { action };

export default AddStudents;

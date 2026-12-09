import { Popconfirm, Table } from 'antd';
import { Link } from 'react-router';
import dayjs from 'dayjs';
import { StatusChip } from '@classmoji/ui-components';
import { useGitWeb } from '~/hooks/useGitWeb';
import { gitTerms } from '~/utils/gitWeb';
import { withNavFrom } from '~/utils/navFrom';
import { withPagesBackLink } from '~/utils/pagesBackLink';
import {
  IconFileText,
  IconFolder,
  IconForms,
  IconHelpCircle,
  type Icon,
} from '@tabler/icons-react';

/** An assignment as the flat list and the module tab render it. */
export interface AssignmentRowData {
  id: string;
  title: string;
  type: string;
  /** REPO assignments: ISSUE (close an issue) or REPO (a push submits). */
  submission_mode?: 'ISSUE' | 'REPO' | string;
  /** REPO assignments: where feedback goes (`FeedbackPlace`). */
  feedback_place?: string;
  weight: number;
  is_extra_credit: boolean;
  is_published: boolean;
  grades_released: boolean;
  release_at: string | Date | null;
  student_deadline: string | Date | null;
  grader_deadline: string | Date | null;
  /** Empty = the classroom's default price. */
  tokens_per_hour: number | null;
  description?: string;
  module: { id: string; title: string; slug: string | null; position?: number };
  repository?: { id: string; title: string } | null;
  quiz?: { id: string; name: string } | null;
  form?: { id: string; title: string; slug?: string | null } | null;
  /**
   * Pages / slide decks attached to the assignment (PageLink / SlideLink
   * rows), in resolved order (lowest `order`, then `created_at` — the pinned
   * instructions page, when there is one, always comes first). A page's
   * `order` below 0 marks it as that pin (see AssignmentFormModal's
   * `instructions_page_id` prefill). `title`/`is_draft` are only populated by
   * the module card's own data path (module.service's `ASSIGNMENT_INCLUDE`,
   * which includes the full page row): a row from the flat Assignments list
   * (assignment.service's `LIST_INCLUDE`, `id` only) leaves them undefined.
   */
  pages?: Array<{ page: { id: string; title?: string | null; is_draft?: boolean }; order: number }>;
  slides?: Array<{ slide: { id: string } }>;
  _count?: { git_repo_assignments: number };
}

/** "Repo · Push" / "Repo · Issue" for REPO assignments, the plain type otherwise — Title Case,
 * since this is a Tag's content, not inline prose. */
export const assignmentTypeLabel = (a: AssignmentRowData, isGitLab = false): string => {
  const base = assignmentTypeName(a.type);
  if (a.type !== 'REPO') return base;
  return `${base} · ${a.submission_mode === 'REPO' ? 'Push' : gitTerms(isGitLab).Issue}`;
};

// Repo=Amber, Quiz=Mint, Form=Orchid — the same hues CourseworkTypeTag uses
// for this exact meaning, reusing the already-real .chip-asgn/.chip-quiz/
// .chip-form classes rather than inventing a third color scheme.
export const ASSIGNMENT_TYPE_META: Record<
  string,
  { label: string; icon: Icon; chipClass: string }
> = {
  REPO: { label: 'Repo', icon: IconFolder, chipClass: 'chip-asgn' },
  QUIZ: { label: 'Quiz', icon: IconHelpCircle, chipClass: 'chip-quiz' },
  FORM: { label: 'Form', icon: IconForms, chipClass: 'chip-form' },
};

/** The type's display name. */
export const assignmentTypeName = (type: string): string =>
  ASSIGNMENT_TYPE_META[type]?.label ?? type;

/** The thing an assignment points at, by type. */
export const assignmentTarget = (a: AssignmentRowData): string | null => {
  switch (a.type) {
    case 'REPO':
      return a.repository?.title ?? null;
    case 'QUIZ':
      return a.quiz?.name ?? null;
    case 'FORM':
      return a.form?.title ?? null;
    default:
      return null;
  }
};

const fmt = (value: string | Date | null, withTime = false) =>
  value ? dayjs(value).format(withTime ? 'MMM D, h:mm A' : 'MMM D') : '—';

interface AssignmentsTableProps {
  assignments: AssignmentRowData[];
  classSlug: string;
  /** Show which module each row belongs to (the flat page); off inside a module. */
  showModuleColumn?: boolean;
  onEdit: (assignment: AssignmentRowData) => void;
  onDelete: (assignment: AssignmentRowData) => void;
  busy?: boolean;
  emptyText?: string;
  /**
   * Whether the classroom shows quizzes (`loadQuizzesVisible`). Without it the
   * empty state names no quiz. Absent means hidden.
   */
  quizzesVisible?: boolean;
}

const AssignmentsTable = ({
  assignments,
  classSlug,
  showModuleColumn = true,
  onEdit,
  onDelete,
  busy = false,
  emptyText = 'No assignments yet',
  quizzesVisible = false,
}: AssignmentsTableProps) => {
  const web = useGitWeb();
  const columns = [
    {
      title: 'Assignment',
      key: 'title',
      ellipsis: true,
      render: (_: unknown, a: AssignmentRowData) => (
        <div className="flex items-center gap-2 min-w-0">
          <IconFileText size={16} className="text-gray-400 shrink-0" />
          {a.type === 'REPO' ? (
            <Link
              to={withNavFrom(`/admin/${classSlug}/assignments/${a.id}`, 'modules')}
              className="text-ink-1 truncate hover:underline underline-offset-2"
            >
              {a.title}
            </Link>
          ) : a.type === 'QUIZ' && a.quiz && quizzesVisible ? (
            <Link
              to={withNavFrom(`/admin/${classSlug}/quizzes/${a.quiz.id}`, 'modules')}
              className="text-ink-1 truncate hover:underline underline-offset-2"
            >
              {a.title}
            </Link>
          ) : a.type === 'FORM' ? (
            <Link
              to={withPagesBackLink(
                `/admin/${classSlug}/forms${a.form?.slug ? `/${encodeURIComponent(a.form.slug)}` : ''}`,
                'Modules',
                `/admin/${classSlug}/modules`
              )}
              className="text-ink-1 truncate hover:underline underline-offset-2"
            >
              {a.title}
            </Link>
          ) : (
            <span className="text-ink-1 truncate">{a.title}</span>
          )}
          {a.is_extra_credit && <span className="chip chip-extra-credit">EC</span>}
        </div>
      ),
    },
    {
      title: 'Type',
      key: 'type',
      width: 120,
      render: (_: unknown, a: AssignmentRowData) => {
        const meta = ASSIGNMENT_TYPE_META[a.type];
        return (
          <span className={`chip ${meta?.chipClass ?? 'chip-ghost'}`}>
            {assignmentTypeLabel(a, web.isGitLab)}
          </span>
        );
      },
    },
    {
      title: 'Target',
      key: 'target',
      ellipsis: true,
      render: (_: unknown, a: AssignmentRowData) => (
        <span className="text-ink-2">{assignmentTarget(a) ?? '—'}</span>
      ),
    },
    {
      title: 'Module',
      key: 'module',
      ellipsis: true,
      render: (_: unknown, a: AssignmentRowData) => (
        <Link
          to={`/admin/${classSlug}/modules/${a.module.slug ?? a.module.id}`}
          className="text-ink-2 hover:text-ink-1"
        >
          {a.module.title}
        </Link>
      ),
    },
    {
      title: 'Weight',
      key: 'weight',
      width: 90,
      sorter: (x: AssignmentRowData, y: AssignmentRowData) => x.weight - y.weight,
      render: (_: unknown, a: AssignmentRowData) => (
        <span className="text-ink-2 tabular-nums">{a.weight}%</span>
      ),
    },
    {
      title: 'Release',
      key: 'release',
      width: 110,
      render: (_: unknown, a: AssignmentRowData) => (
        <span className="text-ink-2">{fmt(a.release_at)}</span>
      ),
    },
    {
      title: 'Due',
      key: 'due',
      width: 140,
      sorter: (x: AssignmentRowData, y: AssignmentRowData) =>
        dayjs(x.student_deadline ?? 0).valueOf() - dayjs(y.student_deadline ?? 0).valueOf(),
      render: (_: unknown, a: AssignmentRowData) => (
        <span className="text-ink-2">{fmt(a.student_deadline, true)}</span>
      ),
    },
    {
      title: 'Grader due',
      key: 'graderDue',
      width: 110,
      render: (_: unknown, a: AssignmentRowData) => (
        <span className="text-ink-2">{fmt(a.grader_deadline)}</span>
      ),
    },
    {
      title: 'Status',
      key: 'status',
      width: 110,
      render: (_: unknown, a: AssignmentRowData) => (
        <StatusChip hue={a.is_published ? 'mint' : 'honey'}>
          {a.is_published ? 'Published' : 'Draft'}
        </StatusChip>
      ),
    },
    {
      title: 'Grades',
      key: 'grades',
      width: 100,
      render: (_: unknown, a: AssignmentRowData) =>
        a.type === 'REPO' ? (
          <span className={`pill ${a.grades_released ? 'pill-mint' : 'pill-neutral'}`}>
            {a.grades_released ? 'Released' : 'Hidden'}
          </span>
        ) : (
          <span className="text-xs text-ink-3">Not graded</span>
        ),
    },
    {
      title: 'Actions',
      key: 'actions',
      width: 130,
      render: (_: unknown, a: AssignmentRowData) => (
        <div className="flex items-center gap-4 whitespace-nowrap">
          <button
            type="button"
            className="text-sm font-medium text-sky-600 hover:text-sky-700 dark:text-sky-400"
            onClick={() => onEdit(a)}
            disabled={busy}
          >
            Edit
          </button>
          {/* A quiz's assignment goes with the quiz: delete the quiz, or move
              it to another module in the quiz form. */}
          {a.type !== 'QUIZ' && (
            <Popconfirm
              title="Delete assignment"
              description={
                a.type === 'REPO'
                  ? 'This deletes the assignment and every student submission and grade under it.'
                  : 'This removes the assignment from its module. The form itself is kept.'
              }
              okText="Delete"
              okButtonProps={{ danger: true }}
              cancelText="Cancel"
              onConfirm={() => onDelete(a)}
            >
              <button
                type="button"
                className="text-sm font-medium text-rose-600 hover:text-rose-700 dark:text-rose-400"
                disabled={busy}
              >
                Delete
              </button>
            </Popconfirm>
          )}
        </div>
      ),
    },
  ];

  return (
    <Table
      columns={columns.filter(c => c.key !== 'module' || showModuleColumn)}
      dataSource={assignments}
      rowKey="id"
      rowHoverable={false}
      size="middle"
      scroll={{ x: 'max-content' }}
      pagination={false}
      locale={{
        emptyText: (
          <div className="text-center py-12 text-gray-500">
            <div className="font-medium">{emptyText}</div>
            <div className="text-sm">
              {`An assignment is a repo issue${
                quizzesVisible ? ', a quiz,' : ''
              } or a form, with a weight and a due date.`}
            </div>
          </div>
        ),
      }}
    />
  );
};

export default AssignmentsTable;

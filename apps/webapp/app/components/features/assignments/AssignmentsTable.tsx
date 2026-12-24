import { useMemo } from 'react';
import { Table } from 'antd';
import { Link } from 'react-router';
import dayjs from 'dayjs';
import { Pill } from '@classmoji/ui-components';
import type { PillHue } from '@classmoji/ui-components';
import { useGitWeb } from '~/hooks/useGitWeb';
import { useProportionalTable } from '~/hooks';
import { gitTerms } from '~/utils/gitWeb';
import { pickActiveColumns } from '~/utils/proportionalColumns';
import { withNavFrom } from '~/utils/navFrom';
import { withPagesBackLink } from '~/utils/pagesBackLink';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';
import RowTitleLink from '~/components/ui/links/RowTitleLink';
import {
  IconFileText,
  IconFolder,
  IconForms,
  IconHelpCircle,
  IconUpload,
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
  /** File upload assignments: the team tag whose teams submit together. */
  team_tag_id?: string | null;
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
// for this exact meaning.
export const ASSIGNMENT_TYPE_META: Record<string, { label: string; icon: Icon; hue: PillHue }> = {
  REPO: { label: 'Repo', icon: IconFolder, hue: 'amber' },
  QUIZ: { label: 'Quiz', icon: IconHelpCircle, hue: 'mint' },
  FORM: { label: 'Form', icon: IconForms, hue: 'orchid' },
  SUBMISSION: { label: 'File upload', icon: IconUpload, hue: 'teal' },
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

// The same weekday-prefixed format every other date-bearing table in the app
// uses (see `formatDeadline.ts`): day of week, month as a word, day, time.
const fmt = (value: string | Date | null, withTime = false) =>
  value ? dayjs(value).format(withTime ? 'ddd MMM D, h:mm A' : 'ddd MMM D') : '—';

type AssignmentColumnKey =
  | 'title'
  | 'type'
  | 'target'
  | 'module'
  | 'weight'
  | 'release'
  | 'due'
  | 'graderDue'
  | 'status'
  | 'grades'
  | 'actions';

/** Each column's rough weight — bigger content need, bigger share; see
 * `proportionalColumnWidths`. */
const ASSIGNMENT_COLUMN_WEIGHTS: Record<AssignmentColumnKey, number> = {
  title: 2.2,
  type: 0.9,
  target: 1.4,
  module: 1.3,
  // Weight's own sort arrows need noticeably more room than its one short
  // word alone would suggest, or "Weight" wraps mid-word.
  weight: 0.95,
  // Weight scaled up with each one's min below, so a longer date format
  // doesn't also inflate the table's floor width.
  release: 0.85,
  due: 1.35,
  graderDue: 0.85,
  status: 0.8,
  grades: 0.8,
  actions: 1.3,
};
/** Each column's realistic minimum pixel width, below which the table
 * switches to a real horizontal scroll with Assignment pinned in view. */
const ASSIGNMENT_COLUMN_MINS: Partial<Record<AssignmentColumnKey, number>> = {
  title: 160,
  type: 100,
  target: 120,
  module: 120,
  weight: 90,
  // Measured at this table's font: the date-only format's worst case
  // ("Wed May 31") is ~78px, the date-and-time one's ("Wed May 31, 12:00 AM")
  // ~143px; both plus the cell's own padding, rounded up.
  release: 95,
  due: 160,
  graderDue: 95,
  status: 90,
  grades: 90,
  actions: 140,
};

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

  const activeColumnKeys = useMemo<AssignmentColumnKey[]>(
    () => [
      'title',
      'type',
      'target',
      ...(showModuleColumn ? (['module'] as const) : []),
      'weight',
      'release',
      'due',
      'graderDue',
      'status',
      'grades',
      'actions',
    ],
    [showModuleColumn]
  );

  const { columnWidths, containerProps, overlayProps } = useProportionalTable({
    weights: ASSIGNMENT_COLUMN_WEIGHTS,
    activeKeys: activeColumnKeys,
    mins: ASSIGNMENT_COLUMN_MINS,
    // Assignment's share once the table's at its floor: close to its own
    // real minimum, not its usual ~2x-of-the-rest share — see the quiz
    // list's identical `collapsedWeights` for why.
    collapsedWeights: { title: 1.3 },
  });

  const columns = [
    {
      title: 'Assignment',
      key: 'title',
      width: columnWidths.title,
      ellipsis: true,
      render: (_: unknown, a: AssignmentRowData) => (
        <div className="flex items-center gap-2 min-w-0">
          <IconFileText size={16} className="text-ink-3 shrink-0" />
          {a.type === 'REPO' || a.type === 'SUBMISSION' ? (
            <RowTitleLink
              to={withNavFrom(`/admin/${classSlug}/assignments/${a.id}`, 'modules')}
              important
              className="truncate"
            >
              {a.title}
            </RowTitleLink>
          ) : a.type === 'QUIZ' && a.quiz && quizzesVisible ? (
            <RowTitleLink
              to={withNavFrom(`/admin/${classSlug}/quizzes/${a.quiz.id}`, 'modules')}
              important
              className="truncate"
            >
              {a.title}
            </RowTitleLink>
          ) : a.type === 'FORM' ? (
            <RowTitleLink
              to={withPagesBackLink(
                `/admin/${classSlug}/forms${a.form?.slug ? `/${encodeURIComponent(a.form.slug)}` : ''}`,
                'Modules',
                `/admin/${classSlug}/modules`
              )}
              important
              className="truncate"
            >
              {a.title}
            </RowTitleLink>
          ) : (
            <span className="text-ink-1 truncate">{a.title}</span>
          )}
          {a.is_extra_credit && <Pill hue="mint">EC</Pill>}
        </div>
      ),
    },
    {
      title: 'Type',
      key: 'type',
      width: columnWidths.type,
      render: (_: unknown, a: AssignmentRowData) => {
        const meta = ASSIGNMENT_TYPE_META[a.type];
        return <Pill hue={meta?.hue ?? 'neutral'}>{assignmentTypeLabel(a, web.isGitLab)}</Pill>;
      },
    },
    {
      title: 'Target',
      key: 'target',
      width: columnWidths.target,
      ellipsis: true,
      render: (_: unknown, a: AssignmentRowData) => (
        <span className="text-ink-2">{assignmentTarget(a) ?? '—'}</span>
      ),
    },
    {
      title: 'Module',
      key: 'module',
      width: columnWidths.module,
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
      width: columnWidths.weight,
      sorter: (x: AssignmentRowData, y: AssignmentRowData) => x.weight - y.weight,
      render: (_: unknown, a: AssignmentRowData) => (
        <span className="text-ink-2 tabular-nums">{a.weight}%</span>
      ),
    },
    {
      title: 'Release',
      key: 'release',
      width: columnWidths.release,
      render: (_: unknown, a: AssignmentRowData) => (
        <span className="text-ink-2">{fmt(a.release_at)}</span>
      ),
    },
    {
      title: 'Due',
      key: 'due',
      width: columnWidths.due,
      sorter: (x: AssignmentRowData, y: AssignmentRowData) =>
        dayjs(x.student_deadline ?? 0).valueOf() - dayjs(y.student_deadline ?? 0).valueOf(),
      render: (_: unknown, a: AssignmentRowData) => (
        <span className="text-ink-2">{fmt(a.student_deadline, true)}</span>
      ),
    },
    {
      title: 'Grader due',
      key: 'graderDue',
      width: columnWidths.graderDue,
      render: (_: unknown, a: AssignmentRowData) => (
        <span className="text-ink-2">{fmt(a.grader_deadline)}</span>
      ),
    },
    {
      title: 'Status',
      key: 'status',
      width: columnWidths.status,
      render: (_: unknown, a: AssignmentRowData) => (
        <Pill hue={a.is_published ? 'mint' : 'honey'}>
          {a.is_published ? 'Published' : 'Draft'}
        </Pill>
      ),
    },
    {
      title: 'Grades',
      key: 'grades',
      width: columnWidths.grades,
      render: (_: unknown, a: AssignmentRowData) =>
        a.type === 'REPO' ? (
          <Pill hue={a.grades_released ? 'mint' : 'neutral'}>
            {a.grades_released ? 'Released' : 'Hidden'}
          </Pill>
        ) : (
          <span className="text-xs text-ink-3">Not graded</span>
        ),
    },
    {
      title: 'Actions',
      key: 'actions',
      width: columnWidths.actions,
      render: (_: unknown, a: AssignmentRowData) => (
        <TableActionButtons
          onEdit={() => onEdit(a)}
          // A quiz's assignment goes with the quiz: delete the quiz, or
          // move it to another module in the quiz form.
          onDelete={a.type !== 'QUIZ' ? () => onDelete(a) : undefined}
          deleteConfirmTitle="Delete assignment"
          deleteConfirmDescription={
            a.type === 'REPO' || a.type === 'SUBMISSION'
              ? 'This deletes the assignment and every student submission and grade under it.'
              : 'This deletes the assignment. The form itself is kept.'
          }
          disabled={busy}
        />
      ),
    },
  ];

  return (
    <div {...containerProps}>
      <Table
        columns={pickActiveColumns(columns, activeColumnKeys)}
        dataSource={assignments}
        rowKey="id"
        rowHoverable={false}
        size="middle"
        tableLayout="fixed"
        pagination={false}
        locale={{
          emptyText: (
            <div className="text-center py-12 text-ink-3">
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
      <div {...overlayProps} />
    </div>
  );
};

export default AssignmentsTable;

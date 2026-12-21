import { useEffect, useMemo, useState } from 'react';
import { Table } from 'antd';
import { Button, Panel, Pill, type PillHue } from '@classmoji/ui-components';
import dayjs from 'dayjs';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { IconEye, IconGavel } from '@tabler/icons-react';
import { useRole, useProportionalTable, useFadingRows, fadeRowStyle } from '~/hooks';
import { pickActiveColumns } from '~/utils/proportionalColumns';
import Emoji from '~/components/ui/display/Emoji';
import SegmentedControl from '~/components/ui/SegmentedControl';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';
import RowActionButton from '~/components/ui/buttons/RowActionButton';
import { ROW_ACTION_COLOR_CLASSES } from '~/components/ui/buttons/rowActionColors';
import UserThumbnailView from '~/components/features/profile/UserThumbnailView';
import PageTitle from '~/components/ui/display/PageTitle';
import GradeBadges from '~/components/features/grading/GradeBadges';
import SubmissionGradeCell from '~/components/features/grading/SubmissionGradeCell';
import RegradeAdjustedGrade from '~/components/features/grading/RegradeAdjustedGrade';
import RegradeRequestedButton from '~/components/features/grading/RegradeRequestedButton';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import ResolveQuizRegradeModal from '~/components/features/regrade/ResolveQuizRegradeModal';
import { quizRequestLabel, type RegradeRequestRowData } from '~/components/features/regrade/types';
import { QUIZ_STATUS_LABEL, QuizRemedy } from '~/components/features/regrade/QuizRemedy';

type StatusFilter = 'in_review' | 'resolved' | 'all';

const STATUS_FILTERS: Array<{ key: StatusFilter; label: string }> = [
  { key: 'in_review', label: 'In Review' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'all', label: 'All' },
];

const matchesStatusFilter = (request: RegradeRequestRowData, filter: StatusFilter): boolean => {
  if (filter === 'all') return true;
  if (filter === 'in_review') return request.status === 'IN_REVIEW';
  return request.status !== 'IN_REVIEW';
};

export type { RegradeRequestRowData } from '~/components/features/regrade/types';

interface RegradeRequestsTableProps {
  requests: RegradeRequestRowData[];
  /** The classroom's scale (emoji → grade). Staff views only. */
  emojiMappings?: Record<string, number>;
  /** `late_penalty_points_per_hour`, for the resolve modal's Counted line. */
  latePenaltyPerHour?: number;
  /**
   * Staff: the classroom takes changes from this viewer (not LOCKED or
   * UNPUBLISHED for a non-owner). False hides Resolve and the grade picker.
   */
  canResolve?: boolean;
  /** Which status tab is selected when the table first renders. Defaults to
   * 'in_review' (the common case: most visits are here to work through open
   * requests, not browse history). */
  initialStatusFilter?: StatusFilter;
}

const STATUS_LABEL: Record<string, string> = {
  IN_REVIEW: 'In Review',
  APPROVED: 'Resolved',
  DENIED: 'Denied',
};

// In review=Indigo (the same hue as a quiz's own "Regrade requested" pill),
// Resolved/Approved=Mint, Denied=Rose.
const STATUS_PILL_HUE: Record<string, PillHue> = {
  IN_REVIEW: 'indigo',
  APPROVED: 'mint',
  DENIED: 'rose',
};

/** The real anchor's style for the quiz row's View — a true navigable link,
 * so it needs its own classes rather than RowActionButton (which always
 * renders a div); reuses RowActionButton's own default (gray) color classes
 * rather than a second, hand-duplicated copy of them. */
const viewLinkClass = `flex items-center gap-1 cursor-pointer ${ROW_ACTION_COLOR_CLASSES.default}`;

const fmtDate = (value: string | Date | null | undefined) =>
  value ? dayjs(value).format('ddd MMM D') : null;

type RegradeColumnKey =
  | 'student'
  | 'student_count'
  | 'assignment'
  | 'status'
  | 'new_grade'
  | 'previous_grade'
  | 'student_comment'
  | 'actions';

/** Weighted proportional to each column's own min (below), at a consistent
 * ~1:100 scale, so every column's min/weight ratio is equal and the table's
 * floor (`proportionalTableMinWidth`) comes out to exactly the sum of the
 * mins — the lowest it can possibly be. Student Comment is the one exception
 * to the usual "identity column gets the most weight" rule: free-form text a
 * student wrote can run as long as the Assignment column's own, so it earns
 * as large a weight. */
const REGRADE_COLUMN_WEIGHTS: Record<RegradeColumnKey, number> = {
  student: 2.0,
  student_count: 0.8,
  assignment: 2.2,
  status: 1.3,
  new_grade: 1.1,
  previous_grade: 1.4,
  student_comment: 2.2,
  actions: 1.8,
};
/** Each column's realistic minimum pixel width, below which the table
 * switches to a real horizontal scroll with Student (the sticky column)
 * pinned in view. */
const REGRADE_COLUMN_MINS: Record<RegradeColumnKey, number> = {
  student: 200,
  student_count: 80,
  assignment: 220,
  // The pill, plus a resolved quiz's remedy line ("Score adjusted 🙂 → 😀")
  // underneath it.
  status: 130,
  new_grade: 110,
  // A repo row can show more than one grade badge side by side.
  previous_grade: 140,
  student_comment: 220,
  // View/Resolve, or the emoji grade picker plus Resolve.
  actions: 180,
};

const RegradeRequestsTable = ({
  requests,
  emojiMappings,
  latePenaltyPerHour = 0,
  canResolve = true,
  initialStatusFilter = 'in_review',
}: RegradeRequestsTableProps) => {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { role } = useRole();
  const { class: classSlug } = useParams();
  const [resolving, setResolving] = useState<RegradeRequestRowData | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialStatusFilter);

  const isStudent = role === 'STUDENT';
  const staffCanResolve = !isStudent && canResolve;

  // Student and Requests are a staff-only view of who else is asking;
  // Previous Grade and Student Comment are a student's own view of their
  // grade and comment history, now that staff get the before/after grade in
  // the Grade cell and the comment/reply in the shared drawer instead — each
  // left out entirely for the role that doesn't get it (pickActiveColumns
  // drops them below), so their width goes back to the rest instead of a
  // column rendering as 0px.
  const activeRegradeColumnKeys: RegradeColumnKey[] = [
    ...(isStudent ? [] : (['student', 'student_count'] as const)),
    'assignment',
    'status',
    'new_grade',
    ...(isStudent ? (['previous_grade', 'student_comment'] as const) : []),
    'actions',
  ];
  const { columnWidths, containerProps, overlayProps } = useProportionalTable({
    weights: REGRADE_COLUMN_WEIGHTS,
    mins: REGRADE_COLUMN_MINS,
    activeKeys: activeRegradeColumnKeys,
  });

  // `?resolve=<requestId>` (the attempt drawer's link) opens that open quiz
  // request's resolve modal on load; the param goes once it has been read.
  const resolveParam = searchParams.get('resolve');
  useEffect(() => {
    if (!resolveParam) return;
    const target = requests.find(r => r.id === resolveParam && r.quiz && r.status === 'IN_REVIEW');
    if (target && staffCanResolve) setResolving(target);
    setSearchParams(
      prev => {
        const next = new URLSearchParams(prev);
        next.delete('resolve');
        return next;
      },
      { replace: true }
    );
    // Runs when the param appears; `requests` is the loader's list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolveParam]);

  // The status filter's own tabs, counted independent of each other (every
  // request against every filter), same pattern as the assignment page's own
  // submission filter.
  const statusFilterCounts = useMemo(() => {
    const counts = {} as Record<StatusFilter, number>;
    for (const f of STATUS_FILTERS) {
      counts[f.key] = requests.filter(r => matchesStatusFilter(r, f.key)).length;
    }
    return counts;
  }, [requests]);
  const visibleRequests = useMemo(
    () => requests.filter(r => matchesStatusFilter(r, statusFilter)),
    [requests, statusFilter]
  );
  // A request Approve/Deny just resolved lingers in "In Review" then fades,
  // instead of vanishing the instant the drawer's resolve lands — the same
  // treatment the grading queue gives a row the active tab's filter drops.
  const { displayedRows: displayedRequests, fadingIds } = useFadingRows(
    requests,
    visibleRequests,
    statusFilter,
    r => r.id
  );

  // The attempt drawer on the quiz results page, under the viewer's own
  // prefix (/admin, /teacher or /assistant); a student opens their attempt.
  const rolePrefix = isStudent ? 'student' : pathname.split('/')[1] || 'admin';
  const attemptHref = (quiz: NonNullable<RegradeRequestRowData['quiz']>) =>
    `/${rolePrefix}/${classSlug}/quizzes/${quiz.quizId}/attempt/${quiz.attemptId}`;

  const columns = [
    {
      title: 'Student',
      dataIndex: 'student',
      key: 'student',
      width: columnWidths.student,
      render: (student: RegradeRequestRowData['student']) => (
        <UserThumbnailView user={{ ...student, avatar_url: student.image ?? null }} />
      ),
    },
    {
      title: 'Requests',
      dataIndex: 'student',
      key: 'student_count',
      width: columnWidths.student_count,
      render: (student: RegradeRequestRowData['student']) => (
        <span className="font-semibold text-ink-1">{student._count.regrade_requests}</span>
      ),
    },
    {
      title: 'Assignment',
      key: 'assignment',
      width: columnWidths.assignment,
      render: (_: unknown, request: RegradeRequestRowData) => {
        const meta = ASSIGNMENT_TYPE_META[request.quiz ? 'QUIZ' : 'REPO'];
        const TypeIcon = meta.icon;
        return (
          <div className="flex items-center gap-2 min-w-0">
            <TypeIcon size={18} className="text-ink-3 shrink-0" title={meta.label} />
            <span className="truncate font-medium text-ink-1">
              {request.quiz
                ? quizRequestLabel(request.quiz)
                : request.git_repo_assignment?.assignment.title}
            </span>
          </div>
        );
      },
    },
    {
      title: 'Status',
      dataIndex: 'status',
      key: 'status',
      width: columnWidths.status,
      render: (status: RegradeRequestRowData['status'], request: RegradeRequestRowData) => {
        const labels = request.quiz ? QUIZ_STATUS_LABEL : STATUS_LABEL;
        return (
          <div>
            <Pill hue={STATUS_PILL_HUE[status] ?? 'neutral'}>{labels[status] ?? status}</Pill>
            {request.quiz && status !== 'IN_REVIEW' && (
              <div className="text-xs text-ink-3 mt-1">
                <QuizRemedy
                  status={status}
                  previousEmoji={request.previous_grade[0] ?? null}
                  resolvedEmoji={request.quiz.resolvedEmoji}
                />
              </div>
            )}
          </div>
        );
      },
    },
    {
      title: 'Grade',
      key: 'new_grade',
      width: columnWidths.new_grade,
      render: (_: unknown, request: RegradeRequestRowData) => {
        if (request.quiz) {
          return (
            <div className="flex justify-center">
              {request.status === 'APPROVED' && request.quiz.resolvedEmoji ? (
                // The repo row's GradeBadges size, so both rows read alike.
                <div className="p-0.5">
                  <Emoji emoji={request.quiz.resolvedEmoji} fontSize={18} className="block" />
                </div>
              ) : (
                <span className="text-ink-3">—</span>
              )}
            </div>
          );
        }
        const submission = request.git_repo_assignment;
        if (!submission) return null;
        // Read-only badges for a student (their own request) or staff who
        // can't resolve here — no edit affordance, matching the mutate rule
        // the Actions column's own grader already enforces for this table.
        // Same before/arrow/after treatment an approved regrade gets in the
        // other two submissions tables (SubmissionGradeCell's own
        // RegradeAdjustedGrade wrap below) — this is read-only history, not
        // an editing affordance, so it belongs here too.
        if (!staffCanResolve) {
          const badges = (
            <GradeBadges grades={submission.grades} emojiMappings={emojiMappings ?? {}} />
          );
          return (
            <div className="flex justify-center">
              {request.status === 'APPROVED' ? (
                <RegradeAdjustedGrade
                  previousGrade={request.previous_grade}
                  currentEmojis={(submission.grades ?? []).map(g => g.emoji)}
                >
                  {badges}
                </RegradeAdjustedGrade>
              ) : (
                badges
              )}
            </div>
          );
        }
        const name =
          request.student.name || request.student.login || submission.git_repo?.name || '';
        return (
          <SubmissionGradeCell
            submission={{
              id: submission.id,
              grades: submission.grades,
              regrade: { status: request.status, previous_grade: request.previous_grade },
            }}
            repositoryAssignment={{
              id: submission.id,
              studentId: submission.git_repo?.student_id ?? undefined,
              teamId: submission.git_repo?.team_id ?? undefined,
              grades: submission.grades,
              repository: submission.git_repo,
            }}
            name={name}
            emojiMappings={emojiMappings ?? {}}
            latePenaltyPointsPerHour={latePenaltyPerHour}
            // This row already IS the regrade request (the Status column,
            // and the Actions column's own one-click Resolve); the drawer's
            // caption would only repeat that, not add a second surface.
            showRegradeCaption={false}
          />
        );
      },
    },
    {
      // Staff get the before/after grade right in the Grade cell (and a repo
      // request's own comment/reply in the shared drawer); a student has
      // neither — Resolve is staff-only, so this is their only place to see
      // what the grade was.
      title: 'Previous Grade',
      dataIndex: 'previous_grade',
      key: 'previous_grade',
      width: columnWidths.previous_grade,
      align: 'center' as const,
      render: (previousGrade: string[], request: RegradeRequestRowData) =>
        request.quiz ? (
          <div className="flex justify-center">
            {/* The repo row's previous-grade size. */}
            {previousGrade[0] ? (
              <Emoji emoji={previousGrade[0]} size="lg" />
            ) : (
              <span className="text-ink-3">—</span>
            )}
          </div>
        ) : (
          <div className="flex gap-2 justify-center">
            {previousGrade.map((grade: string) => (
              <Emoji emoji={grade} size="lg" key={grade} />
            ))}
          </div>
        ),
    },
    {
      // Same reasoning as Previous Grade: a repo request's comment and the
      // staff reply both live in the shared drawer now (RegradeBox), and a
      // quiz request's reply has nowhere else to go — staff-only hidden,
      // a student's own view (which has no drawer to open) keeps it.
      title: 'Student Comment',
      dataIndex: 'student_comment',
      key: 'student_comment',
      width: columnWidths.student_comment,
      render: (comment: string | null, request: RegradeRequestRowData) => {
        // Who resolved it and when, from the request itself. Rows resolved
        // before that was recorded name no one.
        const replyMeta = [request.resolved_by_name ?? null, fmtDate(request.resolved_at ?? null)]
          .filter(Boolean)
          .join(' · ');
        return (
          <div className="text-ink-1 max-w-md">
            {comment ? (
              <div className={isStudent ? 'whitespace-pre-wrap break-words' : 'truncate'}>
                {comment}
              </div>
            ) : (
              <span className="text-ink-3 italic">No comment</span>
            )}
            {/* The staff reply, for the student who asked. */}
            {isStudent && request.status !== 'IN_REVIEW' && request.grader_comment && (
              <div
                data-testid="regrade-staff-reply"
                className="mt-1.5 pl-2.5 border-l-2 border-line"
              >
                {replyMeta && <div className="text-xs text-ink-3">{replyMeta}</div>}
                <div className="text-ink-1 whitespace-pre-wrap break-words">
                  {request.grader_comment}
                </div>
              </div>
            )}
          </div>
        );
      },
    },
    {
      title: 'Actions',
      key: 'actions',
      width: columnWidths.actions,
      render: (_: unknown, request: RegradeRequestRowData) => {
        if (request.quiz) {
          const quiz = request.quiz;
          return (
            <TableActionButtons>
              {/* A real anchor, not TableActionButtons' onView (which always
                  renders a div) or RowActionButton: this is the attempt
                  drawer under the viewer's own prefix, a true navigable
                  route. */}
              <Link
                to={attemptHref(quiz)}
                className={viewLinkClass}
                data-testid="regrade-quiz-view"
              >
                <IconEye size={17} />
                <span>View</span>
              </Link>
              {staffCanResolve && request.status === 'IN_REVIEW' && (
                <RowActionButton
                  icon={IconGavel}
                  label="Resolve"
                  onClick={() => setResolving(request)}
                  testId="regrade-quiz-resolve"
                />
              )}
            </TableActionButtons>
          );
        }

        const submission = request.git_repo_assignment;
        if (!staffCanResolve || !submission) return null;
        const name =
          request.student.name || request.student.login || submission.git_repo?.name || '';
        const isResolved = request.status !== 'IN_REVIEW';
        return (
          <TableActionButtons>
            {/* The same shared drawer the per-assignment roster and the
                grading queue open (RegradeRequestedButton) — grading, the
                comment/reply and the before/after history all live there
                now, not in this table's own columns; the Grade cell's own
                caption stays off (showRegradeCaption={false} above) so this
                is the one entry point. Once resolved, `open={false}` already
                renders that same drawer read-only (RegradeRequestedButton's
                own logic, unchanged) — only the trigger itself needs to stop
                claiming there is still something to resolve. */}
            <RegradeRequestedButton
              submissionId={submission.id}
              open={request.status === 'IN_REVIEW'}
              name={name}
              assignmentTitle={submission.assignment.title}
              emojiMappings={emojiMappings ?? {}}
              trigger={open => (
                <RowActionButton
                  icon={isResolved ? IconEye : IconGavel}
                  label={isResolved ? 'View' : 'Resolve'}
                  onClick={open}
                  testId={isResolved ? 'regrade-repo-view' : 'regrade-repo-resolve'}
                />
              )}
            />
          </TableActionButtons>
        );
      },
    },
  ];

  return (
    <div className="min-h-full">
      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <PageTitle>Regrade/Resubmit Requests</PageTitle>
        {isStudent && (
          <Button
            onClick={() => navigate(`/student/${classSlug}/regrade-requests/new`)}
            variant="primary"
            data-tour="regrade-new"
          >
            Request regrade/resubmit
          </Button>
        )}
      </div>

      <div className="mb-3">
        <SegmentedControl
          items={STATUS_FILTERS.map(f => ({
            key: f.key,
            label: f.label,
            count: statusFilterCounts[f.key],
          }))}
          activeKey={statusFilter}
          onChange={setStatusFilter}
          ariaLabel="Filter regrade/resubmit requests"
        />
      </div>

      <Panel className="overflow-hidden min-h-[calc(100vh-10rem)] p-5 sm:p-6">
        <div {...containerProps}>
          <Table
            rowKey="id"
            dataSource={displayedRequests}
            columns={pickActiveColumns(columns, activeRegradeColumnKeys)}
            size="middle"
            rowHoverable={false}
            tableLayout="fixed"
            onRow={record => (fadingIds.has(record.id) ? { style: fadeRowStyle(true) } : {})}
            pagination={{
              pageSize: 20,
              showSizeChanger: true,
              showQuickJumper: true,
              showTotal: (total, range) => `${range[0]}-${range[1]} of ${total} requests`,
            }}
            locale={{
              emptyText:
                requests.length === 0 ? (
                  <div className="text-center py-12 text-ink-3">
                    <div className="font-medium">No regrade/resubmit requests yet</div>
                    <div className="text-sm">
                      {isStudent
                        ? 'Submit your first request to get started.'
                        : "Students haven't submitted any requests yet."}
                    </div>
                  </div>
                ) : (
                  <div className="text-center py-12 text-ink-3">
                    <div className="font-medium">Nothing matches this filter.</div>
                  </div>
                ),
            }}
          />
          <div {...overlayProps} />
        </div>
      </Panel>

      {staffCanResolve && (
        <ResolveQuizRegradeModal
          request={resolving}
          scale={emojiMappings ?? {}}
          latePenaltyPerHour={latePenaltyPerHour}
          onClose={() => setResolving(null)}
        />
      )}
    </div>
  );
};

export default RegradeRequestsTable;

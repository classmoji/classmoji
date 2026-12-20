import { useEffect, useRef, useState } from 'react';
import { Table } from 'antd';
import { Button, Panel, Pill, type PillHue } from '@classmoji/ui-components';
import dayjs from 'dayjs';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { IconCheck, IconEye } from '@tabler/icons-react';
import { useGitContext } from '~/hooks/useGitWeb';
import { gitWeb } from '~/utils/gitWeb';
import { useGlobalFetcher, useRole, useProportionalTable } from '~/hooks';
import { pickActiveColumns } from '~/utils/proportionalColumns';
import Emoji from '~/components/ui/display/Emoji';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';
import RowActionButton from '~/components/ui/buttons/RowActionButton';
import { ROW_ACTION_COLOR_CLASSES } from '~/components/ui/buttons/rowActionColors';
import UserThumbnailView from '~/components/features/profile/UserThumbnailView';
import PageTitle from '~/components/ui/display/PageTitle';
import { openRepositoryAssignmentInGithub } from '~/utils/helpers.client';
import GradeBadges from '~/components/features/grading/GradeBadges';
import SubmissionGradeCell from '~/components/features/grading/SubmissionGradeCell';
import SubmissionFeedbackCell from '~/components/features/grading/SubmissionFeedbackCell';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import ResolveQuizRegradeModal from '~/components/features/regrade/ResolveQuizRegradeModal';
import { quizRequestLabel, type RegradeRequestRowData } from '~/components/features/regrade/types';
import { QUIZ_STATUS_LABEL, QuizRemedy } from '~/components/features/regrade/QuizRemedy';

export type { RegradeRequestRowData } from '~/components/features/regrade/types';

interface RegradeRequestsTableProps {
  requests: RegradeRequestRowData[];
  /** The classroom's scale (emoji → grade). Staff views only. */
  emojiMappings?: Record<string, number>;
  /** `late_penalty_points_per_hour`, for the resolve modal's Counted line. */
  latePenaltyPerHour?: number;
  org?: string | null;
  /**
   * Staff: the classroom takes changes from this viewer (not LOCKED or
   * UNPUBLISHED for a non-owner). False hides Resolve and the grade picker.
   */
  canResolve?: boolean;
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
  org,
  canResolve = true,
}: RegradeRequestsTableProps) => {
  const gitCtx = useGitContext();
  const web = gitWeb(gitCtx);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { role } = useRole();
  const { class: classSlug } = useParams();
  const { fetcher } = useGlobalFetcher();
  const [resolving, setResolving] = useState<RegradeRequestRowData | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  // The repo request whose Resolve is in flight: its link stays disabled
  // until the global fetcher settles, so a double click submits once.
  const [repoResolving, setRepoResolving] = useState<string | null>(null);
  const fetcherBusy = Boolean(fetcher && fetcher.state !== 'idle');
  const repoBusy = repoResolving !== null || fetcherBusy;
  const sawBusy = useRef(false);

  const isStudent = role === 'STUDENT';
  const staffCanResolve = !isStudent && canResolve;

  // Student and Requests are a staff-only view of who else is asking —
  // left out entirely for a student's own list (pickActiveColumns drops
  // them below), so their width goes back to the rest instead of a column
  // rendering as 0px.
  const activeRegradeColumnKeys: RegradeColumnKey[] = [
    ...(isStudent ? [] : (['student', 'student_count'] as const)),
    'assignment',
    'status',
    'new_grade',
    'previous_grade',
    'student_comment',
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

  // Clear the in-flight Resolve once the submission has run and settled.
  useEffect(() => {
    if (fetcherBusy) sawBusy.current = true;
    else if (sawBusy.current) {
      sawBusy.current = false;
      setRepoResolving(null);
    }
  }, [fetcherBusy]);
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
      align: 'center' as const,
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
      title: 'New Grade',
      key: 'new_grade',
      width: columnWidths.new_grade,
      align: 'center' as const,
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
        if (!staffCanResolve) {
          return (
            <div className="flex justify-center">
              <GradeBadges grades={submission.grades} emojiMappings={emojiMappings ?? {}} />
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
      title: 'Feedback',
      key: 'feedback',
      hidden: isStudent,
      render: (_: unknown, request: RegradeRequestRowData) => {
        if (request.quiz) return null;
        const submission = request.git_repo_assignment;
        if (!submission) return null;
        const name =
          request.student.name || request.student.login || submission.git_repo?.name || '';
        return (
          <SubmissionFeedbackCell
            submissionId={submission.id}
            name={name}
            feedbackPlace={submission.assignment.feedback_place}
            staffFeedback={submission.staff_feedback}
            providerIssueNumber={submission.provider_issue_number}
            issueHref={
              submission.git_repo
                ? web.issue(submission.git_repo.name, submission.provider_issue_number ?? 0)
                : ''
            }
            issueTerm={web.terms.issue}
            editable={staffCanResolve}
          />
        );
      },
    },
    {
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
                  icon={IconCheck}
                  label="Resolve"
                  color="positive"
                  onClick={() => setResolving(request)}
                  testId="regrade-quiz-resolve"
                />
              )}
            </TableActionButtons>
          );
        }

        const submission = request.git_repo_assignment;
        const resolveRepo = () => {
          if (repoBusy || !submission) return;
          setRepoResolving(request.id);
          fetcher!.submit(
            {
              request: {
                id: request.id,
                student_id: request.student_id,
                git_repo_assignment: {
                  id: submission.id,
                },
              },
              status: 'APPROVED',
            },
            {
              method: 'post',
              action: `/api/operation/?action=updateRegradeRequest`,
              encType: 'application/json',
            }
          );
        };
        return (
          <TableActionButtons
            onView={
              org && submission?.git_repo
                ? () =>
                    openRepositoryAssignmentInGithub(gitCtx, {
                      ...submission,
                      provider_issue_number: submission.provider_issue_number ?? undefined,
                    })
                : undefined
            }
          >
            {/* Grading itself now lives in the Grade cell (SubmissionGradeCell),
                same as the per-assignment roster and the grading queue — no
                second grader icon here. */}
            {request.status === 'IN_REVIEW' && staffCanResolve && submission && (
              <RowActionButton
                icon={IconCheck}
                label={repoResolving === request.id && repoBusy ? 'Resolving…' : 'Resolve'}
                color="positive"
                onClick={resolveRepo}
                testId="regrade-repo-resolve"
                disabled={repoBusy}
              />
            )}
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

      <Panel className="overflow-hidden min-h-[calc(100vh-10rem)] p-5 sm:p-6">
        <div {...containerProps}>
          <Table
            rowKey="id"
            dataSource={requests}
            columns={pickActiveColumns(columns, activeRegradeColumnKeys)}
            size="middle"
            rowHoverable={false}
            tableLayout="fixed"
            pagination={{
              pageSize: 20,
              showSizeChanger: true,
              showQuickJumper: true,
              showTotal: (total, range) => `${range[0]}-${range[1]} of ${total} requests`,
            }}
            locale={{
              emptyText: (
                <div className="text-center py-12 text-ink-3">
                  <div className="font-medium">No regrade/resubmit requests yet</div>
                  <div className="text-sm">
                    {isStudent
                      ? 'Submit your first request to get started.'
                      : "Students haven't submitted any requests yet."}
                  </div>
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

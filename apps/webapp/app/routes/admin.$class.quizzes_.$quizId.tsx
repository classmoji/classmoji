import { Link, useLocation, useNavigate, useParams, Outlet, useFetcher } from 'react-router';
import { useEffect, useState } from 'react';
import type { Route } from './+types/admin.$class.quizzes_.$quizId';
import { App, Table, Tooltip, Badge, Space, Modal, Select, Spin, Button as AntButton } from 'antd';
import { useCallout, Button, Panel, Pill } from '@classmoji/ui-components';
import {
  IconEye,
  IconClock,
  IconTrophy,
  IconChevronDown,
  IconChevronRight,
} from '@tabler/icons-react';
import { IconChartBar } from '~/components/ui/display/tablerIcons';
import { TrophyOutlined, PlayCircleOutlined, ClearOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import {
  BackButton,
  RowActionButton,
  UserThumbnailView,
  SectionHeader,
  QuizLateWaiverButton,
  PageTitle,
} from '~/components';
import Emoji from '~/components/ui/display/Emoji';
import {
  CountedEmoji,
  LateChip,
  LateWaivedChip,
  QuizGradeEmoji,
} from '~/components/features/quiz/QuizGradeEmoji';
import { useGitWeb } from '~/hooks/useGitWeb';
import { useAskMojiViewing } from '~/components/features/ask-moji/viewing';
import { formatDuration } from '~/utils/quizUtils';
import {
  buildQuizResultRows,
  quizResultStatsView,
  quizResultStudentsView,
  quizResultsQuizView,
  type QuizFocusMetrics as FocusMetrics,
  type QuizResultAttemptView as QuizAttempt,
  type QuizResultStudentView as QuizStudent,
} from '~/utils/quizPayloads';
import { namedAction } from '~/utils/namedAction.server';
import { assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { navFromItem } from '~/utils/navFrom';
import { useProportionalTable } from '~/hooks';
import { proportionalColumnWidths } from '~/utils/proportionalColumns';

dayjs.extend(relativeTime);

interface StatCardProps {
  value: React.ReactNode;
  label: string;
  icon?: React.ComponentType<{ size: number; className: string }>;
  color?: string;
}

/**
 * An attempt's late hours: a pill when late, "On time" when not, a dash where
 * lateness does not apply (a staff preview, a quiz with no due date). Under
 * staff's late waiver, "Late waived" (the student report's pill).
 */
const LateCell = ({ hours, waived = false }: { hours: number | null; waived?: boolean }) => {
  if (waived) return <LateWaivedChip />;
  if (hours === null) return <span className="text-gray-400 dark:text-gray-500">—</span>;
  if (hours === 0) return <span className="text-xs text-gray-500 dark:text-gray-400">On time</span>;
  return <LateChip hours={hours} />;
};

/** A student with an open regrade/resubmit request on this quiz. Indigo — shared with "In review". */
const RegradeRequestedPill = () => (
  <Pill data-testid="quiz-regrade-requested" hue="indigo">
    Regrade requested
  </Pill>
);

/**
 * A student's current grade as the classroom's emoji (E1): the effective
 * grade of the attempt that counts, an "adjusted" chip when staff adjusted it
 * (D8) or "needs remap" when that adjustment's emoji left the scale (E17), and what it counts for after the late penalty when that differs
 * ("→ 👀", the gradebook's value). "Missing" for a counted 0, "Not started"
 * for a rostered student with no attempt.
 */
const CurrentScoreCell = ({ student }: { student: QuizStudent }) => {
  const pill = student.regradeRequested ? <RegradeRequestedPill /> : null;
  if (student.countsAsZero) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <Pill hue="rose">Missing</Pill>
        {pill}
      </span>
    );
  }
  if (student.attemptCount === 0) {
    return <span className="text-gray-400 dark:text-gray-500 italic">Not started</span>;
  }
  if (!student.currentEmoji) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="text-gray-400 dark:text-gray-500 italic">No score</span>
        {pill}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <QuizGradeEmoji
        emoji={student.currentEmoji}
        adjusted={student.countingAdjusted}
        orphaned={student.countingOrphaned}
      />
      <CountedEmoji emoji={student.countedEmoji} size={16} />
      {pill}
    </span>
  );
};

/** A grade-shaped stat as the classroom's emoji, or a dash when nothing is scored. */
const statEmoji = (emoji: string | null) =>
  emoji ? <Emoji emoji={emoji} fontSize={26} /> : <span className="opacity-60">—</span>;

type QuizStudentColumnKey =
  | 'student'
  | 'attempts'
  | 'currentScore'
  | 'late'
  | 'firstAttempt'
  | 'bestScore'
  | 'latestAttempt';

/** Each column's rough weight — bigger content need, bigger share. Student
 * gets the biggest (avatar + name), Current Score the next (grade chip +
 * counted emoji + a possible "Regrade requested" pill); see
 * `proportionalColumnWidths`. */
const QUIZ_STUDENT_COLUMN_WEIGHTS: Record<QuizStudentColumnKey, number> = {
  student: 2.2,
  attempts: 0.9,
  currentScore: 1.8,
  late: 1.3,
  firstAttempt: 0.9,
  bestScore: 0.9,
  latestAttempt: 1.3,
};
/** Each column's realistic minimum, in px. */
const QUIZ_STUDENT_COLUMN_MINS: Partial<Record<QuizStudentColumnKey, number>> = {
  student: 200,
  attempts: 90,
  currentScore: 170,
  late: 120,
  firstAttempt: 80,
  bestScore: 80,
  latestAttempt: 130,
};

type QuizAttemptColumnKey =
  | 'number'
  | 'status'
  | 'score'
  | 'late'
  | 'firstAttempt'
  | 'timeSpent'
  | 'completed'
  | 'actions';

/** The nested per-attempt table's columns, as plain percentages of its own
 * width (no sticky column — there's nothing here worth pinning in view, so
 * this skips `useProportionalTable`'s floor/scroll machinery and just keeps
 * the table filling its container instead of sitting at a fixed px total
 * narrower than the space available). Same relative proportions as this
 * table's previous fixed px widths. */
const QUIZ_ATTEMPT_COLUMN_WEIGHTS: Record<QuizAttemptColumnKey, number> = {
  number: 0.8,
  status: 1.2,
  score: 1.6,
  late: 1.1,
  firstAttempt: 1.0,
  timeSpent: 1.4,
  completed: 1.8,
  actions: 1.2,
};
const QUIZ_ATTEMPT_COLUMN_WIDTHS = proportionalColumnWidths<QuizAttemptColumnKey>(
  QUIZ_ATTEMPT_COLUMN_WEIGHTS
);

export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const { ClassmojiService } = await import('@classmoji/services');
  const { addAuditLog, assertClassroomAccess } = await import('~/utils/helpers');
  const { quizzesVisibleOrThrow } = await import('~/utils/classroomProFlag.server');
  const { canMutate } = await import('~/utils/mutationRefusal.server');

  const classSlug = params.class!;
  const quizId = params.quizId!;

  // Authenticate and authorize
  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    resourceType: 'QUIZ_DETAILS',
    attemptedAction: 'view',
  });

  if (!(await quizzesVisibleOrThrow(classroom.id))) {
    throw new Response('Not Found', { status: 404 });
  }

  const quiz = await ClassmojiService.quiz.findById(quizId);

  if (!quiz || quiz.classroom_id !== classroom.id) {
    throw new Response('Quiz not found', { status: 404 });
  }

  // Lateness is measured from the quiz's due date plus the hours each student
  // bought, for students on the roster only: anyone else's attempts are
  // previews and are never late. A quiz with no due date is never late. Every
  // rostered student has a row, so staff see who has not started and who
  // counts 0. A student staff waived the late penalty for (`QuizLateWaiver`)
  // is never late (a missing attempt still counts 0); each row says so
  // (`lateWaived`), due date or not, so the waiver can be seen and cleared.
  const assignment = quiz.assignment;
  const penalty: unknown = classroom.settings?.late_penalty_points_per_hour;
  const latePenaltyPerHour = typeof penalty === 'number' ? penalty : 0;
  const [attempts, roster, extensionHours, waived] = await Promise.all([
    // Each user's login is the one on this classroom's git provider.
    ClassmojiService.quizAttempt.findByQuiz(quiz.id, classroom.git_organization?.provider ?? null),
    ClassmojiService.classroomMembership.findUsersByRole(classroom.id, 'STUDENT'),
    assignment?.student_deadline
      ? ClassmojiService.token.netQuizExtensionHoursByStudent({
          classroomId: classroom.id,
          assignmentId: assignment.id,
        })
      : null,
    assignment
      ? ClassmojiService.quizLateWaiver.waivedStudentIdsForAssignment({
          classroomId: classroom.id,
          assignmentId: assignment.id,
        })
      : null,
  ]);
  const late =
    assignment?.student_deadline && extensionHours
      ? {
          studentDeadline: assignment.student_deadline,
          latePenaltyPerHour,
          extensionHours,
          studentIds: new Set(roster.map(student => student.id)),
        }
      : null;

  await addAuditLog({
    request,
    params,
    action: 'VIEW',
    resourceType: 'QUIZ_DETAILS',
    resourceId: quiz.id.toString(),
    metadata: { tool: 'web:quiz.view' },
  });

  // Rows carry the fields this page renders and nothing else — see
  // ~/utils/quizPayloads. `findByQuiz` already joins each attempt's user, and
  // `quiz` (from findById) joins every attempt again, so neither is sent as-is.
  // Every grade is shown as this classroom's emoji (E1); the open
  // regrade/resubmit requests on this quiz's attempts mark their students.
  const [emojiScale, regradeAttemptIds] = await Promise.all([
    ClassmojiService.emojiMapping.findScaleByClassroomId(classroom.id),
    ClassmojiService.regradeRequest.openQuizRequestAttemptIds(classroom.id, quiz.id),
  ]);

  const { students, viewerAttempt } = buildQuizResultRows({
    attempts,
    gradingStrategy: quiz.grading_strategy,
    viewerId: userId,
    emojiScale,
    late,
    roster: { students: roster, assignment: assignment ?? null, now: new Date() },
    waived,
  });

  // The late shield (#813): the quiz's assignment, and whether this viewer
  // may set it (owner or teacher where the classroom takes their changes, the
  // gate of api.quizLateWaiver.$class, which re-checks). Assistants see the
  // waiver's status only.
  // `studentIds`: the rows it is offered on: students who accepted their
  // invite (the service sets waivers on accepted students only), never the
  // viewer's own row (nobody waives their own penalty; the service refuses).
  const role = membership?.role;
  const canWaive = (role === 'OWNER' || role === 'TEACHER') && canMutate(classroom, role);
  const lateWaiver = assignment
    ? {
        assignmentId: assignment.id,
        canWaive,
        studentIds: canWaive
          ? roster
              .filter(
                student =>
                  String(student.id) !== String(userId) && student.has_accepted_invite === true
              )
              .map(student => String(student.id))
          : [],
      }
    : null;

  return {
    quiz: quizResultsQuizView(quiz),
    lateWaiver,
    students: quizResultStudentsView(students, emojiScale, regradeAttemptIds),
    stats: quizResultStatsView(students, emojiScale),
    // The viewer's own latest attempt, for resuming or restarting a preview.
    adminAttempt: viewerAttempt,
  };
};

export const action = async ({ params, request }: Route.ActionArgs) => {
  const { ClassmojiService } = await import('@classmoji/services');
  const { addClassroomAuditLog, assertClassroomAccess } = await import('~/utils/helpers');
  const { quizzesVisibleOrThrow } = await import('~/utils/classroomProFlag.server');
  const classSlug = params.class!;
  const quizId = params.quizId!;

  // Authenticate FIRST, before the visibility check and before the body is read.
  //
  // This gate used to live inside the one named branch below, which made the
  // action's coverage a property of how many branches happened to exist rather
  // than of the action: a second branch added later would have been ungated by
  // default, and an unauthenticated caller could reach the visibility lookup and
  // request.json() on the way in. Hoisting it makes the guarantee structural.
  // The list is unchanged — the teaching team may clear their own preview
  // attempts — and this route is now served under /assistant and /teacher as
  // well as /admin, so it answers for three prefixes.
  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    resourceType: 'QUIZ_PREVIEW_ATTEMPTS',
    attemptedAction: 'clear_own_attempts',
    metadata: {
      quiz_id: quizId,
    },
  });
  // Every branch of this action mutates, so the classroom-status check belongs
  // with the gate rather than inside a branch.
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.quizzes_.$quizId'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  if (!(await quizzesVisibleOrThrow(classroom.id))) {
    throw new Response('Not Found', { status: 404 });
  }

  const data = await request.json();
  console.log('[Quiz Detail Action] Received action:', data._action);

  // Create FormData with the action from the JSON
  const formData = new FormData();
  if (data._action) {
    formData.append('_action', data._action);
  }

  return namedAction(formData, {
    async clearMyAttempts() {
      // Delete only this authenticated user's attempts for this specific quiz
      // The userId from assertClassroomAccess ensures we only clear the authenticated user's attempts
      const result = await ClassmojiService.quizAttempt.clearForUserAndQuiz(
        userId,
        quizId,
        classroom.id
      );

      // This route's loader already logs a VIEW; the mutation logged nothing.
      // Scoped to one quiz, so the quiz is the affected resource — which is
      // what distinguishes it from the classroom-wide clear on the quiz list.
      // Nothing deleted, nothing to record.
      if (result.deletedCount > 0) {
        await addClassroomAuditLog({
          request,
          classroomId: classroom.id,
          userId,
          role: membership!.role,
          action: 'DELETE',
          resourceType: 'QUIZ',
          resourceId: quizId,
          metadata: {
            tool: 'web:quiz.clear_my_attempts',
            scope: 'quiz',
            deleted_count: result.deletedCount,
          },
        });
      }

      return new Response(
        JSON.stringify({ success: 'Your preview attempts for this quiz have been cleared' }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    },
  });
};

const QuizView = ({ loaderData }: Route.ComponentProps) => {
  const callout = useCallout();
  const { modal } = App.useApp();
  const { quiz, students, stats, adminAttempt, lateWaiver } = loaderData;
  const waivable = new Set(lateWaiver?.studentIds ?? []);
  useAskMojiViewing({ kind: 'quiz', id: quiz.id, title: quiz.name });
  const { terms } = useGitWeb();
  const navigate = useNavigate();
  const { class: classSlug, quizId } = useParams();
  const fetcher = useFetcher();
  // Served under every prefix this route's gate allows (/admin, /teacher and /assistant),
  // so links stay on the prefix the user arrived on.
  const location = useLocation();
  const rolePrefix = location.pathname.split('/')[1];

  // Reached from the module card, the flat Assignments list, Grading,
  // Repositories or Calendar (each via the assignment page's redirect, which
  // forwards `from`), or straight from the Quizzes list, which sets none —
  // Quizzes is this page's own natural parent, so it's the default.
  const navFrom = navFromItem(location.search);
  const backLabel = navFrom?.label ?? 'Quizzes';
  const backTo = navFrom
    ? `/${rolePrefix}/${classSlug}${navFrom.link}`
    : `/${rolePrefix}/${classSlug}/quizzes`;

  // Repo selection state for code-aware quiz preview
  const [repoModalVisible, setRepoModalVisible] = useState(false);
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  const [repos, setRepos] = useState<Record<string, unknown>[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [_pendingPreviewAction, setPendingPreviewAction] = useState<string | null>(null); // 'new' or 'resume'

  // A custom toggle in the Student cell, not antd's own expand-icon column:
  // that column would otherwise be the table's real first child, ahead of
  // Student, breaking the sticky-column CSS's and this table's own width
  // math's assumption that Student is the first column — confirmed live
  // (the pinned strip showed blank where Student's name should be, since
  // antd's icon column was what actually got pinned).
  const [expandedStudentIds, setExpandedStudentIds] = useState<Set<string>>(new Set());
  const toggleStudentExpanded = (userId: string) => {
    setExpandedStudentIds(prev => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  // Show success message when clearing attempts
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data?.success) {
      callout.show({ variant: 'success', title: fetcher.data.success });
    }
  }, [fetcher.state, fetcher.data]);

  // Fetch available repos from GitHub org
  const fetchRepos = async () => {
    setLoadingRepos(true);
    try {
      const response = await fetch(`/api/github-repos?classroomSlug=${classSlug}`);
      if (!response.ok) {
        throw new Error('Failed to fetch repos');
      }
      const data = await response.json();
      setRepos(data);

      // Restore last used repo from localStorage
      const lastUsed = localStorage.getItem(`lastTestRepo_${quizId}`);
      if (lastUsed && data.some((r: Record<string, unknown>) => (r.ref ?? r.name) === lastUsed)) {
        setSelectedRepo(lastUsed);
      }
    } catch (error: unknown) {
      console.error('[Preview] Error fetching repos:', error);
      callout.show({ variant: 'error', title: `Could not load ${terms.repos}` });
    } finally {
      setLoadingRepos(false);
    }
  };

  const createNewPreviewAttempt = async (repoName: string | null = null) => {
    try {
      // Create new attempt with repoName saved to agent_config, where the
      // chat runtime reads it
      const response = await fetch('/api/quiz', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          _action: 'restartQuiz',
          quizId: quiz.id,
          repoName, // Saved to agent_config for the chat runtime to use
        }),
      });

      // A body that isn't JSON (an error page) reads as no body at all. The
      // server's `message` is fixed copy; anything else gets this page's own.
      const result = await response.json().catch(() => null);

      if (!result?.success) {
        modal.error({
          title: 'Cannot Start Preview',
          content:
            typeof result?.message === 'string' && result.message
              ? result.message
              : 'Failed to create preview attempt. Please try again.',
        });
        return;
      }

      // Navigate to preview route - the chat starts when its drawer opens
      navigate(`/${rolePrefix}/${classSlug}/quizzes/${quizId}/preview/${result.attemptId}`);
    } catch (error: unknown) {
      console.error('[Preview] Error creating attempt:', error);
      modal.error({
        title: 'Error',
        content: 'Failed to create preview attempt. Please try again.',
      });
    }
  };

  // Resume existing attempt - just navigate, quiz continues with existing context
  const resumePreviewAttempt = () => {
    navigate(`/${rolePrefix}/${classSlug}/quizzes/${quizId}/preview/${adminAttempt!.id}`);
  };

  const handlePreviewQuiz = () => {
    console.log('[Admin Preview] Opening preview for quiz:', quiz);

    // For code-aware quizzes, show repo selection modal for new attempts only
    if (quiz.include_code_context) {
      // Check for existing in-progress attempt to determine action. An
      // unfinished one from the retired ai-agent runtime can't be resumed.
      if (adminAttempt?.open) {
        modal.confirm({
          title: 'Resume or Start New?',
          content:
            'You have an in-progress preview attempt. Would you like to resume or start fresh?',
          okText: 'Start New',
          cancelText: 'Resume',
          onOk: () => {
            // Show repo selection for new attempt
            setPendingPreviewAction('new');
            setRepoModalVisible(true);
            fetchRepos();
          },
          onCancel: () => {
            // Resume navigates directly - quiz continues with existing context
            // No need to select repo since it was already explored
            resumePreviewAttempt();
          },
        });
      } else {
        setPendingPreviewAction('new');
        setRepoModalVisible(true);
        fetchRepos();
      }
    } else {
      // Non-code-aware quiz - proceed without repo selection
      if (adminAttempt?.open) {
        modal.confirm({
          title: 'Resume or Start New?',
          content:
            'You have an in-progress preview attempt. Would you like to resume or start fresh?',
          okText: 'Start New',
          cancelText: 'Resume',
          onOk: () => createNewPreviewAttempt(),
          onCancel: () => {
            navigate(`/${rolePrefix}/${classSlug}/quizzes/${quizId}/preview/${adminAttempt.id}`);
          },
        });
      } else {
        createNewPreviewAttempt();
      }
    }
  };

  // Handle repo selection confirmation (only used for new attempts now)
  const handleRepoSelected = () => {
    if (!selectedRepo) {
      callout.show({ variant: 'info', title: `Pick a ${terms.repo} first` });
      return;
    }

    // Save selection to localStorage for next time
    localStorage.setItem(`lastTestRepo_${quizId}`, selectedRepo);

    // Close modal and create new preview with selected repo
    setRepoModalVisible(false);
    createNewPreviewAttempt(selectedRepo);

    // Reset state
    setSelectedRepo(null);
    setPendingPreviewAction(null);
  };

  const handleClearMyAttempts = () => {
    modal.confirm({
      title: 'Clear Your Preview Attempts',
      content:
        'This will delete all your preview attempts for this quiz. This action cannot be undone.',
      okText: 'Clear',
      okButtonProps: { danger: true },
      onOk: () => {
        fetcher.submit(
          { _action: 'clearMyAttempts' },
          { method: 'POST', encType: 'application/json' }
        );
      },
    });
  };

  const allAttempts = students.flatMap((s: QuizStudent) => s.attempts);

  const StatCard = ({ value, label, icon: Icon, color = 'blue' }: StatCardProps) => {
    const colorClasses: Record<string, { bg: string; text: string }> = {
      blue: { bg: 'bg-blue-50 dark:bg-blue-500/10', text: 'text-blue-600 dark:text-blue-300' },
      green: { bg: 'bg-green-50 dark:bg-green-500/10', text: 'text-green-600 dark:text-green-300' },
      yellow: {
        bg: 'bg-yellow-50 dark:bg-yellow-500/10',
        text: 'text-yellow-600 dark:text-yellow-300',
      },
      orange: {
        bg: 'bg-orange-50 dark:bg-orange-500/10',
        text: 'text-orange-600 dark:text-orange-300',
      },
      purple: {
        bg: 'bg-purple-50 dark:bg-purple-500/10',
        text: 'text-purple-600 dark:text-purple-300',
      },
      red: { bg: 'bg-red-50 dark:bg-red-500/10', text: 'text-red-600 dark:text-red-300' },
    };
    const { bg: bgColor, text: textColor } = colorClasses[color] ?? colorClasses.blue;

    return (
      <div className={`${bgColor} rounded-lg p-4 text-center`}>
        {Icon && (
          <div className="flex items-center justify-center mb-2">
            <Icon size={20} className={textColor} />
          </div>
        )}
        <div className={`text-2xl font-bold ${textColor}`}>{value}</div>
        <div className="text-sm text-gray-600 dark:text-gray-400">{label}</div>
      </div>
    );
  };

  const handleViewAttempt = (attemptId: string) => {
    navigate(`/${rolePrefix}/${classSlug}/quizzes/${quizId}/attempt/${attemptId}`);
  };

  // Grading strategy labels
  const getStrategyLabel = () => {
    switch (quiz.grading_strategy) {
      case 'HIGHEST':
        return 'Highest Score';
      case 'MOST_RECENT':
        return 'Most Recent';
      case 'FIRST':
        return 'First Attempt';
      default:
        return 'Highest Score';
    }
  };

  // Nested table columns for one student's attempts (`waived`: staff waived
  // their late penalty, so no attempt of theirs is late).
  const attemptColumns = (waived: boolean) => [
    {
      title: '#',
      width: QUIZ_ATTEMPT_COLUMN_WIDTHS.number,
      render: (_: unknown, record: QuizAttempt, index: number) => (
        <Space>
          <span>{students.flatMap((s: QuizStudent) => s.attempts).length - index}</span>
          {record.isCounting && (
            <Tooltip title="This attempt counts toward final grade">
              <TrophyOutlined style={{ color: '#faad14' }} />
            </Tooltip>
          )}
        </Space>
      ),
    },
    {
      title: 'Status',
      width: QUIZ_ATTEMPT_COLUMN_WIDTHS.status,
      render: (_: unknown, record: QuizAttempt) => {
        if (record.completed_at) {
          return <Pill hue="mint">Completed</Pill>;
        }
        // An unfinished attempt from the retired ai-agent runtime never finishes.
        return record.open ? (
          <Pill hue="indigo">In Progress</Pill>
        ) : (
          <Pill hue="neutral">Not finished</Pill>
        );
      },
    },
    {
      title: () => <Tooltip title="Formative score (with partial credit)">Score</Tooltip>,
      width: QUIZ_ATTEMPT_COLUMN_WIDTHS.score,
      dataIndex: 'grade',
      render: (_: unknown, record: QuizAttempt) => {
        if (!record.completed_at || !record.grade.effective.emoji) {
          return <span className="text-gray-400 dark:text-gray-500 italic">Pending</span>;
        }
        return (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <QuizGradeEmoji
              emoji={record.grade.effective.emoji}
              originalEmoji={record.grade.original.emoji}
              adjusted={record.grade.adjusted}
              orphaned={record.grade.orphaned}
            />
            {record.regradeRequested && <RegradeRequestedPill />}
          </span>
        );
      },
    },
    {
      title: 'Late',
      width: QUIZ_ATTEMPT_COLUMN_WIDTHS.late,
      dataIndex: 'lateHours',
      render: (lateHours: number | null) => (
        <LateCell hours={lateHours} waived={waived && lateHours !== null} />
      ),
    },
    {
      title: () => (
        <Tooltip title="Summative score (first attempts only)">First Attempt</Tooltip>
      ),
      width: QUIZ_ATTEMPT_COLUMN_WIDTHS.firstAttempt,
      dataIndex: 'firstAttemptEmoji',
      render: (emoji: string | null, record: QuizAttempt) => {
        if (record.completed_at === null) {
          return <span className="text-gray-400 dark:text-gray-500 italic text-xs">-</span>;
        }
        if (!emoji) {
          return <span className="text-gray-400 dark:text-gray-500 italic text-xs">N/A</span>;
        }
        return <Emoji emoji={emoji} fontSize={16} />;
      },
    },
    {
      title: 'Time Spent',
      width: QUIZ_ATTEMPT_COLUMN_WIDTHS.timeSpent,
      dataIndex: 'focusMetrics',
      render: (focusMetrics: FocusMetrics | null, record: QuizAttempt) => {
        if (!record.completed_at) {
          return (
            <span className="text-gray-400 dark:text-gray-500 italic">
              {record.open ? 'In progress' : 'Not finished'}
            </span>
          );
        }
        if (!focusMetrics || !focusMetrics.totalMs) {
          return <span className="text-gray-400 dark:text-gray-500 italic">N/A</span>;
        }
        return (
          <Tooltip title={`Focused: ${focusMetrics.percentage}%`}>
            <span className="text-gray-600 dark:text-gray-300">
              {formatDuration(focusMetrics.totalMs)}
            </span>
          </Tooltip>
        );
      },
    },
    {
      title: 'Completed',
      width: QUIZ_ATTEMPT_COLUMN_WIDTHS.completed,
      dataIndex: 'completed_at',
      render: (completed_at: string | null) => {
        if (!completed_at) {
          return <span className="text-gray-400 dark:text-gray-500 italic">Not completed</span>;
        }
        return (
          <Tooltip title={dayjs(completed_at).format('MMM D, YYYY h:mm A')}>
            <span className="text-gray-600 dark:text-gray-300">
              {dayjs(completed_at).fromNow()}
            </span>
          </Tooltip>
        );
      },
    },
    {
      title: 'Actions',
      width: QUIZ_ATTEMPT_COLUMN_WIDTHS.actions,
      render: (_: unknown, record: QuizAttempt) => (
        <RowActionButton icon={IconEye} label="View" onClick={() => handleViewAttempt(record.id)} />
      ),
    },
  ];

  // Expandable row render function
  const expandedRowRender = (student: QuizStudent) => {
    return (
      <Table
        columns={attemptColumns(student.lateWaived)}
        dataSource={student.attempts}
        rowKey="id"
        pagination={false}
        size="small"
        tableLayout="fixed"
        style={{ marginLeft: 48 }}
      />
    );
  };

  const { columnWidths, containerProps, overlayProps } = useProportionalTable({
    weights: QUIZ_STUDENT_COLUMN_WEIGHTS,
    mins: QUIZ_STUDENT_COLUMN_MINS,
    // Student's share once the table's at its floor: close to its own real
    // minimum, not its usual generous share — see the quiz list's identical
    // `collapsedWeights` for why.
    collapsedWeights: { student: 1.3 },
  });

  // Main table columns (students)
  const columns = [
    {
      title: 'Student',
      key: 'student',
      width: columnWidths.student,
      render: (_: unknown, record: QuizStudent) => {
        const expandable = record.attemptCount > 0;
        const isExpanded = expandedStudentIds.has(record.userId);
        return (
          <div className="flex items-center gap-1.5 min-w-0">
            {expandable ? (
              <button
                type="button"
                aria-expanded={isExpanded}
                aria-label={isExpanded ? 'Hide attempts' : 'Show attempts'}
                onClick={() => toggleStudentExpanded(record.userId)}
                className="shrink-0 text-ink-3 hover:text-ink-1"
              >
                {isExpanded ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
              </button>
            ) : (
              <span className="inline-block w-4 shrink-0" />
            )}
            <UserThumbnailView user={record.user} />
          </div>
        );
      },
    },
    {
      title: 'Attempts',
      key: 'attempts',
      width: columnWidths.attempts,
      dataIndex: 'attemptCount',
      render: (count: number) => (
        <Tooltip
          title={`${count} total attempts. Max: ${quiz.max_attempts === 0 ? 'unlimited' : quiz.max_attempts}`}
        >
          <Badge count={count} style={{ backgroundColor: '#1890ff' }} showZero />
        </Tooltip>
      ),
    },
    {
      title: () => (
        <Tooltip
          title={`Formative score (with partial credit) of the attempt that counts - ${getStrategyLabel()} strategy. When late, the arrow shows what it counts for after the late penalty.`}
        >
          <Space>
            Current Score
            <TrophyOutlined style={{ color: '#faad14', fontSize: 14 }} />
          </Space>
        </Tooltip>
      ),
      key: 'currentScore',
      width: columnWidths.currentScore,
      dataIndex: 'currentScore',
      render: (_: number | null, record: QuizStudent) => <CurrentScoreCell student={record} />,
      // By what counts, as the gradebook does: a counted 0 is 0, no score last.
      sorter: (a: QuizStudent, b: QuizStudent) => (a.countedScore ?? -1) - (b.countedScore ?? -1),
    },
    {
      title: () => (
        <Tooltip title="Hours the counting attempt finished past the due date, after any hours the student bought">
          Late
        </Tooltip>
      ),
      key: 'late',
      width: columnWidths.late,
      dataIndex: 'lateHours',
      render: (lateHours: number | null, record: QuizStudent) => (
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <LateCell hours={lateHours} waived={record.lateWaived} />
          {lateWaiver?.canWaive && waivable.has(record.userId) && (
            <QuizLateWaiverButton
              assignmentId={lateWaiver.assignmentId}
              studentId={record.userId}
              waived={record.lateWaived}
              // Late on some attempt (waived rows show it regardless, to
              // restore). Never on a Missing or not-started row: taking the
              // quiz is not waived, and the service refuses `not_late`.
              visible={
                (lateHours ?? 0) > 0 ||
                record.attempts.some(attempt => (attempt.lateHours ?? 0) > 0)
              }
            />
          )}
        </span>
      ),
      sorter: (a: QuizStudent, b: QuizStudent) => (a.lateHours ?? -1) - (b.lateHours ?? -1),
    },
    {
      title: () => (
        <Tooltip title="Summative score (first attempts only) - analytics">
          <Space>First Attempt</Space>
        </Tooltip>
      ),
      key: 'firstAttempt',
      width: columnWidths.firstAttempt,
      dataIndex: 'firstAttemptEmoji',
      render: (emoji: string | null) => {
        if (!emoji) {
          return <span className="text-gray-400 dark:text-gray-500 italic text-xs">N/A</span>;
        }
        return <Emoji emoji={emoji} fontSize={16} />;
      },
      sorter: (a: QuizStudent, b: QuizStudent) =>
        (a.firstAttemptScore || 0) - (b.firstAttemptScore || 0),
    },
    {
      title: 'Best Score',
      key: 'bestScore',
      width: columnWidths.bestScore,
      dataIndex: 'bestEmoji',
      render: (emoji: string | null) => {
        if (!emoji) {
          return <span className="text-gray-400 dark:text-gray-500 italic">N/A</span>;
        }
        return <Emoji emoji={emoji} fontSize={16} />;
      },
      sorter: (a: QuizStudent, b: QuizStudent) => (a.bestScore || 0) - (b.bestScore || 0),
    },
    {
      title: 'Latest Attempt',
      key: 'latestAttempt',
      width: columnWidths.latestAttempt,
      dataIndex: 'latestAttempt',
      render: (latestAttempt: string | null) =>
        latestAttempt ? (
          <Tooltip title={dayjs(latestAttempt).format('MMM D, YYYY h:mm A')}>
            <span className="text-gray-600 dark:text-gray-300">
              {dayjs(latestAttempt).fromNow()}
            </span>
          </Tooltip>
        ) : (
          <span className="text-gray-400 dark:text-gray-500">—</span>
        ),
      sorter: (a: QuizStudent, b: QuizStudent) =>
        (b.latestAttempt ? new Date(b.latestAttempt).getTime() : 0) -
        (a.latestAttempt ? new Date(a.latestAttempt).getTime() : 0),
    },
  ];

  return (
    <div className="min-h-full relative">
      {/* Outlet renders child routes (attempt view drawer) */}
      <Outlet />

      {/* Repository selection modal for code-aware quiz preview */}
      <Modal
        title={`Select Test ${terms.Repo}`}
        open={repoModalVisible}
        onOk={handleRepoSelected}
        onCancel={() => {
          setRepoModalVisible(false);
          setSelectedRepo(null);
          setPendingPreviewAction(null);
        }}
        okText="Start Preview"
        okButtonProps={{ disabled: !selectedRepo }}
      >
        <p className="mb-4 text-gray-600 dark:text-gray-300">
          Select a {terms.repo} to use for testing this code-aware quiz:
        </p>
        {loadingRepos ? (
          <div className="flex justify-center py-4">
            <Spin />
          </div>
        ) : (
          <Select
            style={{ width: '100%' }}
            placeholder={`Select a ${terms.repo}`}
            value={selectedRepo}
            onChange={setSelectedRepo}
            showSearch={{
              filterOption: (input, option) =>
                option!.label.toLowerCase().includes(input.toLowerCase()),
            }}
            options={repos.map((r: Record<string, unknown>) => ({
              value: ((r.ref as string | undefined) ?? r.name) as string,
              label: r.name as string,
            }))}
          />
        )}
      </Modal>

      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <div className="flex items-center gap-2 min-w-0">
          <BackButton
            onClick={() => navigate(backTo)}
            label={`Back to ${backLabel.toLowerCase()}`}
          />
          <Link to={backTo} className="text-sm text-ink-2 hover:text-ink-1 shrink-0">
            {backLabel}
          </Link>
          <span className="text-ink-3 shrink-0">/</span>
          <PageTitle className="truncate">Quiz: {quiz.name}</PageTitle>
        </div>

        <Space>
          {adminAttempt && (
            <Tooltip title="Clear all your preview attempts for this quiz">
              <AntButton
                icon={<ClearOutlined />}
                onClick={handleClearMyAttempts}
                loading={
                  fetcher.state !== 'idle' && fetcher.formData?.get('_action') === 'clearMyAttempts'
                }
              >
                Clear My Attempts
              </AntButton>
            </Tooltip>
          )}
          <Tooltip title="Preview this quiz as a student">
            <Button variant="primary" onClick={handlePreviewQuiz}>
              <PlayCircleOutlined />
              Preview Quiz
            </Button>
          </Tooltip>
        </Space>
      </div>

      <div className="space-y-6">
        <Panel className="p-5 sm:p-6">
          <SectionHeader
            title="Quiz Statistics"
            subtitle="Performance overview across all attempts"
            className="mb-4"
          />

          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-4">
            <StatCard
              value={stats.totalAttempts}
              label="Total Attempts"
              icon={IconChartBar}
              color="blue"
            />
            <StatCard
              value={stats.completedAttempts}
              label="Completed"
              icon={IconTrophy}
              color="green"
            />
            <StatCard
              value={stats.inProgressAttempts}
              label="In Progress"
              icon={IconClock}
              color="yellow"
            />
            <StatCard value={`${stats.completionRate}%`} label="Completion Rate" color="purple" />
            <StatCard value={statEmoji(stats.averageEmoji)} label="Average Score" color="blue" />
            <StatCard value={statEmoji(stats.highestEmoji)} label="Highest Score" color="green" />
            <StatCard value={statEmoji(stats.lowestEmoji)} label="Lowest Score" color="red" />
          </div>
        </Panel>

        <Panel className="p-5 sm:p-6">
          <SectionHeader
            title="Student Attempts"
            subtitle={`${students.length} students, ${allAttempts.length} total attempts`}
            className="mb-4"
          />

          <div {...containerProps}>
            <Table
              columns={columns}
              dataSource={students}
              rowKey="userId"
              tableLayout="fixed"
              expandable={{
                expandedRowRender,
                rowExpandable: record => record.attemptCount > 0,
                showExpandColumn: false,
                expandedRowKeys: [...expandedStudentIds],
              }}
              pagination={{
                pageSize: 20,
                showSizeChanger: true,
                showTotal: (total, range) => `${range[0]}-${range[1]} of ${total} students`,
              }}
            />
            <div {...overlayProps} />
          </div>
        </Panel>
      </div>
    </div>
  );
};

export default QuizView;

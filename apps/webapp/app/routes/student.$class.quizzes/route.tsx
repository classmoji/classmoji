import { Outlet, useNavigate, useLocation } from 'react-router';
import { useEffect, useState } from 'react';
import { App, Table, Badge, Typography, Modal, Tag, Tooltip, Space, Select, Spin } from 'antd';
import { TrophyOutlined } from '@ant-design/icons';
import { IconCheck, IconEye, IconPlayerPlay } from '@tabler/icons-react';
import { Button as ClassmojiButton } from '@classmoji/ui-components';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';
import RowActionButton from '~/components/ui/buttons/RowActionButton';
import dayjs from 'dayjs';
import type { Route } from './+types/route';
import { Countdown } from '~/components';
import { assertClassroomAccess } from '~/utils/helpers';
import { quizzesVisibleOrThrow } from '~/utils/classroomProFlag.server';
import { formatDuration } from '~/utils/quizUtils';
import { useGitWeb } from '~/hooks/useGitWeb';
import {
  countedEmojiOf,
  studentQuizAttemptView,
  studentQuizAttemptsSummaryView,
  studentQuizScoring,
} from '~/utils/quizPayloads';
import { effectiveDeadline } from '@classmoji/utils';
import { useStartQuiz } from '~/components/features/quiz/useStartQuiz';
import { CountedEmoji, LateChip, QuizGradeEmoji } from '~/components/features/quiz/QuizGradeEmoji';
import { navFromItem } from '~/utils/navFrom';

const { Text } = Typography;

interface FocusMetrics {
  percentage: number;
  focusedMs: number;
  totalMs: number;
}

interface QuizAttempt {
  id: string;
  attemptNumber: number;
  status: string;
  /** The effective grade as the classroom's emoji; the original when adjusted. */
  scoreEmoji: string | null;
  originalScoreEmoji: string | null;
  adjusted: boolean;
  completed_at: string | Date | null;
  isCounting: boolean;
  /** Whole hours past the due date plus the hours bought. */
  lateHours: number;
  focusMetrics: FocusMetrics | null;
  [key: string]: unknown;
}

interface AttemptsSummary {
  count: number;
  maxAttempts: number;
  currentEmoji: string | null;
  currentAdjusted: boolean;
  /** The AI's original grade when adjusted, shown before the adjusted one (D6). */
  currentOriginalEmoji: string | null;
  countedEmoji: string | null;
  currentLateHours: number;
  /** Staff waived this student's late penalty on the quiz (#813). */
  lateWaived: boolean;
  canCreateNew: boolean;
  [key: string]: unknown;
}

interface StudentQuiz {
  id: string;
  name: string;
  assignmentTitle: string;
  repository_id: string | null;
  include_code_context: boolean;
  /** The quiz may ask questions answered in a code sandbox (as MCP list_quizzes says). */
  code_sandbox_enabled: boolean;
  /** The due date plus the hours the student bought on it. */
  dueDate: string | Date | null;
  /** Hours the student bought on this quiz (net of refunds, never below 0). */
  extensionHours: number;
  /** Past its close date: no new attempt starts. */
  closed: boolean;
  weight: number;
  questionCount: number;
  maxAttempts: number;
  gradingStrategy: string;
  attemptCount: number;
  attempts: QuizAttempt[];
  attemptsSummary: AttemptsSummary;
  attemptStatus: string | null;
}

interface GitHubRepo {
  name: string;
}

/** How late an attempt completed, as the Assignments page says it. */
const LateTag = LateChip;

const getGradingStrategyLabel = (strategy: string) => {
  switch (strategy) {
    case 'HIGHEST':
      return 'Best Score';
    case 'MOST_RECENT':
      return 'Latest';
    case 'FIRST':
      return 'First';
    default:
      return 'Best Score';
  }
};

export async function loader({ params, request }: Route.LoaderArgs) {
  const { ClassmojiService } = await import('@classmoji/services');
  const classSlug = params.class!;
  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    // Staff reach this list through the modules tree's quiz leaf, so it admits
    // the whole teaching team — the leaf loader throws before any client-side
    // guard runs, so a missing role here replaces the entire app render with a
    // 403 rather than degrading one link.
    allowedRoles: ['STUDENT', 'ASSISTANT', 'TEACHER', 'OWNER'],
    resourceType: 'STUDENT_QUIZ_ACCESS',
    attemptedAction: 'view_student_quizzes',
  });

  // A classroom without quizzes (not Pro, or switched off) has no quiz list:
  // the URL answers like any other that names nothing, never with an upgrade
  // or "disabled" message. A failed lookup throws to the error page rather
  // than answering 404.
  if (!(await quizzesVisibleOrThrow(classroom.id))) {
    throw new Response('Not Found', { status: 404 });
  }

  // The service keeps its own role list, so it can disagree with the gate above
  // — and a bare throw from it would surface as a 500 rather than a refusal.
  const { QuizAccessError } = await import('@classmoji/services');
  let quizzes, user, emojiScale;
  try {
    [quizzes, user, emojiScale] = await Promise.all([
      // CLOSED quizzes too: a student who finished one keeps seeing it, with
      // its score, and one they never took reads as closed.
      ClassmojiService.quiz.getQuizzesForStudent(classroom.id, userId, membership, {
        includeClosed: true,
      }),
      ClassmojiService.user.findById(userId),
      // The classroom's scale: what an adjusted attempt counts for, and the
      // emoji a late-penalised grade shows as. Grades are shown as emoji only.
      ClassmojiService.emojiMapping.findScaleByClassroomId(classroom.id),
    ]);
  } catch (error) {
    if (error instanceof QuizAccessError) {
      throw new Response('You do not have access to this classroom’s quizzes', { status: 403 });
    }
    throw error;
  }

  // Lateness is a student's: their due date moves by the hours they bought,
  // their attempts are late past it, and the attempt that counts is picked
  // after the classroom's late penalty, as in their grade. Whoever is on the
  // STUDENT roster is graded as a student (the grade loader reads that
  // roster), a teaching assistant who is also a student included; the access
  // gate hands back the highest role, so a staff role is checked for a
  // STUDENT membership too. A staff-only preview and a quiz in no module are
  // never late.
  const isStudent =
    membership?.role === 'STUDENT' ||
    (await ClassmojiService.classroomMembership.hasRole(classroom.id, userId, 'STUDENT'));
  const assignmentIds = quizzes.flatMap(quiz => (quiz.assignment ? [quiz.assignment.id] : []));
  // The hours bought on each quiz, and the quizzes on which staff waived this
  // student's late penalty (never late there).
  const [boughtHours, waivedAssignmentIds] =
    isStudent && assignmentIds.length > 0
      ? await Promise.all([
          ClassmojiService.quizGradeItems.netQuizExtensionHours({
            classroomId: classroom.id,
            studentId: userId,
            assignmentIds,
          }),
          ClassmojiService.quizLateWaiver.waivedAssignmentIdsForStudent({
            classroomId: classroom.id,
            studentId: userId,
            assignmentIds,
          }),
        ])
      : [new Map<string, number>(), new Set<string>()];
  const penalty: unknown = classroom.settings?.late_penalty_points_per_hour;
  const latePenaltyPerHour = typeof penalty === 'number' ? penalty : 0;

  // Transform quizzes for frontend compatibility
  const transformedQuizzes = quizzes.map(quiz => {
    const extensionHours =
      isStudent && quiz.assignment ? Math.max(0, boughtHours.get(quiz.assignment.id) ?? 0) : 0;
    const lateWaived =
      isStudent && quiz.assignment ? waivedAssignmentIds.has(quiz.assignment.id) : false;
    const scoring = studentQuizScoring(
      quiz.attempts || [],
      quiz.grading_strategy,
      isStudent && quiz.assignment
        ? {
            studentDeadline: quiz.assignment.student_deadline,
            extensionHours,
            lateWaived,
            latePenaltyPerHour,
          }
        : null,
      emojiScale
    );
    const counting =
      (quiz.attempts || []).find(attempt => attempt.id === scoring.countingAttemptId) ?? null;
    return {
      id: quiz.id?.toString() || quiz.id,
      name: quiz.name,
      assignmentTitle: quiz.repository?.title || 'Unlinked',
      repository_id: quiz.repository_id,
      include_code_context: quiz.include_code_context,
      code_sandbox_enabled: quiz.code_sandbox_enabled ?? false,
      // The quiz's assignment owns its due date, close date and weight where it
      // has one, so this list shows what the Assignments page and the calendar
      // show. A quiz in no module keeps its own (the service's `closed` reads
      // the same way).
      // With the hours the student bought added.
      dueDate: quiz.assignment
        ? effectiveDeadline(quiz.assignment.student_deadline, extensionHours)
        : quiz.due_date,
      extensionHours,
      closed: quiz.closed,
      weight: quiz.assignment ? quiz.assignment.weight : quiz.weight,
      questionCount: quiz.question_count || 5,
      maxAttempts: quiz.max_attempts ?? 1,
      gradingStrategy: quiz.grading_strategy || 'HIGHEST',

      // Attempt metadata from the service, narrowed to what this list reads —
      // the service's attempt columns are wider (see ~/utils/quizPayloads).
      attemptCount: quiz.attemptCount || 0,
      // The attempt that counts (the trophy) and the score shown are the
      // ones the student's grade uses.
      attempts: (quiz.attempts || []).map(attempt =>
        studentQuizAttemptView({
          ...attempt,
          isCounting: attempt.id === scoring.countingAttemptId,
          lateHours: scoring.lateHoursOf(attempt),
        })
      ),
      // The grade of the attempt that counts, as the classroom's emoji, with
      // what it counts for after the late penalty when that differs.
      attemptsSummary: studentQuizAttemptsSummaryView(
        quiz.attemptsSummary,
        quiz.max_attempts ?? 1,
        {
          emoji: counting?.scoreEmoji ?? null,
          adjusted: counting?.adjusted ?? false,
          originalEmoji: counting?.originalScoreEmoji ?? null,
          countedEmoji: countedEmojiOf(
            scoring.currentScore,
            scoring.countedScore,
            emojiScale,
            counting?.scoreEmoji
          ),
          lateHours: scoring.currentLateHours,
          lateWaived: scoring.lateWaived,
        }
      ),

      // Backward compatibility
      attemptStatus:
        quiz.attemptsSummary?.count > 0 ? quiz.attempts[0]?.status || 'in_progress' : null,
    };
  });

  return {
    org: params.class,
    classroomId: classroom.id?.toString() || classroom.id,
    userId: userId?.toString() || userId,
    userLogin: user?.login || null,
    userRole: membership?.role || null,
    quizzes: transformedQuizzes,
  };
}

/**
 * Which tab a quiz sits in. Done means a completed attempt, or a closed quiz
 * with nothing left to resume — the same split the Assignments page makes, so
 * a closed quiz never reads as still to do. An unfinished attempt from the
 * retired ai-agent runtime (`not_finished`) can't be resumed.
 */
const isDone = (quiz: StudentQuiz) =>
  quiz.attempts.some(a => a.status === 'completed') ||
  (quiz.closed && !quiz.attempts.some(a => a.status === 'in_progress'));

export default function StudentQuizzes({ loaderData }: Route.ComponentProps) {
  const { terms } = useGitWeb();
  const { quizzes: rawQuizzes, org, userRole } = loaderData;
  const quizzes = rawQuizzes as unknown as StudentQuiz[];
  const navigate = useNavigate();
  const location = useLocation();
  const { startQuiz } = useStartQuiz(org ?? '');
  const { modal } = App.useApp();

  // `?quiz=<id>` (from the Assignments page and Up next) opens the tab that
  // holds that quiz, on the page that holds it, and highlights its row.
  const focusQuizId = new URLSearchParams(location.search).get('quiz');
  const focusQuiz = focusQuizId ? (quizzes.find(q => q.id === focusQuizId) ?? null) : null;
  const [activeTab, setActiveTab] = useState(() =>
    focusQuiz ? (isDone(focusQuiz) ? 'completed' : 'current') : 'current'
  );
  useEffect(() => {
    if (!focusQuizId) return;
    document
      .querySelector<HTMLElement>(`[data-row-key="${CSS.escape(focusQuizId)}"]`)
      ?.scrollIntoView({ block: 'center' });
  }, [focusQuizId]);

  // Repo selection state for TAs/admins on code-aware quizzes
  const [repoModalVisible, setRepoModalVisible] = useState(false);
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [pendingQuiz, setPendingQuiz] = useState<StudentQuiz | null>(null);

  // Derive role prefix from current URL (e.g., /student or /assistant)
  const rolePrefix = location.pathname.split('/')[1];

  // A quiz drawer (`.$quizId`, nested under this route) is open, or — just as
  // important — closing: the moment "Leave" is clicked the drawer plays its
  // own slide-shut animation before the URL actually changes, and this list
  // is what sits behind it the whole time. When the drawer was reached from
  // somewhere else entirely (`?from=…`: Modules, Assignments, the dashboard),
  // showing the real table there read as a bug — a flash of the wrong page —
  // right before landing on the actual entry point. Reached from the list's
  // own row instead (no `from=`), the list genuinely is what's behind it, so
  // it still shows, same as before. Rendering nothing for the tagged case
  // isn't a cross-fade into the real destination, but it beats showing a page
  // the student never asked for.
  const quizDrawerOpen =
    /\/quizzes\/[^/]+/.test(location.pathname) && !!navFromItem(location.search);

  // Fetch available repos from GitHub org
  const fetchRepos = async () => {
    setLoadingRepos(true);
    try {
      const response = await fetch(`/api/github-repos?classroomSlug=${org}`);
      if (!response.ok) {
        throw new Error('Failed to fetch repos');
      }
      const data = await response.json();
      setRepos(data);
    } catch (error: unknown) {
      console.error('[Quiz] Error fetching repos:', error);
      modal.error({
        title: 'Error',
        content: `Failed to fetch ${terms.repos}. Please try again.`,
      });
    } finally {
      setLoadingRepos(false);
    }
  };

  const handleNewAttempt = async (quiz: StudentQuiz) => {
    // Check if this is a code-aware quiz and the viewer is staff. TEACHER is
    // included for the same reason the server's isInstructor branch includes it
    // — staff pick a repo to preview a code-aware quiz against.
    const isInstructor = userRole ? ['OWNER', 'TEACHER', 'ASSISTANT'].includes(userRole) : false;
    if (quiz.include_code_context && isInstructor) {
      // Show repo selection modal first
      setPendingQuiz(quiz);
      setRepoModalVisible(true);
      fetchRepos();
      return; // Don't proceed until repo is selected
    }

    // Original flow for students or non-code-aware quizzes
    await createNewAttempt(quiz, null);
  };

  const createNewAttempt = async (quiz: StudentQuiz | null, repoName: string | null) => {
    // Confirm if max attempts reached
    const { canCreateNew, maxAttempts } = quiz!.attemptsSummary;

    if (!canCreateNew) {
      modal.error({
        title: 'Maximum Attempts Reached',
        content: `You have reached the maximum number of attempts (${maxAttempts}) for this quiz.`,
      });
      return;
    }

    // restartQuiz → startQuiz → open the attempt (shared with Up next).
    await startQuiz(quiz!.id, repoName);
  };

  const handleRepoSelected = () => {
    if (!selectedRepo) {
      modal.warning({
        title: `No ${terms.Repo} Selected`,
        content: `Please select a ${terms.repo} to continue.`,
      });
      return;
    }

    // Close modal
    setRepoModalVisible(false);

    // Create attempt with selected repo
    createNewAttempt(pendingQuiz, selectedRepo);

    // Reset state
    setSelectedRepo(null);
    setPendingQuiz(null);
  };

  const handleAttemptClick = (quiz: StudentQuiz, attempt: QuizAttempt) => {
    navigate(`/${rolePrefix}/${org}/quizzes/${quiz.id}/attempt/${attempt.id}`);
  };

  // Filter functions for different tabs
  const filterQuizzes = (quizzes: StudentQuiz[], tab: string) => {
    // The service lists what this viewer may see (open quizzes, and closed
    // ones, which read as closed), so nothing is filtered here but the tab.
    switch (tab) {
      case 'current':
        // Current = still to do (available, in progress, or overdue)
        return quizzes.filter(q => !isDone(q));
      case 'completed':
        // Completed, or closed with nothing left to resume
        return quizzes.filter(isDone);
      case 'all':
      default:
        return quizzes;
    }
  };

  // Nested table for attempts
  const renderAttempts = (quiz: StudentQuiz) => {
    const attemptColumns = [
      {
        title: '#',
        dataIndex: 'attemptNumber',
        key: 'attemptNumber',
        width: 110,
        render: (num: number, record: QuizAttempt) => (
          <Space>
            {num}
            {record.isCounting && (
              <Tooltip
                title={`Counting toward grade (${getGradingStrategyLabel(quiz.gradingStrategy)})`}
              >
                <TrophyOutlined style={{ color: '#fadb14' }} />
              </Tooltip>
            )}
          </Space>
        ),
      },
      {
        title: 'Status',
        dataIndex: 'status',
        key: 'status',
        width: 110,
        render: (status: string, record: QuizAttempt) => {
          if (status === 'completed') {
            return (
              <Space size="small">
                <Badge status="success" text="Completed" />
                {record.lateHours > 0 && <LateTag hours={record.lateHours} />}
              </Space>
            );
          }
          if (status === 'in_progress') return <Badge status="processing" text="In Progress" />;
          // An unfinished attempt from the retired ai-agent runtime: read-only.
          return <Badge status="default" text="Not finished" />;
        },
      },
      {
        title: 'Score',
        dataIndex: 'scoreEmoji',
        key: 'score',
        width: 140,
        // The classroom's emoji (E1), the original beside it when adjusted (D6).
        render: (_: unknown, record: QuizAttempt) =>
          record.scoreEmoji ? (
            <QuizGradeEmoji
              emoji={record.scoreEmoji}
              originalEmoji={record.originalScoreEmoji}
              adjusted={record.adjusted}
            />
          ) : (
            <Text type="secondary">-</Text>
          ),
      },
      {
        title: 'Time Spent',
        key: 'timeSpent',
        width: 150,
        render: (_: unknown, record: QuizAttempt) => {
          // An unfinished attempt has no settled duration or focus share yet;
          // showing one reads as a finished attempt spent unfocused.
          if (record.status !== 'completed') {
            return (
              <Text type="secondary">
                {record.status === 'in_progress' ? 'In progress' : 'Not finished'}
              </Text>
            );
          }
          if (!record.focusMetrics) return <Text type="secondary">-</Text>;

          const { percentage, focusedMs, totalMs } = record.focusMetrics;
          const clampedPercentage = Math.max(0, Math.min(100, percentage));
          const color =
            clampedPercentage > 98 ? 'green' : clampedPercentage >= 90 ? 'orange' : 'red';
          const timeStr = formatDuration(totalMs, { compact: true });

          return (
            <Tooltip
              title={`Focused: ${formatDuration(focusedMs, { compact: true })} / Total: ${timeStr}`}
              placement="top"
            >
              <Space size="small">
                <Text type="secondary" style={{ fontSize: '12px' }}>
                  {timeStr}
                </Text>
                <Tag color={color} style={{ fontSize: '11px', margin: 0 }}>
                  {clampedPercentage}%
                </Tag>
              </Space>
            </Tooltip>
          );
        },
      },
      {
        title: 'Completed',
        dataIndex: 'completed_at',
        key: 'completed',
        width: 150,
        render: (completedAt: string | null, record: QuizAttempt) => {
          if (!completedAt) {
            return (
              <Text type="secondary">
                {record.status === 'in_progress' ? 'In Progress' : 'Not finished'}
              </Text>
            );
          }
          // Handle different date formats
          const date = dayjs(completedAt);
          if (!date.isValid()) {
            console.error('[QuizAttempts] Invalid date:', completedAt);
            return <Text type="secondary">-</Text>;
          }
          return date.format('MMM D, YYYY h:mm A');
        },
      },
      {
        title: 'Actions',
        key: 'actions',
        width: 200,
        render: (_: unknown, record: QuizAttempt) => {
          // Resume only a running attempt; an unfinished one from the retired
          // ai-agent runtime opens its read-only transcript.
          const buttonLabel =
            record.status === 'completed'
              ? 'Review'
              : record.status === 'in_progress'
                ? 'Resume'
                : 'View';
          const buttonIcon =
            record.status === 'in_progress'
              ? IconPlayerPlay
              : record.status === 'completed'
                ? IconCheck
                : IconEye;

          return (
            <TableActionButtons>
              <RowActionButton
                icon={buttonIcon}
                label={buttonLabel}
                onClick={() => handleAttemptClick(quiz, record)}
              />
            </TableActionButtons>
          );
        },
      },
    ];

    return (
      <Table
        columns={attemptColumns}
        dataSource={quiz.attempts}
        rowKey="id"
        pagination={false}
        size="small"
        scroll={{ x: 'max-content' }}
      />
    );
  };

  const columns = [
    {
      title: 'Quiz Name',
      dataIndex: 'name',
      key: 'name',
      render: (name: string, record: StudentQuiz) => (
        <Space>
          <span className="font-medium text-ink-1">{name}</span>
          {record.closed && (
            <Tooltip title="This quiz takes no new attempts">
              <Tag style={{ fontSize: '11px', margin: 0 }}>Closed</Tag>
            </Tooltip>
          )}
          {record.weight === 0 && (
            <Tooltip title="This quiz won't affect your grade">
              <Tag color="gold" style={{ fontSize: '11px', margin: 0 }}>
                Practice
              </Tag>
            </Tooltip>
          )}
          {record.attemptCount > 0 && (
            <Badge count={record.attemptCount} style={{ backgroundColor: '#52c41a' }} />
          )}
        </Space>
      ),
    },
    {
      title: terms.Repo,
      dataIndex: 'assignmentTitle',
      key: 'repository',
      render: (title: string) => <Text type="secondary">{title}</Text>,
    },
    {
      title: 'Current Score',
      key: 'currentScore',
      width: 160,
      render: (_: unknown, record: StudentQuiz) => {
        const {
          currentEmoji,
          currentAdjusted,
          currentOriginalEmoji,
          countedEmoji,
          currentLateHours,
        } = record.attemptsSummary;
        if (!currentEmoji) return <Text type="secondary">-</Text>;

        const strategyLabel = getGradingStrategyLabel(record.gradingStrategy);

        // The grade of the attempt that counts as the classroom's emoji, the
        // AI's original before it and an "adjusted" chip when staff adjusted
        // it (D6), and its late hours beside it.
        return (
          <Space size="small">
            <Tooltip title={`Graded by: ${strategyLabel}`}>
              <span>
                <QuizGradeEmoji
                  emoji={currentEmoji}
                  originalEmoji={currentOriginalEmoji}
                  adjusted={currentAdjusted}
                />
              </span>
            </Tooltip>
            <CountedEmoji emoji={countedEmoji} />
            {currentLateHours > 0 && <LateTag hours={currentLateHours} />}
          </Space>
        );
      },
    },
    {
      title: 'Due Date',
      dataIndex: 'dueDate',
      key: 'dueDate',
      render: (dueDate: string | null, record: StudentQuiz) => (
        <div className="flex flex-col items-start gap-1">
          <Countdown deadline={dueDate} />
          {/* Under staff's late waiver the hours bought change nothing: no
              note, as on a repo submission with a late override. */}
          {dueDate && record.extensionHours > 0 && !record.attemptsSummary.lateWaived && (
            <span className="text-xs font-medium px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300">
              +{record.extensionHours}h applied
            </span>
          )}
        </div>
      ),
    },
    {
      title: 'Actions',
      key: 'actions',
      width: 200,
      render: (_: unknown, record: StudentQuiz) => {
        const isOpen = !record.closed;
        const { canCreateNew, count, maxAttempts } = record.attemptsSummary;
        const hasUnlimited = record.maxAttempts === 0;

        const tooltipTitle = !isOpen
          ? 'This quiz is closed'
          : hasUnlimited
            ? 'Start a new attempt (unlimited)'
            : canCreateNew
              ? `Start attempt ${count + 1} of ${maxAttempts}`
              : `Maximum attempts reached (${maxAttempts})`;

        return (
          <Tooltip title={tooltipTitle}>
            <ClassmojiButton
              variant="primary"
              className="btn-sm"
              disabled={!isOpen || !canCreateNew}
              onClick={() => handleNewAttempt(record)}
            >
              <IconPlayerPlay size={16} />
              New attempt
            </ClassmojiButton>
          </Tooltip>
        );
      },
    },
  ];

  // Calculate counts for tabs
  const allQuizzes = filterQuizzes(quizzes, 'all');
  const currentCount = filterQuizzes(quizzes, 'current').length;
  const completedCount = filterQuizzes(quizzes, 'completed').length;

  const tabs = [
    { key: 'current', label: 'Current', count: currentCount },
    { key: 'completed', label: 'Completed', count: completedCount },
    { key: 'all', label: 'All', count: allQuizzes.length },
  ];

  const dataSource =
    activeTab === 'all' ? allQuizzes : filterQuizzes(quizzes, activeTab as 'current' | 'completed');

  // Open on the page that holds the highlighted quiz.
  const pageSize = activeTab === 'all' ? 50 : 25;
  const focusIndex = focusQuizId ? dataSource.findIndex(q => q.id === focusQuizId) : -1;
  const defaultPage = focusIndex >= 0 ? Math.floor(focusIndex / pageSize) + 1 : 1;

  const emptyText =
    activeTab === 'current' ? (
      <div className="text-center py-12 text-gray-500">
        <div className="font-medium">All caught up!</div>
        <div className="text-sm">No quizzes to complete right now</div>
      </div>
    ) : activeTab === 'completed' ? (
      <div className="text-center py-12 text-gray-500">
        <div className="font-medium">No completed quizzes yet</div>
        <div className="text-sm">Completed quizzes will appear here with your scores</div>
      </div>
    ) : (
      <div className="text-center py-12 text-gray-500">
        <div className="font-medium">No quizzes published yet</div>
      </div>
    );

  return (
    <div className="min-h-full relative">
      <Outlet />

      {!quizDrawerOpen && (
        <>
          <div className="flex items-center justify-between gap-3 mt-2 mb-4">
            <h1 className="text-lg font-semibold text-ink-1">Quizzes</h1>
          </div>

          <div className="flex -mb-px relative">
            {tabs.map((tab, idx) => {
              const isActive = tab.key === activeTab;
              const baseZ = tabs.length - idx;
              const zStyle = { zIndex: isActive ? 10 : baseZ };
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setActiveTab(tab.key)}
                  style={
                    isActive
                      ? { ...zStyle, color: 'var(--accent)', borderTopColor: 'var(--accent)' }
                      : zStyle
                  }
                  className={`relative px-4 py-2 text-sm font-medium rounded-t-2xl border whitespace-nowrap transition-colors ${
                    idx > 0 ? '-ml-2' : ''
                  } ${
                    isActive
                      ? 'bg-panel border-line border-b-transparent'
                      : 'bg-nav-hover text-ink-3 border-line hover:text-gray-800 dark:hover:text-gray-200'
                  }`}
                >
                  {tab.label}
                  <span
                    className={`ml-2 text-xs tabular-nums ${isActive ? 'text-ink-3' : 'text-ink-4'}`}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          <section className="rounded-2xl rounded-tl-none bg-panel ring-1 ring-line min-h-[calc(100vh-14rem)] p-5 sm:p-6">
            <Table
              columns={columns}
              dataSource={dataSource}
              rowKey="id"
              rowHoverable={false}
              size="small"
              scroll={{ x: 'max-content' }}
              pagination={{ pageSize, defaultCurrent: defaultPage }}
              rowClassName={record => (record.id === focusQuizId ? '[&>td]:bg-accent-soft!' : '')}
              expandable={{
                expandedRowRender: renderAttempts,
                rowExpandable: record => record.attemptCount > 0,
              }}
              locale={{ emptyText }}
            />
          </section>
        </>
      )}

      {/* Repository selection modal for TAs/admins on code-aware quizzes */}
      <Modal
        title={`Select Test ${terms.Repo}`}
        open={repoModalVisible}
        onOk={handleRepoSelected}
        onCancel={() => {
          setRepoModalVisible(false);
          setSelectedRepo(null);
          setPendingQuiz(null);
        }}
        okText="Start Quiz"
        okButtonProps={{ disabled: !selectedRepo }}
      >
        <p className="mb-4 text-gray-600">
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
            options={repos.map(r => ({ value: r.name, label: r.name }))}
          />
        )}
      </Modal>
    </div>
  );
}

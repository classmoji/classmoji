import { useEffect } from 'react';
import { redirect, useParams, useLocation, useNavigate, useOutletContext } from 'react-router';
import { Modal } from 'antd';
import { IconEye, IconPlayerPlay } from '@tabler/icons-react';
import dayjs from 'dayjs';
import type { Route } from './+types/route';
import { assertClassroomAccess } from '~/utils/helpers';
import { quizzesVisibleOrThrow } from '~/utils/classroomProFlag.server';
import { useStartQuiz } from '~/components/features/quiz/useStartQuiz';
import { navFromItem } from '~/utils/navFrom';
import type { QuizDrawerOutletContext } from '../student.$class.quizzes.$quizId/route';

/**
 * A quiz's own landing screen: a student (or staff previewing) clicking a
 * quiz from Modules, the Assignments tab or "Up next" lands here, inside the
 * already-open quiz drawer (`../student.$class.quizzes.$quizId/route.tsx`).
 * An attempt already running opens directly (resume) — there is nothing to
 * decide. A completed attempt opens directly too (review), UNLESS the quiz
 * still allows another attempt, in which case there is a real choice to
 * make (never silently picked for the student): start a new attempt, or
 * review the last one. With no attempt yet, a "Ready to start?" confirmation
 * sits over the quiz's dimmed info, the same modal style as the attempt
 * drawer's own "Leave Quiz?" — so starting is a deliberate click, never a
 * side effect of merely arriving here.
 */
export async function loader({ params, request }: Route.LoaderArgs) {
  const { ClassmojiService } = await import('@classmoji/services');
  const classSlug = params.class!;
  const quizId = params.quizId!;
  const url = new URL(request.url);
  const rolePrefix = url.pathname.split('/')[1] || 'student';

  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['STUDENT', 'ASSISTANT', 'TEACHER', 'OWNER'],
    resourceType: 'STUDENT_QUIZ_ACCESS',
    attemptedAction: 'view_quiz_landing',
  });

  if (!(await quizzesVisibleOrThrow(classroom.id))) {
    throw new Response('Not Found', { status: 404 });
  }

  const quizzes = await ClassmojiService.quiz.getQuizzesForStudent(
    classroom.id,
    userId,
    membership,
    { includeClosed: true }
  );
  const quiz = quizzes.find(q => q.id?.toString() === quizId);
  if (!quiz) throw new Response('Quiz not found', { status: 404 });

  // Attempts are ordered most-recent-first; the first match of each kind is
  // the one to open directly. `url.search` carries `?from=…` (if any) onto
  // the attempt URL, so leaving it can return here the same way starting one
  // from this screen already does.
  const inProgress = quiz.attempts.find(a => a.status === 'in_progress');
  if (inProgress) {
    throw redirect(`/${rolePrefix}/${classSlug}/quizzes/${quizId}/attempt/${inProgress.id}${url.search}`);
  }
  const canCreateNew = quiz.attemptsSummary.canCreateNew;
  const completed = quiz.attempts.find(a => a.status === 'completed');
  // Nothing to decide once the quiz allows no further attempts: review the
  // last one directly, as before. Otherwise this is a real choice — never
  // picked silently — so it renders below instead of redirecting.
  if (completed && !canCreateNew) {
    throw redirect(`/${rolePrefix}/${classSlug}/quizzes/${quizId}/attempt/${completed.id}${url.search}`);
  }

  return {
    quiz: {
      id: quiz.id?.toString() ?? quizId,
      name: quiz.name,
      questionCount: quiz.question_count ?? 5,
      maxAttempts: quiz.max_attempts ?? 1,
      weight: quiz.assignment ? quiz.assignment.weight : quiz.weight,
      dueDate: quiz.assignment?.student_deadline ?? null,
      closed: quiz.closed,
      canCreateNew,
      completedAttemptId: completed?.id?.toString() ?? null,
      attemptsUsed: quiz.attemptsSummary.count,
    },
  };
}

export default function QuizReadyToStart({ loaderData }: Route.ComponentProps) {
  const { quiz } = loaderData;
  const location = useLocation();
  const navigate = useNavigate();
  const { class: classSlug, quizId } = useParams();
  const rolePrefix = location.pathname.split('/')[1];
  const { startQuiz, startingQuizId } = useStartQuiz(classSlug!);
  const { registerDrawerChrome, requestClose } = useOutletContext<QuizDrawerOutletContext>();

  const navFrom = navFromItem(location.search);
  const backLabel = navFrom?.label ?? 'Quizzes';
  const backTo = navFrom
    ? `/${rolePrefix}/${classSlug}${navFrom.link}`
    : `/${rolePrefix}/${classSlug}/quizzes`;

  const starting = startingQuizId === quizId;
  // A completed attempt exists and the quiz still allows another: a real
  // choice (handled below), not "closed" — `canCreateNew` already covers
  // that case (no attempts left, or the quiz itself is past its close date).
  const hasCompletedChoice = !!quiz.completedAttemptId;
  const closed = !hasCompletedChoice && (quiz.closed || !quiz.canCreateNew);
  const attemptsRemaining = quiz.maxAttempts === 0 ? null : quiz.maxAttempts - quiz.attemptsUsed;

  const reviewLastAttempt = () => {
    navigate(`/${rolePrefix}/${classSlug}/quizzes/${quizId}/attempt/${quiz.completedAttemptId}${location.search}`);
  };

  // Escape or the drawer's own X: leave the quiz entirely, same as "Not yet"
  // (there is no attempt in progress to confirm losing) — the drawer closes
  // with its own animation before landing on `backTo`, same as the attempt
  // child's "Leave Quiz?".
  useEffect(() => {
    registerDrawerChrome({ onClose: () => requestClose(backTo) });
    return () => registerDrawerChrome(null);
  }, [registerDrawerChrome, requestClose, backTo]);

  return (
    <>
      {/* The quiz's own info, dimmed behind the confirmation — a preview of
          what's about to begin, not something to interact with yet. */}
      <div className="opacity-40 blur-[2px] pointer-events-none select-none max-w-lg">
        <h1 className="text-xl font-semibold text-ink-1 mb-3">{quiz.name}</h1>
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-ink-3">
          <span>{quiz.questionCount} questions</span>
          <span>{quiz.weight}% of grade</span>
          {quiz.dueDate && <span>Due {dayjs(quiz.dueDate).format('MMM D, h:mm A')}</span>}
          <span>
            {quiz.maxAttempts === 0
              ? 'Unlimited attempts'
              : `${quiz.maxAttempts} attempt${quiz.maxAttempts === 1 ? '' : 's'}`}
          </span>
        </div>
      </div>

      {closed ? (
        <Modal
          title="This quiz is closed"
          open
          closable={false}
          mask={{ closable: false }}
          onOk={() => requestClose(backTo)}
          okText={`Back to ${backLabel}`}
          cancelButtonProps={{ style: { display: 'none' } }}
        >
          <p>It takes no new attempts.</p>
        </Modal>
      ) : hasCompletedChoice ? (
        <Modal
          title={
            <>
              Start a new attempt on <span className="whitespace-nowrap">{quiz.name}</span>?
            </>
          }
          open
          closable={false}
          mask={{ closable: false }}
          onOk={() => startQuiz(quiz.id)}
          onCancel={reviewLastAttempt}
          okText="Start New Attempt"
          cancelText="Review Last Attempt"
          okButtonProps={{ icon: <IconPlayerPlay size={15} />, loading: starting }}
          cancelButtonProps={{ icon: <IconEye size={15} />, disabled: starting }}
        >
          <p>
            You&apos;ve already completed this quiz. You have{' '}
            {attemptsRemaining === null
              ? 'unlimited attempts'
              : `${attemptsRemaining} attempt${attemptsRemaining === 1 ? '' : 's'}`}{' '}
            remaining.
          </p>
        </Modal>
      ) : (
        <Modal
          title={
            <>
              Ready to start <span className="whitespace-nowrap">{quiz.name}</span>?
            </>
          }
          open
          closable={false}
          mask={{ closable: false }}
          onOk={() => startQuiz(quiz.id)}
          onCancel={() => requestClose(backTo)}
          okText="Start Quiz"
          cancelText="Not yet"
          okButtonProps={{ icon: <IconPlayerPlay size={15} />, loading: starting }}
          cancelButtonProps={{ disabled: starting }}
        >
          <p>
            You&apos;ll have{' '}
            {quiz.maxAttempts === 0
              ? 'unlimited attempts'
              : `${quiz.maxAttempts} attempt${quiz.maxAttempts === 1 ? '' : 's'}`}
            .
          </p>
        </Modal>
      )}
    </>
  );
}

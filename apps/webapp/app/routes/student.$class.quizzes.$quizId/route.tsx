import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Outlet, useNavigate, useParams, useLocation } from 'react-router';
import { ConfigProvider, Drawer, theme } from 'antd';
import type { Route } from './+types/route';
import { assertClassroomAccess } from '~/utils/helpers';
import { quizzesVisibleOrThrow } from '~/utils/classroomProFlag.server';
import { useRouteDrawer, useDarkMode } from '~/hooks';

/**
 * The quiz drawer's own shell: one Drawer, open for as long as the viewer is
 * anywhere under `/quizzes/:quizId` — the "ready to start?" index child
 * (`._index`) and the live attempt child (`.attempt.$attemptId`) both render
 * as its body through `<Outlet/>`, so starting a quiz swaps the content in
 * place rather than closing one drawer and opening an unrelated one. Each
 * child registers how its own Close/Escape should behave (leaving the quiz
 * entirely from the index child; the attempt child's own "Leave Quiz?"
 * confirmation) through `QuizDrawerOutletContext` below.
 */
export async function loader({ params, request }: Route.LoaderArgs) {
  const { ClassmojiService } = await import('@classmoji/services');
  const classSlug = params.class!;
  const quizId = params.quizId!;

  const { classroom } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    // Same roles as the quizzes list: staff reach this through the Modules
    // tree's quiz leaf too, previewing it as a student would see it.
    allowedRoles: ['STUDENT', 'ASSISTANT', 'TEACHER', 'OWNER'],
    resourceType: 'STUDENT_QUIZ_ACCESS',
    attemptedAction: 'view_quiz_landing',
  });

  if (!(await quizzesVisibleOrThrow(classroom.id))) {
    throw new Response('Not Found', { status: 404 });
  }

  const quiz = await ClassmojiService.quiz.findById(quizId);
  if (!quiz || quiz.classroom_id.toString() !== classroom.id.toString()) {
    throw new Response('Quiz not found', { status: 404 });
  }

  return { quizName: quiz.name };
}

export interface QuizDrawerOutletContext {
  /**
   * The active child's own Close/Escape behavior and any title addition
   * (the attempt child's "(Completed)" badge). Call with `null` to clear on
   * unmount. With nothing registered, Close just leaves the quiz.
   */
  registerDrawerChrome: (
    chrome: { onClose: (() => void) | null; titleExtra?: ReactNode } | null
  ) => void;
  /**
   * Leaving the quiz: play the drawer's own slide-shut animation, then land
   * on `destination` — the same close every child uses (the index child's
   * "Not yet", the attempt child's confirmed "Leave Quiz?", the drawer's own
   * X/Escape), so leaving never looks different depending on which one
   * triggered it.
   */
  requestClose: (destination: string) => void;
}

export default function QuizDrawerShell({ loaderData }: Route.ComponentProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { class: classSlug } = useParams();
  const rolePrefix = location.pathname.split('/')[1];
  // This shell navigates itself, once the close animation below has played —
  // not the hook's own back-navigation, which can't aim at a specific `backTo`.
  const { opened, close } = useRouteDrawer({ navigateBack: false });
  const { isDarkMode } = useDarkMode();
  const [chrome, setChrome] = useState<{
    onClose: (() => void) | null;
    titleExtra?: ReactNode;
  } | null>(null);
  const pendingDestination = useRef<string | null>(null);

  const registerDrawerChrome = useCallback<QuizDrawerOutletContext['registerDrawerChrome']>(
    next => {
      setChrome(next);
    },
    []
  );

  const requestClose = useCallback<QuizDrawerOutletContext['requestClose']>(
    destination => {
      pendingDestination.current = destination;
      close();
    },
    [close]
  );

  // The drawer's own slide-shut transition has actually finished — only now
  // does the content behind it change, so closing never looks like a page
  // just vanishing mid-animation.
  const handleAfterOpenChange = (isOpen: boolean) => {
    if (isOpen || !pendingDestination.current) return;
    const destination = pendingDestination.current;
    pendingDestination.current = null;
    navigate(destination);
  };

  const handleDrawerClose = () => {
    if (chrome?.onClose) chrome.onClose();
    else requestClose(`/${rolePrefix}/${classSlug}/quizzes`);
  };

  return (
    <ConfigProvider
      theme={{
        algorithm: isDarkMode ? theme.darkAlgorithm : theme.defaultAlgorithm,
      }}
    >
      <Drawer
        title={
          <div>
            <span style={{ fontSize: '20px', marginRight: 8 }}>🧑‍💻</span>
            {loaderData.quizName}
            {chrome?.titleExtra}
          </div>
        }
        open={opened}
        onClose={handleDrawerClose}
        afterOpenChange={handleAfterOpenChange}
        mask={{ closable: false }}
        size="90%"
        styles={{
          header: {
            backgroundColor: 'var(--panel-hover)',
          },
          body: {
            padding: '24px',
            height: 'calc(100vh - 55px)',
            overflow: 'hidden',
          },
        }}
      >
        <Outlet
          context={{ registerDrawerChrome, requestClose } satisfies QuizDrawerOutletContext}
        />
      </Drawer>
    </ConfigProvider>
  );
}

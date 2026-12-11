import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The quiz landing screen's loader: resume/review redirects carry `?from=…`
 * onto the attempt URL (so leaving it can return to the same place "Not yet"
 * already does — useStartQuiz.notOpen and the attempt route's own tests cover
 * the rest of that chain), and a completed attempt that still allows another
 * renders a real choice instead of silently redirecting into review.
 */

const getQuizzesForStudentMock = vi.fn();
const assertAccessMock = vi.fn();
const quizzesVisibleMock = vi.fn();

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    quiz: { getQuizzesForStudent: (...a: unknown[]) => getQuizzesForStudentMock(...a) },
  },
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => assertAccessMock(...a),
}));

vi.mock('~/utils/classroomProFlag.server', () => ({
  quizzesVisibleOrThrow: (...a: unknown[]) => quizzesVisibleMock(...a),
}));

// The loader is what is under test; the view layer only needs to import.
vi.mock('~/components/features/quiz/useStartQuiz', () => ({ useStartQuiz: () => ({}) }));
vi.mock('antd', () => ({ Modal: () => null }));
vi.mock('react-router', () => ({
  redirect: (url: string) => new Response(null, { status: 302, headers: { Location: url } }),
  useLocation: () => ({ pathname: '/student/cs52/quizzes/quiz-1', search: '' }),
  useNavigate: () => () => {},
  useParams: () => ({}),
  useOutletContext: () => ({ registerDrawerChrome: () => {}, requestClose: () => {} }),
}));

const route = await import('../route.tsx');

const CLASS_SLUG = 'cs52';
const CLASSROOM = { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE' };
const QUIZ_ID = 'quiz-1';

const baseQuiz = {
  id: QUIZ_ID,
  name: 'Recursion Concepts Check',
  question_count: 5,
  max_attempts: 3,
  weight: 10,
  assignment: null,
  closed: false,
  attempts: [] as Array<{ id: string; status: string }>,
  attemptsSummary: { canCreateNew: true },
};

const loaderArgs = (search = '') =>
  ({
    params: { class: CLASS_SLUG, quizId: QUIZ_ID },
    request: new Request(`http://localhost/student/${CLASS_SLUG}/quizzes/${QUIZ_ID}${search}`),
  }) as unknown as Parameters<typeof route.loader>[0];

const load = (search = '') => route.loader(loaderArgs(search));

const redirectLocation = (response: unknown) =>
  response instanceof Response ? response.headers.get('Location') : null;

describe('quiz landing loader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    assertAccessMock.mockResolvedValue({
      userId: 'student-1',
      classroom: CLASSROOM,
      membership: { role: 'STUDENT' },
    });
    quizzesVisibleMock.mockResolvedValue(true);
  });

  it('redirects to resume an in-progress attempt, carrying `from` onto the attempt URL', async () => {
    getQuizzesForStudentMock.mockResolvedValue([
      { ...baseQuiz, attempts: [{ id: 'attempt-1', status: 'in_progress' }] },
    ]);

    const result = await load('?from=modules').catch(e => e);

    expect(redirectLocation(result)).toBe(
      `/student/${CLASS_SLUG}/quizzes/${QUIZ_ID}/attempt/attempt-1?from=modules`
    );
  });

  it('redirects straight to review when a completed attempt leaves no attempts remaining', async () => {
    getQuizzesForStudentMock.mockResolvedValue([
      {
        ...baseQuiz,
        attempts: [{ id: 'attempt-1', status: 'completed' }],
        attemptsSummary: { canCreateNew: false },
      },
    ]);

    const result = await load('?from=assignments').catch(e => e);

    expect(redirectLocation(result)).toBe(
      `/student/${CLASS_SLUG}/quizzes/${QUIZ_ID}/attempt/attempt-1?from=assignments`
    );
  });

  it('renders a choice — not a silent redirect — when a completed attempt still allows another', async () => {
    getQuizzesForStudentMock.mockResolvedValue([
      {
        ...baseQuiz,
        attempts: [{ id: 'attempt-1', status: 'completed' }],
        attemptsSummary: { canCreateNew: true, count: 1 },
      },
    ]);

    const data = await load();

    expect(data.quiz.completedAttemptId).toBe('attempt-1');
    expect(data.quiz.canCreateNew).toBe(true);
    // maxAttempts (3, from baseQuiz) minus the one already used: 2 remaining,
    // what the "start a new attempt?" copy reports.
    expect(data.quiz.attemptsUsed).toBe(1);
  });

  it('shows the plain ready-to-start screen with no attempts yet', async () => {
    getQuizzesForStudentMock.mockResolvedValue([{ ...baseQuiz, attempts: [] }]);

    const data = await load();

    expect(data.quiz.completedAttemptId).toBeNull();
    expect(data.quiz.canCreateNew).toBe(true);
  });
});

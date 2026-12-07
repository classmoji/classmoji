// @vitest-environment jsdom
/**
 * `useStartQuiz`'s `navFrom` override: the dashboard's "Up next" card has no
 * `?from=` of its own to forward (its URL is just `/dashboard`), so it tags
 * the attempt URL explicitly instead — the only way leaving that attempt can
 * return to the dashboard rather than falling back to the orphaned quizzes
 * list.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  revalidate: vi.fn(),
  modalError: vi.fn(),
  modalConfirm: vi.fn(),
}));

vi.mock('react-router', () => ({
  useNavigate: () => mocks.navigate,
  // The dashboard's own URL: no `?from=` of its own to forward.
  useLocation: () => ({ pathname: '/student/cs52/dashboard', search: '' }),
  useRevalidator: () => ({ revalidate: mocks.revalidate }),
}));
vi.mock('antd', () => ({
  App: { useApp: () => ({ modal: { error: mocks.modalError, confirm: mocks.modalConfirm } }) },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { useStartQuiz } = await import('../useStartQuiz');

let api: ReturnType<typeof useStartQuiz>;
const Harness = () => {
  api = useStartQuiz('cs52', { navFrom: 'dashboard' });
  return null;
};

let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<Harness />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('useStartQuiz — navFrom override', () => {
  it('tags the attempt URL with the override, not the current (empty) search', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { success: true, attemptId: 'attempt-1' }))
      .mockResolvedValueOnce(json(200, { attemptId: 'attempt-1' }));

    await act(async () => {
      await api.startQuiz('quiz-1');
    });

    expect(mocks.navigate).toHaveBeenCalledWith(
      '/student/cs52/quizzes/quiz-1/attempt/attempt-1?from=dashboard'
    );
  });

  it('tags a resumed attempt the same way', async () => {
    await act(async () => {
      api.resumeQuiz('quiz-1', 'attempt-2');
    });

    expect(mocks.navigate).toHaveBeenCalledWith(
      '/student/cs52/quizzes/quiz-1/attempt/attempt-2?from=dashboard'
    );
  });
});

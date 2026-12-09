// @vitest-environment jsdom
/**
 * The legacy runtime's results card (a student's own `ai_agent` attempt, read
 * through LegacyQuizTranscript): its title wraps instead of being cut to one
 * line, and the row holding it and the student's regrade control wraps, so in
 * a narrow drawer the control moves under the title. The chat runtime's card
 * (QuizResults) does the same.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import QuizEvaluation from '../QuizEvaluation';
import { QuizResultProvider } from '~/components/features/quiz/QuizResultContext';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('the legacy results card', () => {
  it('lets the evaluation title wrap, and its header control move under it', async () => {
    await act(async () =>
      root.render(
        <QuizResultProvider value={{ grade: null, headerExtra: <button>Request</button> }}>
          <QuizEvaluation
            evaluationData={{ evaluation: 'UNSATISFACTORY', feedback_summary: 'Some gaps.' }}
          />
        </QuizResultProvider>
      )
    );
    const title = container.querySelector<HTMLElement>('.ant-card-head-title')!;
    expect(title.textContent).toBe('Quiz Evaluation: UNSATISFACTORY');
    expect(title.style.whiteSpace).toBe('normal');
    expect(title.style.overflow).toBe('visible');
    const head = title.closest('.ant-card-head')!;
    expect(head.classList.contains('[&>.ant-card-head-wrapper]:flex-wrap')).toBe(true);
    expect(head.querySelector('.ant-card-extra')?.textContent).toBe('Request');
  });
});

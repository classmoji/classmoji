// @vitest-environment jsdom
/**
 * FeedbackResubmitCard: half of the old three-tab RetroTabsCard, split per
 * the port spec's resolved decision. No grade-summary footer — dropped,
 * matching the mockup exactly (a deliberate regression vs. the old card).
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import FeedbackResubmitCard, {
  type FeedbackItem,
  type ResubmitItem,
} from '../FeedbackResubmitCard';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (feedback: FeedbackItem[], resubmits: ResubmitItem[]) => {
  act(() => {
    root.render(
      <MemoryRouter>
        <FeedbackResubmitCard feedback={feedback} resubmits={resubmits} />
      </MemoryRouter>
    );
  });
  return container;
};

const clickTab = (label: string) => {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === label)!;
  act(() => button.click());
};

describe('FeedbackResubmitCard', () => {
  const feedback: FeedbackItem[] = [
    {
      id: 'f1',
      assignmentTitle: 'Lab 5',
      closedAt: '2026-12-01T00:00:00Z',
      graders: [{ id: 'g1', name: 'Dr. Okafor' }],
      grades: [{ emoji: 'star' }],
      issueUrl: null,
    },
  ];

  const resubmits: ResubmitItem[] = [
    {
      id: 'r1',
      kind: 'REPO',
      assignmentTitle: 'Problem Set 3',
      attemptNumber: null,
      status: 'IN_REVIEW',
      createdAt: '2026-12-01T00:00:00Z',
    },
  ];

  it('opens on the Feedback tab by default', () => {
    const el = render(feedback, resubmits);
    expect(el.textContent).toContain('Lab 5');
    expect(el.textContent).not.toContain('Problem Set 3');
  });

  it('names a file upload’s grade as one, with a link to its page', () => {
    const el = render(
      [
        {
          id: 'handin-1',
          kind: 'SUBMISSION',
          assignmentTitle: 'Essay',
          closedAt: '2026-12-01T00:00:00Z',
          graders: [],
          grades: [],
          issueUrl: null,
          scoreEmoji: 'star',
          href: '/student/x/handins/a-1',
        },
      ],
      []
    );
    expect(el.textContent).toContain('Essay');
    expect(el.textContent).toContain('File upload');
    expect(el.querySelector('a')?.getAttribute('href')).toBe('/student/x/handins/a-1');
  });

  it('never shows a grade-summary footer — the prop no longer exists', () => {
    const el = render(feedback, resubmits);
    expect(el.textContent).not.toContain('Final grade');
    expect(el.textContent).not.toContain('Estimated grade');
  });

  it('switches to the Regrade/Resubmit tab and shows its status pill', () => {
    const el = render(feedback, resubmits);
    clickTab('Regrade/Resubmit');
    expect(el.textContent).toContain('Problem Set 3');
    expect(el.textContent).toContain('In Review');
    expect(el.textContent).not.toContain('Lab 5');
  });

  it('has no "View all" link to the full Regrade/Resubmit page', () => {
    const el = render(feedback, resubmits);
    clickTab('Regrade/Resubmit');
    expect(el.textContent).not.toContain('View all');
  });

  it('shows each panel’s own empty state with nothing to show', () => {
    const el = render([], []);
    expect(el.textContent).toContain('No graded feedback yet');
    clickTab('Regrade/Resubmit');
    expect(el.textContent).toContain('No regrade/resubmit requests yet');
  });
});

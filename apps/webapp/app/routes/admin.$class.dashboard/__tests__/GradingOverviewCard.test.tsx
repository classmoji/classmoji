// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StaffRegradeRequestItem } from '~/components/features/dashboard/StaffRegradeRequestsPanel';
import GradingOverviewCard, { type GradingProgressItem } from '../GradingOverviewCard';

const progressItem = (overrides: Partial<GradingProgressItem> = {}): GradingProgressItem => ({
  assignmentId: 'a1',
  title: 'Problem Set 4',
  progress: 50,
  ...overrides,
});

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

const render = (props: Partial<React.ComponentProps<typeof GradingOverviewCard>> = {}) => {
  act(() => {
    root.render(
      <MemoryRouter>
        <GradingOverviewCard
          gradingProgress={[]}
          regradeRequests={[]}
          gradingHref="/admin/cs31/grading"
          {...props}
        />
      </MemoryRouter>
    );
  });
};

describe('GradingOverviewCard', () => {
  it('shows an all-graded message when every assignment is complete', () => {
    render({ gradingProgress: [progressItem({ progress: 100 })] });
    expect(container.textContent).toContain('Every assignment is fully graded');
  });

  it('lists incomplete assignments, least-complete first, with a Grade link', () => {
    render({
      gradingProgress: [
        progressItem({ assignmentId: 'a1', title: 'Mostly done', progress: 90 }),
        progressItem({ assignmentId: 'a2', title: 'Barely started', progress: 10 }),
      ],
    });
    const titles = [...container.querySelectorAll('li .text-sm.font-medium')].map(
      el => el.textContent
    );
    expect(titles[0]).toContain('Barely started');
    const link = [...container.querySelectorAll('a')].find(a => a.textContent === 'Grade');
    expect(link?.getAttribute('href')).toBe('/admin/cs31/grading');
  });

  it('excludes fully-graded assignments from the list', () => {
    render({
      gradingProgress: [
        progressItem({ assignmentId: 'a1', title: 'Done', progress: 100 }),
        progressItem({ assignmentId: 'a2', title: 'Not done', progress: 50 }),
      ],
    });
    expect(container.textContent).toContain('Not done');
    expect(container.textContent).not.toContain('Done');
  });

  it('switches to the regrade-requests tab', () => {
    const item: StaffRegradeRequestItem = {
      id: 'r1',
      kind: 'REPO',
      assignmentTitle: 'Lab 6',
      attemptNumber: null,
      status: 'IN_REVIEW',
      createdAt: '2026-12-01T12:00:00',
      studentName: 'Dana Student',
    };
    render({ regradeRequests: [item] });
    const tab = [...container.querySelectorAll('button')].find(el =>
      el.textContent?.includes('Regrade requests')
    );
    act(() => (tab as HTMLElement).click());
    expect(container.textContent).toContain('Lab 6');
    expect(container.textContent).toContain('Dana Student');
  });
});

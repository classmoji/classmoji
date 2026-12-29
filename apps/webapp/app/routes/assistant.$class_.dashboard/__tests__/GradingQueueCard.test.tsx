// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StaffRegradeRequestItem } from '~/components/features/dashboard/StaffRegradeRequestsPanel';
import GradingQueueCard, { type GradingQueueItem } from '../GradingQueueCard';

const queueItem = (overrides: Partial<GradingQueueItem> = {}): GradingQueueItem => ({
  repositoryAssignmentId: 'ra1',
  title: 'Problem Set 4',
  studentName: 'Dana Student',
  lastTouchedAt: '2026-12-01T12:00:00',
  ...overrides,
});

const regradeItem = (
  overrides: Partial<StaffRegradeRequestItem> = {}
): StaffRegradeRequestItem => ({
  id: 'r1',
  kind: 'REPO',
  assignmentTitle: 'Lab 6',
  attemptNumber: null,
  status: 'IN_REVIEW',
  createdAt: '2026-12-01T12:00:00',
  studentName: 'Sam Student',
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

const render = (props: Partial<React.ComponentProps<typeof GradingQueueCard>> = {}) => {
  act(() => {
    root.render(
      <MemoryRouter>
        <GradingQueueCard
          queue={[]}
          waitingUploads={[]}
          regradeRequests={[]}
          gradingHref="/assistant/cs31/grading"
          {...props}
        />
      </MemoryRouter>
    );
  });
};

describe('GradingQueueCard', () => {
  it('shows an all-caught-up message when the queue is empty', () => {
    render();
    expect(container.textContent).toContain('All caught up');
  });

  it('renders a queue row with its student name and a Grade link', () => {
    render({ queue: [queueItem()] });
    expect(container.textContent).toContain('Problem Set 4');
    expect(container.textContent).toContain('Dana Student');
    const link = [...container.querySelectorAll('a')].find(a => a.textContent === 'Grade');
    expect(link?.getAttribute('href')).toBe('/assistant/cs31/grading');
  });

  it('lists every assignment with file uploads waiting, each linked, instead of caught up', () => {
    const waiting = (id: string, title: string, count: number) => ({
      assignmentId: id,
      title,
      waiting: count,
      oldestSubmittedAt: '2026-12-01T12:00:00',
      href: `/assistant/cs31/handins/${id}`,
    });
    render({ waitingUploads: [waiting('a-1', 'Essay', 2), waiting('a-2', 'Lab', 1)] });
    expect(container.textContent).not.toContain('All caught up');
    expect(container.textContent).toContain('3 need attention');
    expect(container.textContent).toContain('2 file uploads');
    expect([...container.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual([
      '/assistant/cs31/handins/a-1',
      '/assistant/cs31/handins/a-2',
    ]);
  });

  it('switches to the regrade-requests tab and shows its rows', () => {
    render({ regradeRequests: [regradeItem()] });
    const tab = [...container.querySelectorAll('button, [role="tab"]')].find(el =>
      el.textContent?.includes('Regrade requests')
    );
    expect(tab).toBeTruthy();
    act(() => (tab as HTMLElement).click());
    expect(container.textContent).toContain('Lab 6');
    expect(container.textContent).toContain('Sam Student');
  });
});

import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import StaffRegradeRequestsPanel, { type StaffRegradeRequestItem } from '../StaffRegradeRequestsPanel';

const item = (overrides: Partial<StaffRegradeRequestItem> = {}): StaffRegradeRequestItem => ({
  id: 'r1',
  kind: 'REPO',
  assignmentTitle: 'Problem Set 4',
  attemptNumber: null,
  status: 'IN_REVIEW',
  createdAt: '2026-12-01T12:00:00',
  studentName: 'Dana Student',
  ...overrides,
});

const render = (items: StaffRegradeRequestItem[], emptyMessage = 'Nothing open') =>
  renderToStaticMarkup(
    <MemoryRouter>
      <StaffRegradeRequestsPanel items={items} emptyMessage={emptyMessage} />
    </MemoryRouter>
  );

describe('StaffRegradeRequestsPanel', () => {
  it('shows the empty message when there are no requests', () => {
    expect(render([], 'All caught up')).toContain('All caught up');
  });

  it("includes the requesting student's name in the caption", () => {
    const html = render([item()]);
    expect(html).toContain('Dana Student');
    expect(html).toContain('Problem Set 4');
  });

  it('labels a quiz request with its attempt number', () => {
    const html = render([item({ kind: 'QUIZ', attemptNumber: 2, assignmentTitle: 'Quiz 3' })]);
    expect(html).toContain('Attempt 2');
  });

  it('shows the right status label and pill for each status', () => {
    expect(render([item({ status: 'APPROVED' })])).toContain('Resolved');
    expect(render([item({ status: 'DENIED' })])).toContain('Denied');
  });
});

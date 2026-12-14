// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import MyGradingActivityCard, { type GradedItem } from '../MyGradingActivityCard';

const gradedItem = (overrides: Partial<GradedItem> = {}): GradedItem => ({
  repositoryAssignmentId: 'ra1',
  title: 'Problem Set 4',
  studentName: 'Dana Student',
  gradedAt: '2026-12-01T12:00:00',
  emoji: '✅',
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

const render = (items: GradedItem[] = []) => {
  act(() => {
    root.render(
      <MemoryRouter>
        <MyGradingActivityCard items={items} />
      </MemoryRouter>
    );
  });
};

describe('MyGradingActivityCard', () => {
  it('shows an empty-state message when nothing has been graded yet', () => {
    render();
    expect(container.textContent).toContain('Nothing graded yet');
  });

  it("renders a row with the student's name, assignment title and grade emoji", () => {
    render([gradedItem()]);
    expect(container.textContent).toContain('Problem Set 4');
    expect(container.textContent).toContain('Dana Student');
    expect(container.textContent).toContain('✅');
  });

  it('caps the list at 8 items', () => {
    const items = Array.from({ length: 12 }, (_, i) =>
      gradedItem({ repositoryAssignmentId: `ra${i}`, title: `Assignment ${i}` })
    );
    render(items);
    const rows = container.querySelectorAll('li');
    expect(rows.length).toBe(8);
  });
});

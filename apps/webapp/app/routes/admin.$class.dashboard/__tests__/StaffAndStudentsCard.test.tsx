// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import StaffAndStudentsCard, {
  type AssistantProgressItem,
  type AtRiskStudentItem,
} from '../StaffAndStudentsCard';

const assistant = (overrides: Partial<AssistantProgressItem> = {}): AssistantProgressItem => ({
  id: 'ta-1',
  name: 'Dev TA',
  login: 'fake-ta',
  image: null,
  progress: 75,
  ...overrides,
});

const atRisk = (overrides: Partial<AtRiskStudentItem> = {}): AtRiskStudentItem => ({
  userId: 'stu-1',
  name: 'Sam Student',
  login: 'sam',
  image: null,
  missedDeadlines: 2,
  href: '/admin/cs31/students/sam',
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

const render = (props: Partial<React.ComponentProps<typeof StaffAndStudentsCard>> = {}) => {
  act(() => {
    root.render(
      <MemoryRouter>
        <StaffAndStudentsCard assistants={[]} atRiskStudents={[]} {...props} />
      </MemoryRouter>
    );
  });
};

describe('StaffAndStudentsCard', () => {
  it('shows an empty-state message when there are no assistants', () => {
    render();
    expect(container.textContent).toContain('No assistants yet');
  });

  it("lists an assistant's name and grading progress", () => {
    render({ assistants: [assistant()] });
    expect(container.textContent).toContain('Dev TA');
    expect(container.textContent).toContain('75% graded');
  });

  it('switches to the At risk tab and links to the student report', () => {
    render({ atRiskStudents: [atRisk()] });
    const tab = [...container.querySelectorAll('button')].find(el =>
      el.textContent?.includes('At risk')
    );
    act(() => (tab as HTMLElement).click());
    expect(container.textContent).toContain('Sam Student');
    expect(container.textContent).toContain('2 missed deadlines');
    const link = [...container.querySelectorAll('a')].find(a => a.textContent === 'Sam Student');
    expect(link?.getAttribute('href')).toBe('/admin/cs31/students/sam');
  });

  it('shows the At-risk empty state when nobody is at risk', () => {
    render();
    const tab = [...container.querySelectorAll('button')].find(el =>
      el.textContent?.includes('At risk')
    );
    act(() => (tab as HTMLElement).click());
    expect(container.textContent).toContain('No students at risk right now');
  });
});

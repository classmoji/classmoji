// @vitest-environment jsdom
/**
 * The assignment page's table, MOUNTED: what the Feedback column shows of
 * each row, by where the assignment's feedback goes.
 *
 *   - In Classmoji: a button, filled when a text exists and empty when none;
 *     none on the viewer's own unreleased row; read-only (only where a text
 *     exists) when the viewer cannot write.
 *   - On the issue: a message-bubble icon, linking to the row's issue (no
 *     visible #N — the roster's own Repository column already names it,
 *     beside the repo link).
 *   - On the pull request (not offered yet): nothing.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useParams: () => ({ class: 'cs52' }),
  useFetcher: () => ({ submit: vi.fn(), state: 'idle', data: undefined }),
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/admin/cs52/assignments/a-1' }),
}));
vi.mock('@classmoji/ui-components', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/ui-components')>();
  return { ...actual, useCallout: () => ({ show: vi.fn(), update: vi.fn(), dismiss: vi.fn() }) };
});
vi.mock('~/hooks', () => ({
  useGlobalFetcher: () => ({ fetcher: { submit: vi.fn(), state: 'idle' }, notify: vi.fn() }),
  useProportionalTable: () => ({
    columnWidths: new Proxy({}, { get: () => undefined }),
    minWidth: 0,
    containerProps: { ref: { current: null }, className: 'cm-proportional-table', style: {} },
    overlayProps: { className: 'cm-proportional-table-shadow', 'aria-hidden': true as const },
  }),
}));
vi.mock('~/components', async () => ({
  UserThumbnailView: ({ user }: { user: { name?: string } }) => <span>{user.name}</span>,
  TeamThumbnailView: () => null,
  RepositoryAssignmentStatus: () => <span>status</span>,
  EmojiGrader: () => <span>grader</span>,
  TextLink: (await import('~/components/ui/links/TextLink')).default,
}));
vi.mock('~/components/features/grading/GradeBadges', () => ({
  default: () => <span data-testid="grade-badges" />,
}));

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: SubmissionsTable } = await import('../SubmissionsTable');
const { default: useStore } = await import('~/store');
// The classroom the page is in: its links are built from its organization.
useStore.setState({
  classroom: { slug: 'cs52', git_organization: { login: 'acme', provider: 'GITHUB' } },
} as never);
type Props = Parameters<typeof SubmissionsTable>[0];

const view = (overrides: Record<string, unknown> = {}) => ({
  text: 'Clear tests.',
  authorName: 'TA Nine',
  updatedAt: '2026-12-02T15:30:00.000Z',
  isOwnSubmission: false,
  withheld: false,
  ...overrides,
});
const none = view({ text: null, authorName: null, updatedAt: null });

const row = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `lab-${id}`,
  student_id: `s-${id}`,
  team_id: null,
  student: { name, login: name.toLowerCase() },
  submission: {
    id: `sub-${id}`,
    assignment_id: 'asg-1',
    provider_issue_number: 7,
    status: 'CLOSED',
    grades: [],
    graders: [],
    assignment: { weight: 10 },
  },
  ...extra,
});

/** Ada has a text, Bob none, Tim's is the viewer's own (unreleased), Eve has no submission. */
const ROWS = [
  row('ada', 'Ada', { staff_feedback: view() }),
  row('bob', 'Bob', { staff_feedback: none }),
  row('tim', 'Tim', { staff_feedback: { ...none, isOwnSubmission: true, withheld: true } }),
  row('eve', 'Eve', { submission: null, staff_feedback: null }),
];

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
  document.body.innerHTML = '';
});

const render = async (place: string, canWriteFeedback = true) => {
  const props = {
    repositoryType: 'INDIVIDUAL',
    assignment: { id: 'asg-1', title: 'Lab 1', type: 'REPO', feedback_place: place },
    repos: ROWS,
    assistants: [],
    emojiMappings: {},
    org: 'acme',
    canManageGraders: false,
    canDeleteSubmissions: false,
    canWriteFeedback,
    total: ROWS.length,
  } as unknown as Props;
  await act(async () => {
    root.render(<SubmissionsTable {...props} />);
  });
};

const rowEl = (id: string) => container.querySelector(`tr[data-row-key="${id}"]`)!;
const button = (id: string) =>
  rowEl(id).querySelector<HTMLButtonElement>('[data-testid="submission-feedback-button"]');
const issueLink = (id: string) => rowEl(id).querySelector('[data-testid="issue-feedback-icon"] a');
/** The index of the Feedback column among the header cells. */
const feedbackColumn = () =>
  [...container.querySelectorAll('thead th')].findIndex(th => th.textContent === 'Feedback');

describe('the Feedback column: In Classmoji', () => {
  it('has its own column, to the right of Grade', async () => {
    await render('IN_APP');
    const headers = [...container.querySelectorAll('thead th')].map(th => th.textContent);
    const gradeIndex = headers.indexOf('Grade');
    expect(headers).toContain('Feedback');
    expect(feedbackColumn()).toBeGreaterThan(gradeIndex);
    const cell = button('ada')!.closest('td')!;
    expect([...rowEl('ada').children].indexOf(cell)).toBe(feedbackColumn());
  });

  it('is filled where a text exists and empty where none', async () => {
    await render('IN_APP');
    expect(button('ada')!.getAttribute('data-has-feedback')).toBe('true');
    expect(button('ada')!.getAttribute('aria-label')).toBe('Feedback for Ada');
    expect(button('bob')!.getAttribute('data-has-feedback')).toBe('false');
    expect(button('bob')!.getAttribute('aria-label')).toBe('Add feedback for Bob');
  });

  it("has none on the viewer's own unreleased row, nor on a row without a submission", async () => {
    await render('IN_APP');
    expect(button('tim')).toBeNull();
    expect(button('eve')).toBeNull();
  });

  it('is read-only when the viewer cannot write: only where a text exists', async () => {
    await render('IN_APP', false);
    expect(button('ada')).not.toBeNull();
    expect(button('bob')).toBeNull();
    await act(async () => button('ada')!.click());
    expect(document.body.textContent).toContain('Clear tests.');
    expect(document.querySelector('textarea')).toBeNull();
  });
});

describe('the Feedback column: other places', () => {
  it('on the issue: an icon, linking to the issue, no second #N', async () => {
    await render('ISSUE');
    const link = issueLink('ada')!;
    expect(link.textContent).toBe('');
    expect(link.getAttribute('href')).toBe('https://github.com/acme/lab-ada/issues/7');
    expect(link.getAttribute('aria-label')).toBe('Feedback on issue #7');
    expect(button('ada')).toBeNull();
  });

  it('on the pull request: nothing', async () => {
    await render('PULL_REQUEST');
    for (const id of ['ada', 'bob', 'tim']) {
      expect(button(id)).toBeNull();
      expect(issueLink(id)).toBeNull();
    }
  });
});

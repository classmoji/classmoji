// @vitest-environment jsdom
/**
 * The grading queue table, MOUNTED: the "Regrade requested" button beneath a
 * row's grade, same as the per-assignment page's — opens a drawer that
 * fetches `/api/submission-panel/:class/:submissionId` and renders the light
 * Submission summary (Repo, Issue, Feedback), the shared `RegradeBox`, and the
 * shared Grade section, posting to the same
 * `/api/operation?action=updateRegradeRequest` endpoint, plus this table's
 * own `assignmentTitle` (rows span several assignments here).
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchers = vi.hoisted(() => ({ submit: vi.fn() }));
vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useParams: () => ({ class: 'cs52' }),
  useLocation: () => ({ pathname: '/assistant/cs52/grading' }),
  useNavigate: () => vi.fn(),
  useFetcher: () => ({ submit: vi.fn(), state: 'idle', data: undefined }),
}));
vi.mock('@classmoji/ui-components', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/ui-components')>();
  return { ...actual, useCallout: () => ({ show: vi.fn(), update: vi.fn(), dismiss: vi.fn() }) };
});
vi.mock('~/hooks', async importOriginal => {
  const actual = await importOriginal<typeof import('~/hooks')>();
  return {
    ...actual,
    useDarkMode: () => ({ isDarkMode: false }),
    useGitWeb: (await import('~/hooks/useGitWeb')).useGitWeb,
    useUser: () => ({ user: { id: 'ta-9' } }),
    useGlobalFetcher: () => ({
      fetcher: { submit: fetchers.submit, state: 'idle' },
      notify: vi.fn(),
    }),
    useEvenColumnSpacing: (columns: unknown) => ({
      columns,
      widths: null,
      scrollX: undefined,
      tableLayout: 'auto' as const,
      containerRef: { current: null },
    }),
    withEvenColumnSpacing: (columns: unknown) => columns,
  };
});
vi.mock('~/components', async () => ({
  UserThumbnailView: ({ user }: { user: { name?: string } }) => <span>{user.name}</span>,
  EmojiGrader: () => <span>grader</span>,
  SearchInput: () => null,
  PageTitle: ({ children }: { children: React.ReactNode }) => <h1>{children}</h1>,
  TextLink: (await import('~/components/ui/links/TextLink')).default,
}));
vi.mock('~/components/features/grading/GradeBadges', () => ({
  default: () => <span data-testid="grade-badges" />,
}));
vi.mock('../GradingStatsRow', () => ({ default: () => null }));
vi.mock('../GradingStatsDrawer', () => ({ default: () => null }));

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

const { default: RepositoryAssignmentsTable } = await import('../RepositoryAssignmentsTable');
const { default: useStore } = await import('~/store');
// ASSISTANT: no stats widgets, "My assigned only" starts on — the rows below
// are passed as `repositoryAssignments` (the assistant's own queue) to match.
useStore.setState({
  classroom: { slug: 'cs52', git_organization: { login: 'acme', provider: 'GITHUB' } },
  role: 'ASSISTANT',
} as never);
type Props = Parameters<typeof RepositoryAssignmentsTable>[0];

const row = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  status: 'CLOSED',
  assignment_id: 'asg-1',
  assignment: { title: 'Lab 1', grader_deadline: null, feedback_place: 'ISSUE' },
  grades: [],
  git_repo: { id: `gr-${id}`, name: `repo-${id}`, student: { name, login: name.toLowerCase() } },
  ...extra,
});

const ROWS = [
  row('sub-ada', 'Ada', { regrade: { id: 'req-1', status: 'IN_REVIEW' } }),
  row('sub-bob', 'Bob'),
];

/** The full detail the drawer fetches once opened — `/api/submission-panel/:class/:submissionId`. */
const detailPayload = (canMutate: boolean) => ({
  submission: {
    id: 'sub-ada',
    status: 'CLOSED',
    closed_at: '2026-12-01T00:00:00.000Z',
    provider_issue_number: null,
    is_late: false,
    is_late_override: false,
    num_late_hours: 0,
    extension_hours: 0,
    repo_name: 'repo-sub-ada',
    grades: [],
  },
  who: { kind: 'student', id: 's-ada', name: 'Ada', login: 'ada', avatar_url: null },
  assignment: {
    id: 'asg-1',
    title: 'Lab 1',
    weight: 10,
    is_extra_credit: false,
    submission_mode: 'REPO',
    feedback_place: 'ISSUE',
    student_deadline: null,
    module_title: null,
    instructions: null,
  },
  analytics: null,
  submitted_commit: null,
  autograding: null,
  feedback: null,
  regrade: {
    id: 'req-1',
    student_comment: 'Please take another look at part 2.',
    previous_grade: ['score-80'],
    created_at: '2026-12-01T00:00:00.000Z',
    status: 'IN_REVIEW',
    resolved_by: null,
    resolved_at: null,
    grader_comment: null,
  },
  canMutate,
});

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
  vi.unstubAllGlobals();
});

const stubFetch = (canMutate: boolean) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      expect(url).toBe('/api/submission-panel/cs52/sub-ada');
      return { ok: true, json: async () => detailPayload(canMutate) } as Response;
    })
  );
};

/** Flushes the drawer's `fetch(...).then(...).then(...)` chain. */
const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const render = async () => {
  const props = {
    allRepositoryAssignments: [],
    repositoryAssignments: ROWS,
    emojiMappings: { red: 50, green: 100 },
    latePenaltyPointsPerHour: 0,
    gradingProgress: [],
    assignmentHealth: [],
    taOpsRows: [],
    classGradeSummary: null,
    lateSubmissionsPercent: 0,
    lateRepoAssignments: 0,
    graderPool: [],
  } as unknown as Props;
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/assistant/cs52/grading']}>
        <RepositoryAssignmentsTable {...props} />
      </MemoryRouter>
    );
  });
};

const rowEl = (id: string) => container.querySelector(`tr[data-row-key="${id}"]`)!;
const regradeButton = (id: string) =>
  rowEl(id).querySelector<HTMLButtonElement>('[data-testid="regrade-requested-button"]');

describe('grading queue: an open regrade request', () => {
  it('shows the button only on the submission that has one', async () => {
    stubFetch(true);
    await render();
    expect(regradeButton('sub-ada')).not.toBeNull();
    expect(regradeButton('sub-bob')).toBeNull();
  });

  it('opens a drawer naming the assignment, with resolve controls, posting to the shared endpoint', async () => {
    stubFetch(true);
    await render();
    await act(async () => regradeButton('sub-ada')!.click());
    await flush();

    expect(document.body.textContent).toContain('Please take another look at part 2.');
    expect(document.body.textContent).toContain('Lab 1');
    // Submission summary: Repo, shown as a label/link pair.
    expect(document.body.textContent).toContain('Repo');
    expect(document.body.textContent).toContain('repo-sub-ada');
    const approve = document.querySelector<HTMLButtonElement>(
      '[data-testid="submission-panel-regrade-approve"]'
    );
    expect(approve).not.toBeNull();
    // The same shared Grade section the per-assignment page's drawer shows.
    expect(
      document.querySelector('[data-testid="submission-detail-grade-options"]')
    ).not.toBeNull();

    // Approve needs a new grade staged first (see RegradeRequestedButton's
    // own tests for the full save-then-resolve chain this kicks off).
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="emoji-grade-option-green"] button')!
        .click()
    );
    await act(async () => approve!.click());
    expect(fetchers.submit).toHaveBeenCalledWith(
      expect.objectContaining({ grade: 'green' }),
      expect.objectContaining({ action: '/api/gitRepoAssignment/cs52?action=addGrade' })
    );
  });
});

describe('grading queue: "Needs attention" and an open regrade request', () => {
  // Already graded, deadline far off: without the open regrade, ordinary
  // needsAttention would say false for both.
  const graded = (id: string, assignmentTitle: string) => ({
    id,
    status: 'CLOSED',
    assignment_id: `asg-${id}`,
    assignment: { title: assignmentTitle, grader_deadline: '2999-01-01', feedback_place: 'ISSUE' },
    grades: [{ id: `g-${id}`, emoji: 'score-80' }],
    git_repo: { id: `gr-${id}`, name: `repo-${id}`, student: { name: id, login: id } },
    regrade: { id: 'req-1', status: 'IN_REVIEW' },
  });
  const mine = graded('mine', 'My Assignment');
  const other = graded('other', 'Other Assignment');

  const renderBothLists = async () => {
    const props = {
      allRepositoryAssignments: [mine, other],
      repositoryAssignments: [mine],
      emojiMappings: {},
      latePenaltyPointsPerHour: 0,
      gradingProgress: [],
      assignmentHealth: [],
      taOpsRows: [],
      classGradeSummary: null,
      lateSubmissionsPercent: 0,
      lateRepoAssignments: 0,
      graderPool: [],
    } as unknown as Props;
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/assistant/cs52/grading']}>
          <RepositoryAssignmentsTable {...props} />
        </MemoryRouter>
      );
    });
  };

  it('shows an already-graded row with an open regrade, scoped to "My assigned only"', async () => {
    await renderBothLists();
    // ASSISTANT defaults to "My assigned only" on, and "Needs attention" is
    // the starting tab: only the assistant's own queue (repositoryAssignments).
    expect(container.querySelector('tr[data-row-key="mine"]')).not.toBeNull();
    expect(container.querySelector('tr[data-row-key="other"]')).toBeNull();
  });

  it('includes the rest of the classroom once "My assigned only" is turned off', async () => {
    await renderBothLists();
    const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    await act(async () => toggle.click());

    expect(container.querySelector('tr[data-row-key="mine"]')).not.toBeNull();
    expect(container.querySelector('tr[data-row-key="other"]')).not.toBeNull();
  });
});

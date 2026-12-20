// @vitest-environment jsdom
/**
 * The assignment page's table, MOUNTED: the "Regrade requested" button
 * beneath a row's grade.
 *
 *   - Shows only on a submission with an open regrade request.
 *   - Opens a drawer that fetches `/api/submission-panel/:class/:submissionId`
 *     and renders a light Submission summary (Repo, Issue, Feedback), the
 *     shared `RegradeBox`, and the shared Grade section — not the gradebook's
 *     fuller `SubmissionDetail`, whose header, autograding and full-editor
 *     Feedback section a grader doesn't need here (they already clicked the
 *     row that has all that).
 *   - Approve posts to the same `/api/operation?action=updateRegradeRequest`
 *     the gradebook's panel uses.
 *   - Read-only (no reply or resolve buttons) when the fetched detail's own
 *     `canMutate` is false — decided fresh by the gate, never a prop the
 *     table passes down.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchers = vi.hoisted(() => ({ submit: vi.fn() }));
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
vi.mock('~/hooks', async () => ({
  useDarkMode: () => ({ isDarkMode: false }),
  useGitWeb: (await import('~/hooks/useGitWeb')).useGitWeb,
  useUser: () => ({ user: { id: 'ta-9' } }),
  useGlobalFetcher: () => ({
    fetcher: { submit: fetchers.submit, state: 'idle' },
    notify: vi.fn(),
  }),
  useEvenColumnSpacing: (columns: unknown) => ({
    columns,
    scrollX: undefined,
    tableLayout: 'auto' as const,
    containerRef: { current: null },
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
useStore.setState({
  classroom: { slug: 'cs52', git_organization: { login: 'acme', provider: 'GITHUB' } },
} as never);
type Props = Parameters<typeof SubmissionsTable>[0];

const row = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `lab-${id}`,
  student_id: `s-${id}`,
  team_id: null,
  student: { name, login: name.toLowerCase() },
  submission: {
    id: `sub-${id}`,
    assignment_id: 'asg-1',
    status: 'CLOSED',
    grades: [],
    graders: [],
    assignment: { weight: 10 },
  },
  ...extra,
});

/** Ada has an open regrade request, Bob none. */
const ROWS = [
  row('ada', 'Ada', {
    submission: {
      ...row('ada', 'Ada').submission,
      regrade: { id: 'req-1', status: 'IN_REVIEW' },
    },
  }),
  row('bob', 'Bob'),
];

/** The full detail the drawer fetches once opened — `/api/submission-panel/:class/:submissionId`. */
const detailPayload = (canMutate: boolean) => ({
  submission: {
    id: 'sub-ada',
    status: 'CLOSED',
    closed_at: '2026-12-01T00:00:00.000Z',
    provider_issue_number: 998,
    is_late: false,
    is_late_override: false,
    num_late_hours: 0,
    extension_hours: 0,
    repo_name: 'lab-ada',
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

const render = async () => {
  const props = {
    repositoryType: 'INDIVIDUAL',
    assignment: { id: 'asg-1', title: 'Lab 1', type: 'REPO', feedback_place: 'ISSUE' },
    repos: ROWS,
    assistants: [],
    emojiMappings: { red: 50, green: 100 },
    org: 'acme',
    canManageGraders: false,
    canDeleteSubmissions: false,
    total: ROWS.length,
  } as unknown as Props;
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/admin/cs52/assignments/a-1']}>
        <SubmissionsTable {...props} />
      </MemoryRouter>
    );
  });
};

const rowEl = (id: string) => container.querySelector(`tr[data-row-key="${id}"]`)!;
const regradeButton = (id: string) =>
  rowEl(id).querySelector<HTMLButtonElement>('[data-testid="regrade-requested-button"]');

/** Flushes the drawer's `fetch(...).then(...).then(...)` chain. */
const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('the Grade cell: an open regrade request', () => {
  it('shows the button only on the submission that has one', async () => {
    stubFetch(true);
    await render();
    expect(regradeButton('ada')).not.toBeNull();
    expect(regradeButton('bob')).toBeNull();
  });

  it('opens a drawer with the Submission summary, the request and resolve controls, and Grade', async () => {
    stubFetch(true);
    await render();
    await act(async () => regradeButton('ada')!.click());
    await flush();

    // Submission summary: Repo and Issue, each a label/link pair.
    expect(document.body.textContent).toContain('Repo');
    expect(document.body.textContent).toContain('lab-ada');
    expect(document.body.textContent).toContain('998');

    expect(document.body.textContent).toContain('Please take another look at part 2.');
    const approve = document.querySelector<HTMLButtonElement>(
      '[data-testid="submission-panel-regrade-approve"]'
    );
    expect(approve).not.toBeNull();
    // The same Grade section the gradebook's panel shows beneath the comment.
    expect(document.body.textContent).toContain('Grade');
    expect(
      document.querySelector('[data-testid="submission-detail-grade-options"]')
    ).not.toBeNull();

    // Approve needs a new grade staged (see gradeCellRegrade's own
    // RegradeRequestedButton tests for the full save-then-resolve chain this
    // kicks off): pick one first.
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

  it('shows no reply or resolve controls when the fetched detail says the viewer may not resolve', async () => {
    stubFetch(false);
    await render();
    await act(async () => regradeButton('ada')!.click());
    await flush();

    expect(document.body.textContent).toContain('Please take another look at part 2.');
    expect(document.querySelector('[data-testid="submission-panel-regrade-approve"]')).toBeNull();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('names the issue as where feedback is, not a second link, when feedback goes on the issue', async () => {
    stubFetch(true);
    await render();
    await act(async () => regradeButton('ada')!.click());
    await flush();

    expect(document.querySelector('[data-testid="issue-feedback-link"]')).toBeNull();
    expect(document.body.textContent).toContain('On the issue');
  });

  it('shows the in-app feedback text in ink in its own Feedback section', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          ...detailPayload(false),
          assignment: { ...detailPayload(false).assignment, feedback_place: 'IN_APP' },
          feedback: {
            text: 'Nice work on the recursion.',
            authorName: 'TA',
            updatedAt: '2026-12-01T00:00:00.000Z',
            isOwnSubmission: false,
            withheld: false,
          },
        }),
      })) as unknown as typeof fetch
    );
    await render();
    await act(async () => regradeButton('ada')!.click());
    await flush();

    expect(document.body.textContent).toContain('Feedback');
    const feedbackText = Array.from(document.querySelectorAll('span')).find(
      el => el.textContent === 'Nice work on the recursion.'
    );
    expect(feedbackText).not.toBeUndefined();
    expect(feedbackText?.className).toContain('text-ink-1');
  });

  it('shows "No feedback yet" in the same spot when in-app feedback has no text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          ...detailPayload(false),
          assignment: { ...detailPayload(false).assignment, feedback_place: 'IN_APP' },
          feedback: null,
        }),
      })) as unknown as typeof fetch
    );
    await render();
    await act(async () => regradeButton('ada')!.click());
    await flush();

    expect(document.body.textContent).toContain('No feedback yet');
  });
});

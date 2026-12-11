// @vitest-environment jsdom
/**
 * The gradebook submission panel's Feedback section, MOUNTED (the panel is an
 * antd Drawer, rendered into document.body):
 *
 *   - In Classmoji: the editor where the viewer can write; the text
 *     read-only where they cannot (a read-only classroom, or viewing as
 *     someone); the own-submission line, with no editor, on their own.
 *   - On the issue: "Issue #N comments", linking to the issue.
 *   - On the pull request (not offered yet): no section.
 *   - Moving to another submission with a draft still in the field: the
 *     draft is saved to the submission it was typed on, never the next one.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchers = vi.hoisted(() => ({ submit: vi.fn() }));
vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useFetcher: () => ({ submit: fetchers.submit, state: 'idle', data: undefined }),
}));
vi.mock('@classmoji/ui-components', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/ui-components')>();
  return {
    ...actual,
    useCallout: () => ({ show: vi.fn(), update: vi.fn(), dismiss: vi.fn() }),
  };
});
vi.mock('~/hooks', async () => ({
  useDarkMode: () => ({ isDarkMode: false }),
  useGitWeb: (await import('~/hooks/useGitWeb')).useGitWeb,
  useGlobalFetcher: () => ({ fetcher: { submit: vi.fn(), state: 'idle' }, notify: vi.fn() }),
  useUser: () => ({ user: { id: 'ta-9' } }),
}));
vi.mock('~/components/features/grading/EmojiGradeOptions', () => ({ default: () => null }));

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

const { default: SubmissionPanel } = await import('../SubmissionPanel');
const { default: useStore } = await import('~/store');
useStore.setState({
  classroom: { slug: 'cs52', git_organization: { login: 'acme', provider: 'GITHUB' } },
} as never);
type Data = Parameters<typeof SubmissionPanel>[0]['data'];

const view = (overrides: Record<string, unknown> = {}) => ({
  text: 'Clear tests.',
  authorName: 'TA Nine',
  updatedAt: '2026-12-02T15:30:00.000Z',
  isOwnSubmission: false,
  withheld: false,
  ...overrides,
});

const data = (overrides: {
  submissionId?: string;
  place?: string;
  feedback?: unknown;
  canMutate?: boolean;
  viewingAs?: boolean;
  mode?: string;
}) =>
  ({
    submission: {
      id: overrides.submissionId ?? 'sub-1',
      status: 'CLOSED',
      closed_at: null,
      provider_issue_number: 7,
      is_late: false,
      is_late_override: false,
      num_late_hours: 0,
      extension_hours: 0,
      repo_name: 'lab-ada',
      student_id: 'ada',
      team_id: null,
      grades: [],
      graders: [],
    },
    who: { kind: 'student', id: 'ada', name: 'Ada', login: 'ada', avatar_url: null },
    assignment: {
      id: 'asg-1',
      title: 'Lab 1',
      weight: 10,
      is_extra_credit: false,
      submission_mode: overrides.mode ?? 'REPO',
      feedback_place: overrides.place ?? 'IN_APP',
      student_deadline: null,
      module_title: null,
      instructions: null,
    },
    analytics: null,
    submitted_commit: null,
    autograding: null,
    open_regrade: null,
    feedback: overrides.feedback === undefined ? view() : overrides.feedback,
    canMutate: overrides.canMutate ?? true,
    viewingAs: overrides.viewingAs ?? false,
  }) as unknown as Data;

const CONTEXT = {
  walk: [],
  emojiMappings: {},
  gradesHref: '/admin/cs52/grades',
  panelHref: (id: string) => `/admin/cs52/grades/submissions/${id}`,
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  fetchers.submit.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

const render = async (panel: Data) => {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/admin/cs52/grades/submissions/sub-1']}>
        <SubmissionPanel data={panel} context={CONTEXT} />
      </MemoryRouter>
    );
  });
};

/** The Feedback section, by its heading. */
const section = () =>
  [...document.querySelectorAll('section')].find(
    el => el.querySelector('h3')?.textContent === 'Feedback'
  ) ?? null;

describe('submission panel: the Feedback section', () => {
  it('In Classmoji, writable: the editor with the stored text', async () => {
    await render(data({}));
    const textarea = section()!.querySelector('textarea')!;
    expect(textarea.value).toBe('Clear tests.');
    expect(section()!.textContent).toContain('Students see this once grades are released.');
  });

  it.each([
    ['a read-only classroom', { canMutate: false }],
    ['viewing as someone', { viewingAs: true }],
  ])('In Classmoji, %s: the text read-only', async (_, flags) => {
    await render(data(flags));
    expect(section()!.querySelector('textarea')).toBeNull();
    expect(section()!.textContent).toContain('Clear tests.');
  });

  it("the viewer's own unreleased submission: the line, no editor, no text", async () => {
    await render(
      data({
        feedback: view({
          text: null,
          authorName: null,
          updatedAt: null,
          isOwnSubmission: true,
          withheld: true,
        }),
      })
    );
    expect(section()!.querySelector('textarea')).toBeNull();
    expect(section()!.textContent).toContain('You can’t write feedback on your own submission.');
  });

  it("the viewer's own released submission: its text read-only, and the line", async () => {
    await render(data({ feedback: view({ isOwnSubmission: true }) }));
    expect(section()!.querySelector('textarea')).toBeNull();
    expect(section()!.textContent).toContain('Clear tests.');
    expect(section()!.textContent).toContain('You can’t write feedback on your own submission.');
  });

  it('on the issue: "Issue #N comments", linking to the issue', async () => {
    await render(data({ place: 'ISSUE', mode: 'ISSUE', feedback: null }));
    const link = section()!.querySelector('[data-testid="issue-feedback-link"] a')!;
    expect(link.textContent).toBe('Issue #7 comments');
    expect(link.getAttribute('href')).toBe('https://github.com/acme/lab-ada/issues/7');
    expect(section()!.querySelector('textarea')).toBeNull();
  });

  it('on the pull request: no section', async () => {
    await render(data({ place: 'PULL_REQUEST', feedback: null }));
    expect(document.querySelector('[data-testid="submission-panel"]')).not.toBeNull();
    expect(section()).toBeNull();
  });

  // Previous / Next and browser Back between two panels keep the route and
  // change only the submission. Both start with no text, so nothing but the
  // remount (the panel body is keyed by the submission) clears the field.
  it('moving to another submission saves the draft to the one it was typed on', async () => {
    const empty = view({ text: null, authorName: null, updatedAt: null });
    await render(data({ submissionId: 'sub-1', feedback: empty }));
    const textarea = section()!.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'Tests pass. Rename the helpers.'
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(fetchers.submit).not.toHaveBeenCalled();

    await render(data({ submissionId: 'sub-2', feedback: empty }));

    expect(fetchers.submit).toHaveBeenCalledExactlyOnceWith(
      { gitRepoAssignmentId: 'sub-1', feedback: 'Tests pass. Rename the helpers.' },
      expect.anything()
    );
    expect(section()!.querySelector('textarea')!.value).toBe('');
  });
});

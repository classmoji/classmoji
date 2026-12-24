// @vitest-environment jsdom
/**
 * The gradebook submission panel's open-regrade box: read-only there, even
 * where the viewer can mutate everything else — a regrade is resolved from
 * the per-assignment grading page, the grading queue, or the Regrade/Resubmit
 * Requests tab, not from the gradebook too.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useFetcher: () => ({ submit: vi.fn(), state: 'idle', data: undefined }),
}));
vi.mock('@classmoji/ui-components', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/ui-components')>();
  return { ...actual, useCallout: () => ({ show: vi.fn(), update: vi.fn(), dismiss: vi.fn() }) };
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

const data = (canMutate: boolean) =>
  ({
    submission: {
      id: 'sub-1',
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
      grades: [
        { id: 'g-1', emoji: 'score-80', grader_id: 'ta-9', grader: { id: 'ta-9', name: 'TA' } },
      ],
      graders: [],
    },
    who: { kind: 'student', id: 'ada', name: 'Ada', login: 'ada', avatar_url: null },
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
    regrade: {
      id: 'req-1',
      student_comment: 'Please take another look.',
      previous_grade: ['score-70'],
      created_at: new Date('2026-12-01T00:00:00.000Z'),
      status: 'IN_REVIEW',
      resolved_by: null,
      resolved_at: null,
      grader_comment: null,
    },
    feedback: null,
    canMutate,
    viewingAs: false,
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

describe('submission panel: an open regrade request is read-only', () => {
  it.each([
    ['a classroom that takes changes', true],
    ['a read-only classroom', false],
  ])('shows the comment but no reply or resolve controls, in %s', async (_, canMutate) => {
    await render(data(canMutate));

    expect(document.body.textContent).toContain('Please take another look.');
    expect(document.querySelector('[data-testid="submission-panel-regrade-reply"]')).toBeNull();
    expect(document.querySelector('[data-testid="submission-panel-regrade-approve"]')).toBeNull();
    expect(document.querySelector('[data-testid="submission-panel-regrade-deny"]')).toBeNull();
  });
});

/**
 * The regrade/resubmit requests table with quiz requests in it. Rendered on
 * the server.
 *
 *   - A quiz row (no `git_repo_assignment`) renders without crashing: the
 *     Assignments table's own type icon, titled for screen readers (a repo
 *     row gets its folder icon, titled "Repo"), "<quiz name> · Attempt N",
 *     the previous grade's emoji, the new one
 *     once resolved, View (the attempt drawer under the viewer's prefix) and,
 *     for staff on an open request, Resolve, with no Grade picker.
 *   - The student variant shows a My Comment icon when they left one and a
 *     Grader Reply icon when the grader left one (NoteButton, same component
 *     as the Extension Tokens log's own Note column — icon-only, nothing
 *     without one), and the "Request regrade/resubmit" button; no Resolve.
 *   - A repo row keeps its title, picker and Resolve.
 *   - A resolved quiz row reads Approved / Denied with "Score adjusted A → B"
 *     or "Score kept A", B the resolution's own grade (`resolvedEmoji`), not
 *     the attempt's grade now.
 *   - A read-only classroom (`canResolve` false) shows no Resolve or picker.
 *
 * `?resolve=<id>` and the keyboard on Resolve need effects and events:
 * RegradeRequestsTable.interactive.test.tsx (jsdom).
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegradeRequestRowData } from '~/components/features/regrade/types';

const role = vi.hoisted(() => ({ current: 'ASSISTANT' }));

vi.mock('~/hooks', async importOriginal => {
  const actual = await importOriginal<typeof import('~/hooks')>();
  return {
    ...actual,
    useRole: () => ({ role: role.current }),
    useGlobalFetcher: () => ({ fetcher: { submit: vi.fn() }, notify: vi.fn() }),
  };
});
vi.mock('~/components/ui/display/Emoji', () => ({
  default: ({ emoji }: { emoji: string }) => <span data-emoji={emoji} />,
}));
vi.mock('~/components/features/grading/EmojiGrader', () => ({
  default: () => <span data-testid="emoji-grade-trigger">Grade</span>,
}));
vi.mock('~/components/features/profile/UserThumbnailView', () => ({
  default: ({ user }: { user: { name: string | null } }) => <span>{user.name}</span>,
}));
// The shared drawer's own internals (fetch, staging, Approve/Deny) are
// RegradeRequestedButton.test.tsx's job; here only the wiring matters —
// which submission it opens on, and that the caller's own trigger (now a
// RowActionButton in Actions, not the Grade cell's caption) still renders.
vi.mock('~/components/features/grading/RegradeRequestedButton', () => ({
  default: ({
    submissionId,
    open,
    name,
    trigger,
  }: {
    submissionId: string;
    open: boolean;
    name: string;
    trigger: (open: () => void) => React.ReactNode;
  }) => (
    <span
      data-testid="regrade-requested-button-stub"
      data-submission-id={submissionId}
      data-open={open}
      data-name={name}
    >
      {trigger(() => {})}
    </span>
  ),
}));
vi.mock('@classmoji/ui-components', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/ui-components')>()),
  useCallout: () => ({ show: vi.fn() }),
}));

// Whether the class's students need no git account (it has no repositories).
const noRepos = vi.hoisted(() => ({ current: false }));
vi.mock('@classmoji/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/utils')>()),
  studentsWithoutGit: () => noRepos.current,
}));

const { default: RegradeRequestsTable } = await import('../RegradeRequestsTable');

const student = {
  name: 'Sam Chen',
  login: 'samchen',
  image: null,
  _count: { regrade_requests: 2 },
};

const quizRow = (over: Partial<RegradeRequestRowData> = {}): RegradeRequestRowData => ({
  id: 'req-quiz-open',
  status: 'IN_REVIEW',
  student_id: 'student-1',
  student,
  git_repo_assignment: null,
  quiz: {
    attemptId: 'att-1',
    attemptNumber: 2,
    quizId: 'quiz-1',
    quizName: 'Recursion check-in',
    originalEmoji: 'score-60',
    effectiveEmoji: 'score-60',
    adjusted: false,
    resolvedEmoji: null,
    lateHours: 0,
    countedEmoji: 'score-60',
  },
  previous_grade: ['score-60'],
  student_comment: 'Question 2: the recursive case returns the sum.',
  grader_comment: null,
  created_at: '2026-10-13T10:00:00.000Z',
  updated_at: '2026-10-13T10:00:00.000Z',
  ...over,
});

const resolvedQuizRow = () =>
  quizRow({
    id: 'req-quiz-done',
    status: 'APPROVED',
    quiz: {
      ...quizRow().quiz!,
      attemptNumber: 1,
      effectiveEmoji: 'score-90',
      resolvedEmoji: 'score-90',
      adjusted: true,
    },
    grader_comment: 'Q3 now has full credit.',
    resolved_by_name: 'Jordan Lee',
    resolved_at: '2026-10-14T10:00:00.000Z',
    updated_at: '2026-10-16T10:00:00.000Z',
  });

const repoRow = (): RegradeRequestRowData => ({
  id: 'req-repo',
  status: 'IN_REVIEW',
  student_id: 'student-2',
  student: { ...student, name: 'Maya Johnson', login: 'mayaj' },
  git_repo_assignment: {
    id: 'gra-1',
    assignment: { title: 'Linked lists' },
    git_repo: { name: 'linked-lists-mayaj' },
    grades: [{ id: 'g-1', emoji: 'score-60' }],
  },
  quiz: null,
  previous_grade: ['score-60'],
  student_comment: 'Pushed the fix for remove().',
  grader_comment: null,
  created_at: '2026-10-12T10:00:00.000Z',
  updated_at: '2026-10-12T10:00:00.000Z',
});

// A data router: the resolve modal posts through `useFetcher`.
// 'all' by default: most of this file's tests assert on a mix of open and
// resolved rows regardless of which status tab happens to be selected first
// — the default-filter tests below pass their own override to exercise that
// specifically.
const render = (
  requests: RegradeRequestRowData[],
  path: string,
  canResolve = true,
  initialStatusFilter: 'in_review' | 'resolved' | 'all' = 'all'
) =>
  renderToStaticMarkup(
    <RouterProvider
      router={createMemoryRouter(
        [
          {
            path: '/:prefix/:class/regrade-requests',
            element: (
              <RegradeRequestsTable
                requests={requests}
                emojiMappings={{ 'score-90': 90, 'score-60': 60, 'score-0': 0 }}
                canResolve={canResolve}
                initialStatusFilter={initialStatusFilter}
              />
            ),
          },
        ],
        { initialEntries: [path] }
      )}
    />
  );

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

describe('RegradeRequestsTable, a student with no requests', () => {
  beforeEach(() => {
    role.current = 'STUDENT';
  });
  afterEach(() => {
    noRepos.current = false;
  });

  it('points to the button where there is one', () => {
    const flat = text(render([], '/student/cs1/regrade-requests'));
    expect(flat).toContain('Request regrade/resubmit');
    expect(flat).toContain('Submit your first request to get started.');
  });

  it('points to the attempt page and comments in a class without repositories', () => {
    noRepos.current = true;
    const flat = text(render([], '/student/cs1/regrade-requests'));
    expect(flat).not.toContain('Request regrade/resubmit');
    expect(flat).not.toContain('Submit your first request');
    expect(flat).toContain('open your attempt and request a regrade there');
    expect(flat).toContain('leave a comment on your submission');
  });
});

describe('RegradeRequestsTable, staff', () => {
  beforeEach(() => {
    role.current = 'ASSISTANT';
  });

  it('renders a quiz row (no repo submission) without crashing', () => {
    const html = render(
      [quizRow(), resolvedQuizRow(), repoRow()],
      '/assistant/cs1/regrade-requests'
    );
    const flat = text(html);

    expect(flat).toContain('Regrade/Resubmit Requests');
    // What each request is on: the Assignments table's own type icon
    // (ASSIGNMENT_TYPE_META), not a chip, each with an accessible <title>.
    expect(html.match(/tabler-icon-help-circle/g)?.length).toBe(2);
    expect(html.match(/tabler-icon-folder/g)?.length).toBe(1);
    expect(html.match(/<title>Quiz<\/title>/g)?.length).toBe(2);
    expect(html.match(/<title>Repo<\/title>/g)?.length).toBe(1);
    expect(flat).toContain('Recursion check-in · Attempt 2');
    expect(flat).toContain('Recursion check-in · Attempt 1');
    // The attempt drawer under the viewer's own prefix.
    expect(html).toContain('href="/assistant/cs1/quizzes/quiz-1/attempt/att-1"');
    // score-60 is the resolved quiz row's own previous grade and the repo
    // row's current (open-regrade) grade; score-90 is its resolved one —
    // staff get no standalone "Previous Grade" column (that's student-only
    // now), so both come from elsewhere: QuizRemedy's "Score adjusted A → B"
    // under Status, and the repo row's own Grade cell.
    expect(html).toContain('data-emoji="score-60"');
    expect(html).toContain('data-emoji="score-90"');
    expect(flat).toContain('Score adjusted');
    // The table prints no grade number of its own: every grade goes through
    // Emoji (mocked here to text-free markers), though the scale it was handed
    // carries the numbers. A score-N badge's own label is Emoji's business.
    expect(flat).not.toMatch(/\d+\s*%|(^|\s)(0|60|90)(\s|$)/);
    expect(html.match(/data-emoji="score-(60|90)"/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('offers Resolve on an open quiz request only, and no Grade picker on quiz rows', () => {
    const open = render([quizRow()], '/teacher/cs1/regrade-requests');
    expect(open.match(/data-testid="regrade-quiz-resolve"/g)?.length).toBe(1);
    expect(open).not.toContain('emoji-grade-trigger');
    expect(open).toContain('href="/teacher/cs1/quizzes/quiz-1/attempt/att-1"');

    const done = render([resolvedQuizRow()], '/teacher/cs1/regrade-requests');
    expect(done).not.toContain('regrade-quiz-resolve');
  });

  it("reads a resolved quiz row with the resolution's own grade", () => {
    // Adjusted to 👀-90 at resolution; adjusted again afterwards directly.
    const approved = quizRow({
      id: 'req-approved',
      status: 'APPROVED',
      quiz: { ...quizRow().quiz!, effectiveEmoji: 'score-0', resolvedEmoji: 'score-90' },
    });
    const html = render([approved], '/admin/cs1/regrade-requests');
    expect(text(html)).toContain('Approved');
    expect(text(html)).toContain('Score adjusted');
    expect(html).toContain('data-emoji="score-90"');
    expect(html).not.toContain('data-emoji="score-0"');

    const denied = quizRow({
      id: 'req-denied',
      status: 'DENIED',
      quiz: { ...quizRow().quiz!, resolvedEmoji: 'score-60' },
    });
    const kept = text(render([denied], '/admin/cs1/regrade-requests'));
    expect(kept).toContain('Denied');
    expect(kept).toContain('Score kept');
  });

  it('shows no Resolve or picker in a read-only classroom', () => {
    const html = render([quizRow(), repoRow()], '/admin/cs1/regrade-requests', false);
    expect(html).not.toContain('regrade-quiz-resolve');
    expect(html).not.toContain('regrade-repo-resolve');
    expect(html).not.toContain('emoji-grade-trigger');
  });

  it('keeps the repo row: its title, the Grade cell and Resolve', () => {
    const html = render([repoRow()], '/admin/cs1/regrade-requests');
    const flat = text(html);

    expect(flat).toContain('Linked lists');
    // Already graded, with an open regrade request (this row IS one): the
    // open-regrade grading gate's own tooltip shows in place of an editable
    // picker (SubmissionGradeCell → GradeBadges → EmojisDisplay).
    expect(html).toContain('emoji-grade-open-regrade-tooltip');
    expect(flat).toContain('Resolve');
    expect(html).not.toContain('regrade-quiz-view');
    // The Resolve action opens the exact same shared drawer as the other
    // two surfaces (RegradeRequestedButton), not a one-click immediate
    // approve: the stub records what it was wired with.
    expect(html).toContain('data-submission-id="gra-1"');
    expect(html).toContain('data-open="true"');
    expect(html).toContain('data-name="Maya Johnson"');
    // A gavel, not a checkmark, and no longer accent green.
    expect(html).toContain('tabler-icon-gavel');
    expect(html).not.toContain('tabler-icon-check');
    expect(html).not.toContain('text-green-600');
  });

  it('shows Grade, not New Grade, and drops Feedback/My Comment/Grader Reply for staff', () => {
    const html = render([repoRow()], '/admin/cs1/regrade-requests');
    expect(html).toContain('>Grade<');
    expect(html).not.toContain('New Grade');
    expect(html).not.toContain('My Comment');
    expect(html).not.toContain('Grader Reply');
    expect(html).not.toContain('Feedback');
  });

  it('the In Review filter hides an already-resolved row', () => {
    const html = render(
      [repoRow(), { ...repoRow(), id: 'req-repo-done', status: 'APPROVED' }],
      '/admin/cs1/regrade-requests',
      true,
      'in_review'
    );
    expect(html.match(/data-submission-id="gra-1"/g)?.length).toBe(1);
    expect(html).toContain('In Review');
    expect(html).toContain('Resolved');
  });

  it('a filter with no matches shows one line, not a second "pick another filter" subtitle', () => {
    const html = render([repoRow()], '/admin/cs1/regrade-requests', true, 'resolved');
    const flat = text(html);
    expect(flat).toContain('Nothing matches this filter.');
    expect(flat).not.toContain('Pick another filter');
  });

  it('defaults to In Review when no filter is given at all', () => {
    const html = renderToStaticMarkup(
      <RouterProvider
        router={createMemoryRouter(
          [
            {
              path: '/:prefix/:class/regrade-requests',
              element: (
                <RegradeRequestsTable
                  requests={[repoRow(), { ...repoRow(), id: 'req-repo-done', status: 'APPROVED' }]}
                  emojiMappings={{ 'score-90': 90, 'score-60': 60, 'score-0': 0 }}
                />
              ),
            },
          ],
          { initialEntries: ['/admin/cs1/regrade-requests'] }
        )}
      />
    );
    expect(html.match(/data-submission-id="gra-1"/g)?.length).toBe(1);
  });

  it('shows View, not Resolve, once a repo request is already resolved', () => {
    const resolved = { ...repoRow(), status: 'APPROVED' as const };
    const html = render([resolved], '/admin/cs1/regrade-requests', true, 'all');
    const flat = text(html);

    expect(flat).toContain('View');
    // Not the "Resolve" action label — the Status column's own "Resolved"
    // pill is expected and unrelated.
    expect(flat).not.toMatch(/Resolve(?!d)/);
    expect(html).not.toContain('data-testid="regrade-repo-resolve"');
    expect(html).toContain('data-testid="regrade-repo-view"');
    expect(html).toContain('tabler-icon-eye');
    expect(html).not.toContain('tabler-icon-gavel');
    // Reopens the same shared drawer, read-only (open=false for a resolved request).
    expect(html).toContain('data-submission-id="gra-1"');
    expect(html).toContain('data-open="false"');
  });

  it('shows the editable grader on an ungraded repo row', () => {
    const html = render(
      [{ ...repoRow(), git_repo_assignment: { ...repoRow().git_repo_assignment!, grades: [] } }],
      '/admin/cs1/regrade-requests'
    );
    expect(html).toContain('emoji-grade-trigger');
    expect(html).not.toContain('emoji-grade-open-regrade-tooltip');
  });
});

describe('RegradeRequestsTable, student', () => {
  beforeEach(() => {
    role.current = 'STUDENT';
  });

  it('shows a Grader Reply icon and the request button, no Resolve', () => {
    const html = render([quizRow(), resolvedQuizRow(), repoRow()], '/student/cs1/regrade-requests');
    const flat = text(html);

    expect(flat).toContain('Request regrade/resubmit');
    expect(flat).toContain('Recursion check-in · Attempt 1');
    expect(html).toContain('href="/student/cs1/quizzes/quiz-1/attempt/att-1"');
    // My Comment: all three rows have their own student_comment. Grader
    // Reply: only the resolved quiz row (Q3 now has full credit.) has one —
    // the other two rows' cells render nothing (NoteButton's own
    // click-to-read behavior is RegradeRequestsTable.interactive.test.tsx's).
    expect(html.match(/data-testid="regrade-my-comment-note"/g)?.length).toBe(3);
    expect(html.match(/data-testid="regrade-grader-reply-note"/g)?.length).toBe(1);
    expect(html).not.toContain('regrade-quiz-resolve');
    expect(html).not.toContain('emoji-grade-trigger');
    // No staff columns.
    expect(flat).not.toContain('Sam Chen');
  });

  it('links a repo request nowhere, so a learner with no git account meets no git link', () => {
    expect(render([repoRow()], '/student/cs1/regrade-requests')).not.toContain('href=');
  });

  it('shows a Grader Reply icon on a resolved repo request too', () => {
    const html = render(
      [
        { ...repoRow(), status: 'DENIED', grader_comment: '' },
        {
          ...repoRow(),
          id: 'req-repo-denied-with-reply',
          status: 'DENIED',
          grader_comment: 'The deadline was firm.',
          resolved_by_name: 'Ari Patel',
          resolved_at: '2026-10-15T10:00:00.000Z',
        },
      ],
      '/student/cs1/regrade-requests'
    );
    expect(html.match(/data-testid="regrade-grader-reply-note"/g)?.length).toBe(1);
  });

  it('shows the prior grade and amber arrow for an approved repo request, like a submissions table', () => {
    const approved = {
      ...repoRow(),
      status: 'APPROVED' as const,
      previous_grade: ['score-60'],
      git_repo_assignment: {
        ...repoRow().git_repo_assignment!,
        grades: [{ id: 'g-2', emoji: 'score-90' }],
      },
    };
    const html = render([approved], '/student/cs1/regrade-requests');
    // The prior grade (dimmed), the amber arrow, then the new one — the same
    // RegradeAdjustedGrade treatment SubmissionGradeCell gives staff, now on
    // the student's own read-only badges too.
    expect(html).toContain('data-emoji="score-60"');
    expect(html).toContain('data-emoji="score-90"');
    expect(html).toContain('text-amber-ink');

    // An unchanged or still-open request shows no arrow.
    const unchanged = {
      ...repoRow(),
      status: 'APPROVED' as const,
      previous_grade: ['score-60'],
    };
    expect(render([unchanged], '/student/cs1/regrade-requests')).not.toContain('text-amber-ink');
    expect(render([repoRow()], '/student/cs1/regrade-requests')).not.toContain('text-amber-ink');
  });

  it('still shows the Grader Reply icon on a request resolved before the resolver was recorded', () => {
    const html = render(
      [
        {
          ...resolvedQuizRow(),
          resolved_by_name: null,
          resolved_at: null,
        },
      ],
      '/student/cs1/regrade-requests'
    );
    // Who resolved it and when (resolved_by_name/resolved_at, both null
    // here) never gated the reply icon — NoteButton reads only
    // grader_comment.
    expect(html).toContain('data-testid="regrade-grader-reply-note"');
  });
});

/**
 * What the Assignments page's table renders for each kind of row. A REPO row
 * must keep every field the repo-only table had (the repo link is the only way
 * a student reaches their repo), keyed for regrades on the GitRepoAssignment
 * id; QUIZ and FORM rows carry their own status, score and link. REPO and
 * QUIZ rows share the late pill, the note under the date and Extend, which
 * the row's `extend` target decides (studentCoursework). Rendered on the
 * server, Current tab first.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import type { CourseworkMaterial } from '~/components/features/assignments/CourseworkMaterials';

const popover = vi.hoisted(() => vi.fn());
vi.mock('~/components/features/TokenExtensionPopover', () => ({
  default: (props: {
    target: { kind: 'REPO'; gitRepoAssignmentId: string } | { kind: 'QUIZ'; assignmentId: string };
  }) => {
    popover(props);
    const id =
      props.target.kind === 'REPO' ? props.target.gitRepoAssignmentId : props.target.assignmentId;
    return <span data-extend-for={id} />;
  },
}));
vi.mock('~/components/ui/display/Emoji', () => ({
  default: ({ emoji }: { emoji: string }) => <span data-emoji={emoji} />,
}));
vi.mock('~/components/features/analytics', () => ({
  CommitCount: ({ snapshot }: { snapshot: { total_commits: number } }) => (
    <span data-commits={snapshot.total_commits} />
  ),
}));

const { default: AssignmentsTabsCard } = await import('../AssignmentsTabsCard');
type AssignmentRow = import('../AssignmentsTabsCard').AssignmentRow;

const base = {
  module: { id: 'm1', title: 'Week 1' },
  isExtraCredit: false,
  tracked: true,
  scoredAt: null,
  attemptsUsed: null,
  maxAttempts: null,
  deadline: '2099-01-01T12:00:00.000Z',
  numLateHours: 0,
  isLateOverride: false,
  tokensPerHour: 0,
  extensionHours: 0,
  submittedAt: null,
  missing: false,
  suggestedExtensionHours: 0,
  extend: null,
  materials: [] as CourseworkMaterial[],
} as const;

const REPO_LATE: AssignmentRow = {
  ...base,
  assignmentId: 'a-repo',
  type: 'REPO',
  title: 'Lab 1',
  status: 'NOT_SUBMITTED',
  done: false,
  href: 'https://github.com/org/lab-ada/issues/3',
  external: true,
  action: { kind: 'OPEN', href: 'https://github.com/org/lab-ada/issues/3' },
  deadline: '2020-01-01T12:00:00.000Z',
  numLateHours: 5,
  suggestedExtensionHours: 5,
  tokensPerHour: 2,
  extend: { kind: 'REPO', gitRepoAssignmentId: 'gra-1' },
  repo: {
    gitRepoAssignmentId: 'gra-1',
    repositoryTitle: 'lab-ada',
    repoUrl: 'https://github.com/org/lab-ada',
    commitCount: 9,
    issueUrl: 'https://github.com/org/lab-ada/issues/3',
    moduleType: 'GROUP',
    gradesReleased: false,
    grades: [],
    graders: [{ id: 'g1', name: 'Grace' }],
    gradersSummary: 'Grace',
    submissionMode: 'ISSUE',
    closedAt: null,
    feedback: null,
  },
};

const QUIZ_OPEN: AssignmentRow = {
  ...base,
  assignmentId: 'a-quiz',
  type: 'QUIZ',
  title: 'Recursion quiz',
  status: 'NOT_STARTED',
  done: false,
  attemptsUsed: 0,
  maxAttempts: 2,
  href: '/student/intro-101/quizzes?quiz=q1',
  external: false,
  action: { kind: 'START_QUIZ', quizId: 'q1' },
};

const FORM_PUBLIC: AssignmentRow = {
  ...base,
  assignmentId: 'a-form',
  type: 'FORM',
  title: 'Team sign-up',
  status: null,
  tracked: false,
  done: false,
  isExtraCredit: true,
  href: 'https://pages.test/intro-101/forms/signup',
  external: true,
  action: null,
};

const render = (rows: AssignmentRow[], initialTab?: 'current' | 'completed' | 'all') =>
  renderToStaticMarkup(
    <MemoryRouter initialEntries={['/student/intro-101/assignments']}>
      <Routes>
        <Route
          path="/student/:class/assignments"
          element={<AssignmentsTabsCard rows={rows} balance={10} initialTab={initialTab} />}
        />
      </Routes>
    </MemoryRouter>
  );

describe('AssignmentsTabsCard', () => {
  it('keeps every field of a repo row, keyed on the submission id', () => {
    const html = render([REPO_LATE]);

    expect(html).toContain('>REPO<');
    expect(html).toContain('href="https://github.com/org/lab-ada/issues/3"');
    expect(html).toContain('href="https://github.com/org/lab-ada"');
    expect(html).toContain('lab-ada');
    expect(html).toContain('data-commits="9"');
    expect(html).toContain('Group');
    expect(html).toContain('Grace');
    expect(html).toContain('Not submitted');
    expect(html).toContain('5h late');
    expect(html).toContain('overdue');
    expect(html).toContain('data-extend-for="gra-1"');
  });

  describe('Extend: offered where the row names a target', () => {
    it('offers it on a repo row, with its late hours and price', () => {
      popover.mockClear();
      const html = render([REPO_LATE]);
      expect(html).toContain('data-extend-for="gra-1"');
      expect(popover).toHaveBeenCalledWith(
        expect.objectContaining({ suggestedHours: 5, tokensPerHour: 2, balance: 10 })
      );
    });

    it('offers it on a quiz row, keyed on the assignment', () => {
      const html = render([
        { ...QUIZ_OPEN, tokensPerHour: 1, extend: { kind: 'QUIZ', assignmentId: 'a-quiz' } },
      ]);
      expect(html).toContain('data-extend-for="a-quiz"');
    });

    it('starts a missing quiz at the hours since its due date, not its late hours', () => {
      popover.mockClear();
      render([
        {
          ...QUIZ_OPEN,
          deadline: '2020-01-01T12:00:00.000Z',
          missing: true,
          numLateHours: 0,
          suggestedExtensionHours: 7,
          tokensPerHour: 1,
          extend: { kind: 'QUIZ', assignmentId: 'a-quiz' },
        },
      ]);
      expect(popover).toHaveBeenCalledWith(expect.objectContaining({ suggestedHours: 7 }));
    });

    it('does not offer it where the row names no target', () => {
      expect(render([{ ...REPO_LATE, extend: null }])).not.toContain('data-extend-for');
      expect(render([QUIZ_OPEN])).not.toContain('data-extend-for');
    });

    it('keeps Request regrade beside it on graded work', () => {
      const html = render(
        [
          {
            ...REPO_LATE,
            status: 'SUBMITTED',
            done: true,
            repo: { ...REPO_LATE.repo!, gradesReleased: true },
          },
        ],
        'completed'
      );
      expect(html).toContain('data-extend-for="gra-1"');
      expect(html).toContain('Request regrade');
    });
  });

  describe('a quiz row: late by its counting attempt, or missing', () => {
    const QUIZ_DONE: AssignmentRow = {
      ...QUIZ_OPEN,
      status: 'COMPLETED',
      done: true,
      scoreEmoji: 'score-80',
      originalScoreEmoji: 'score-80',
      adjusted: false,
      attemptsUsed: 1,
      action: null,
      deadline: '2020-01-01T12:00:00.000Z',
    };

    it('shows the grade as the emoji, never the number, and the late pill of the attempt that counts', () => {
      // Even a row that still carried its raw percentage (the loader strips
      // it; loader.test.ts) shows only the emoji.
      const leaky = { ...QUIZ_DONE, numLateHours: 3, score: 82.4 } as AssignmentRow;
      const html = render([leaky], 'completed');
      expect(html).toContain('data-emoji="score-80"');
      expect(html).not.toMatch(/82(\.4)?\s*%?/);
      expect(html).toContain('3h late');
      expect(html).not.toContain('Missing');
      expect(html).not.toContain('quiz-grade-adjusted');
    });

    it('shows an adjusted grade with its original and the adjusted chip', () => {
      const html = render(
        [{ ...QUIZ_DONE, scoreEmoji: 'score-90', originalScoreEmoji: 'score-60', adjusted: true }],
        'completed'
      );
      expect(html).toContain('data-emoji="score-90"');
      expect(html).toContain('data-emoji="score-60"');
      expect(html).toContain('quiz-grade-adjusted');
    });

    it('reads as missing, not hours late, past the due date with no completed attempt', () => {
      const html = render([{ ...QUIZ_OPEN, deadline: '2020-01-01T12:00:00.000Z', missing: true }]);
      expect(html).toContain('Missing');
      expect(html).not.toContain('h late');
      expect(html).toContain('overdue');
    });

    it('says what the hours bought did under the date, and is not overdue inside them', () => {
      const html = render([
        {
          ...QUIZ_OPEN,
          deadline: '2020-01-01T12:00:00.000Z',
          extensionHours: 2,
          extend: { kind: 'QUIZ', assignmentId: 'a-quiz' },
          tokensPerHour: 1,
        },
      ]);
      expect(html).toContain('+2h applied');
    });

    it('says a late attempt was bought back', () => {
      const html = render(
        [
          {
            ...QUIZ_DONE,
            extensionHours: 5,
            numLateHours: 0,
            submittedAt: '2020-01-01T15:10:00.000Z',
          },
        ],
        'completed'
      );
      expect(html).toContain('+5h applied · no longer late');
    });
  });

  it("links a row's pages and decks under its module line", () => {
    const html = render([
      {
        ...REPO_LATE,
        materials: [
          {
            kind: 'PAGE',
            id: 'p-1',
            title: 'Lab 1 spec',
            href: 'https://pages.test/intro-101/p-1',
          },
          { kind: 'SLIDE', id: 's-1', title: 'Week 1 deck', href: 'https://slides.test/s-1' },
        ],
      },
    ]);

    expect(html).toContain('>Lab 1 spec<');
    expect(html).toContain('href="https://pages.test/intro-101/p-1"');
    expect(html).toContain('>Week 1 deck<');
    expect(html).toContain('href="https://slides.test/s-1"');
    // Under the module line, above the student's repository.
    const at = (text: string) => html.indexOf(text);
    expect(at('Week 1</span>')).toBeLessThan(at('Lab 1 spec'));
    expect(at('Week 1 deck')).toBeLessThan(at('href="https://github.com/org/lab-ada"'));
  });

  it('draws no materials for a row with none', () => {
    const html = render([QUIZ_OPEN]);
    expect(html).not.toContain('pages.test');
    expect(html).not.toContain('slides.test');
  });

  it('shows a quiz row with its attempts and its own link', () => {
    const html = render([QUIZ_OPEN]);

    expect(html).toContain('>QUIZ<');
    expect(html).toContain('href="/student/intro-101/quizzes?quiz=q1"');
    expect(html).toContain('Week 1 · 0 of 2 attempts used');
    expect(html).toContain('Not started');
  });

  it('shows a public form under All, with no per-student status', () => {
    expect(render([FORM_PUBLIC])).not.toContain('Team sign-up');
    const html = render([FORM_PUBLIC], 'all');

    expect(html).toContain('>FORM<');
    expect(html).toContain('href="https://pages.test/intro-101/forms/signup"');
    expect(html).toContain('Week 1 · Extra credit');
    expect(html).not.toContain('Not submitted');
  });

  it('counts every row in its tab, public forms (open or closed) under All only', () => {
    const done: AssignmentRow = {
      ...QUIZ_OPEN,
      assignmentId: 'a-done',
      title: 'Finished quiz',
      status: 'COMPLETED',
      done: true,
      action: null,
    };
    const closedPublic: AssignmentRow = {
      ...FORM_PUBLIC,
      assignmentId: 'a-form-closed',
      title: 'Waitlist',
      status: 'CLOSED',
      done: true,
    };
    const rows = [REPO_LATE, QUIZ_OPEN, FORM_PUBLIC, closedPublic, done];
    const tabCounts = (html: string) =>
      [...html.matchAll(/(Current|Completed|All)<span[^>]*>(\d+)</g)].map(m => [m[1], m[2]]);

    const current = render(rows);
    expect(tabCounts(current)).toEqual([
      ['Current', '2'],
      ['Completed', '1'],
      ['All', '5'],
    ]);
    // The Current tab is shown: neither the completed quiz nor a public form.
    expect(current).not.toContain('Finished quiz');
    expect(current).not.toContain('Team sign-up');

    const completed = render(rows, 'completed');
    expect(completed).toContain('Finished quiz');
    expect(completed).not.toContain('Waitlist');

    // Under All, the closed public form still reads Closed.
    const all = render(rows, 'all');
    expect(all).toContain('Waitlist');
    expect(all).toContain('>Closed<');
  });

  describe('the note under the date: the deadline stays, the hours applied are said', () => {
    const DEADLINE = '2020-01-01T12:00:00.000Z';
    const repoRow = (over: Partial<AssignmentRow>): AssignmentRow => ({
      ...REPO_LATE,
      deadline: DEADLINE,
      ...over,
    });

    it('says a late submission was bought back, and keeps the date', () => {
      const html = render(
        [
          repoRow({
            status: 'SUBMITTED',
            done: true,
            extensionHours: 5,
            numLateHours: 0,
            submittedAt: '2020-01-01T17:10:00.000Z',
          }),
        ],
        'completed'
      );
      expect(html).toContain('+5h applied · no longer late');
      expect(html).toContain('Jan 1');
    });

    it('says how late a submission still is when the hours did not cover it', () => {
      const html = render(
        [
          repoRow({
            status: 'SUBMITTED',
            done: true,
            extensionHours: 2,
            numLateHours: 3,
            submittedAt: '2020-01-01T17:10:00.000Z',
          }),
        ],
        'completed'
      );
      expect(html).toContain('+2h applied · 3h still late');
      expect(html).toContain('3h late');
    });

    it('shows nothing when no hours were bought', () => {
      expect(render([repoRow({ extensionHours: 0 })])).not.toContain('applied');
    });
  });

  describe('feedback: one line under the repository, built by studentFeedbackView', () => {
    const released = (feedback: NonNullable<AssignmentRow['repo']>['feedback']) => ({
      ...REPO_LATE,
      // Released, and not graded: the line does not wait for a grade.
      repo: { ...REPO_LATE.repo!, gradesReleased: true, grades: [], feedback },
    });

    it('in Classmoji: "Read feedback" with its author and date, though nothing is graded', () => {
      const html = render([
        released({
          place: 'IN_APP',
          text: 'Nice work.',
          authorName: 'Grace',
          updatedAt: '2026-12-01T15:00:00.000Z',
        }),
      ]);
      expect(html).toContain('Read feedback');
      expect(html).toContain('Grace · Dec 1');
      // The text is in the reader, opened on demand, not in the row.
      expect(html).not.toContain('Nice work.');
    });

    it('on the issue: a link to it, in a new tab', () => {
      const html = render([
        released({ place: 'ISSUE', url: 'https://github.com/org/lab-ada/issues/3' }),
      ]);
      expect(html).toContain('Feedback on the issue');
      expect(html).toMatch(
        /href="https:\/\/github.com\/org\/lab-ada\/issues\/3" target="_blank"[^>]*data-testid="student-feedback-issue"/
      );
    });

    it('nothing when there is none to read (unreleased, or no text)', () => {
      const html = render([released(null)]);
      expect(html).not.toContain('Read feedback');
      expect(html).not.toContain('Feedback on the');
    });
  });
});

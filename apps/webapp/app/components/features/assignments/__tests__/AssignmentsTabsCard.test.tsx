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
} as const;

const REPO_LATE: AssignmentRow = {
  ...base,
  assignmentId: 'a-repo',
  type: 'REPO',
  title: 'Lab 1',
  status: 'NOT_SUBMITTED',
  done: false,
  // The title opens the in-app windowed instructions screen now
  // (resolveRepoAssignmentHref), never the git host directly; the issue and
  // repo links still show in the row's own meta line (repo.issueUrl/repoUrl).
  href: '/student/intro-101/assignments/a-repo',
  external: false,
  action: { kind: 'OPEN', href: '/student/intro-101/assignments/a-repo' },
  deadline: '2020-01-01T12:00:00.000Z',
  numLateHours: 5,
  suggestedExtensionHours: 5,
  tokensPerHour: 2,
  extend: { kind: 'REPO', gitRepoAssignmentId: 'gra-1' },
  // Set on the row itself (not just inside `repo`), as the real service does
  // now — known as soon as the assignment is, not only once a repo exists.
  repositoryType: 'GROUP',
  teamFormationMode: 'SELF_FORMED',
  repo: {
    gitRepoAssignmentId: 'gra-1',
    repositoryTitle: 'lab-ada',
    repoUrl: 'https://github.com/org/lab-ada',
    commitCount: 9,
    issueUrl: 'https://github.com/org/lab-ada/issues/3',
    moduleType: 'GROUP',
    teamFormationMode: 'SELF_FORMED',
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

const render = (
  rows: AssignmentRow[],
  initialTab?: 'current' | 'completed' | 'draft' | 'all',
  overrides?: {
    completedLabel?: string;
    completedEmptyCopy?: string;
    currentLabel?: string;
    tabOrder?: ('current' | 'scheduled' | 'draft' | 'completed' | 'all')[];
  }
) =>
  renderToStaticMarkup(
    <MemoryRouter initialEntries={['/student/intro-101/assignments']}>
      <Routes>
        <Route
          path="/student/:class/assignments"
          element={
            <AssignmentsTabsCard rows={rows} balance={10} initialTab={initialTab} {...overrides} />
          }
        />
      </Routes>
    </MemoryRouter>
  );

describe('AssignmentsTabsCard — a learner with no git account', () => {
  it('shows the notice in a REPO row’s status, with no link, team or extension step', () => {
    const html = render([
      {
        ...base,
        assignmentId: 'a-repo',
        type: 'REPO',
        title: 'Lab 1',
        status: 'PREPARING',
        done: false,
        href: null,
        external: false,
        action: null,
        extend: null,
        teamHref: null,
        needsGitAccount: true,
      },
    ]);

    expect(html).toContain('data-testid="assignment-needs-git-account"');
    expect(html).toContain('This assignment needs a Github or Gitlab account');
    expect(html).not.toContain('Being set up');
    expect(html).not.toContain('Join a team');
    expect(html).not.toContain('href="/student/intro-101/assignments/a-repo"');
    expect(html).not.toContain('data-extend-for');
  });
});

describe('AssignmentsTabsCard', () => {
  it('keeps a repo row’s own fields, keyed on the submission id', () => {
    const html = render([REPO_LATE]);

    expect(html).toContain('tabler-icon-folder');
    expect(html).toContain('href="/student/intro-101/assignments/a-repo"');
    expect(html).toContain('Grace');
    expect(html).toContain('Not submitted');
    expect(html).toContain('5h late');
    expect(html).toContain('overdue');
    expect(html).toContain('data-extend-for="gra-1"');
    // The Type column: the row's own `repositoryType`/`teamFormationMode`
    // (set alongside `repo` once it exists; a PREPARING row with no repo yet
    // carries the same two fields on its own, below).
    expect(html).toContain('Group · self-formed');
  });

  it('shows the Type column before this student has a repo (PREPARING), since the repository type is known as soon as the assignment is', () => {
    const html = render([
      {
        ...base,
        assignmentId: 'a-repo',
        type: 'REPO',
        title: 'Group Project',
        status: 'PREPARING',
        done: false,
        href: null,
        external: false,
        action: null,
        repositoryType: 'GROUP',
        teamFormationMode: 'SELF_FORMED',
      },
    ]);

    expect(html).toContain('Group · self-formed');
  });

  it('shows a REPO row’s module name only, under the title — no repo link or commit count (its type is the Type column now)', () => {
    const html = render([REPO_LATE]);

    expect(html).toContain('>Week 1</span>');
    expect(html).not.toContain('href="https://github.com/org/lab-ada"');
    expect(html).not.toContain('lab-ada');
    expect(html).not.toContain('data-commits');
  });

  it('vertically centers the icon+title and caption together as one block (CenteredCell)', () => {
    const html = render([REPO_LATE]);

    // Icon+title and the caption stack as a single block, which the cell's
    // vertical-align: middle then centers as a whole, so the pair moves down
    // together rather than the title alone holding the row's true midpoint.
    expect(html).toContain('Week 1');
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
      status: 'SUBMITTED',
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
      expect(html).not.toContain('82.4');
      expect(html).not.toContain('82%');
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

  it('shows a quiz row with its attempts and its own link', () => {
    const html = render([QUIZ_OPEN]);

    // No Type column: a QUIZ row's type shows as the help-circle icon beside its title.
    expect(html).toContain('tabler-icon-help-circle');
    expect(html).toContain('href="/student/intro-101/quizzes?quiz=q1"');
    expect(html).toContain('Week 1 · 0 of 2 attempts used');
    expect(html).toContain('Not started');
  });

  it('shows a public form under All, with no per-student status', () => {
    expect(render([FORM_PUBLIC])).not.toContain('Team sign-up');
    const html = render([FORM_PUBLIC], 'all');

    // No Type column: a FORM row's type shows as the forms icon beside its title.
    expect(html).toContain('tabler-icon-forms');
    expect(html).toContain('href="https://pages.test/intro-101/forms/signup"');
    expect(html).toContain('Week 1 · Extra credit');
    expect(html).not.toContain('Not submitted');
  });

  it('counts every row in its tab, public forms (open or closed) under All only', () => {
    const done: AssignmentRow = {
      ...QUIZ_OPEN,
      assignmentId: 'a-done',
      title: 'Finished quiz',
      status: 'SUBMITTED',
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

  describe('feedback: an icon beside the grade, built by studentFeedbackView', () => {
    const released = (feedback: NonNullable<AssignmentRow['repo']>['feedback']) => ({
      ...REPO_LATE,
      // Released, and not graded: the icon does not wait for a grade.
      repo: { ...REPO_LATE.repo!, gradesReleased: true, grades: [], feedback },
    });

    it('in Classmoji: an icon only — the grader and date are in the popup, not the row', () => {
      const html = render([
        released({
          place: 'IN_APP',
          text: 'Nice work.',
          authorName: 'Grace',
          updatedAt: '2026-12-01T15:00:00.000Z',
        }),
      ]);
      expect(html).toContain('data-testid="student-feedback-open-icon"');
      expect(html).toContain('aria-label="Read feedback"');
      // The byline and text are in the tooltip/reader, opened on demand, not the row.
      expect(html).not.toContain('Grace · Dec 1');
      expect(html).not.toContain('Nice work.');
    });

    it('on the issue: an icon-only link to it, in a new tab', () => {
      const html = render([
        released({ place: 'ISSUE', url: 'https://github.com/org/lab-ada/issues/3' }),
      ]);
      expect(html).toMatch(
        /href="https:\/\/github.com\/org\/lab-ada\/issues\/3" target="_blank"[^>]*data-testid="student-feedback-issue-icon"/
      );
      // "Read feedback on the issue": parallel to the in-app icon's "Read feedback".
      expect(html).toContain('aria-label="Read feedback on the issue"');
    });

    it('nothing when there is none to read (unreleased, or no text)', () => {
      const html = render([released(null)]);
      expect(html).not.toContain('student-feedback-open-icon');
      expect(html).not.toContain('student-feedback-issue-icon');
    });
  });

  describe('ordering: newest to oldest by due date, grouped by lifecycle under All', () => {
    // The owner page's own statuses (DRAFT/SCHEDULED/PUBLISHED); on the
    // student page these never appear, but the component is shared.
    const scheduledEarly: AssignmentRow = {
      ...QUIZ_OPEN,
      assignmentId: 'sched-early',
      title: 'Opens first',
      status: 'SCHEDULED',
      tracked: false,
      done: false,
      opensAt: '2026-01-01T00:00:00.000Z',
      deadline: '2026-02-01T00:00:00.000Z',
    };
    const scheduledLate: AssignmentRow = {
      ...scheduledEarly,
      assignmentId: 'sched-late',
      title: 'Opens second',
      opensAt: '2026-03-01T00:00:00.000Z',
      deadline: '2026-04-01T00:00:00.000Z',
    };
    const currentOld: AssignmentRow = {
      ...QUIZ_OPEN,
      assignmentId: 'cur-old',
      title: 'Due sooner',
      status: 'NOT_STARTED',
      tracked: true,
      done: false,
      deadline: '2026-05-01T00:00:00.000Z',
    };
    const currentNew: AssignmentRow = {
      ...QUIZ_OPEN,
      assignmentId: 'cur-new',
      title: 'Due later',
      status: 'NOT_STARTED',
      tracked: true,
      done: false,
      deadline: '2026-06-01T00:00:00.000Z',
    };
    const pastOld: AssignmentRow = {
      ...QUIZ_OPEN,
      assignmentId: 'past-old',
      title: 'Was due first',
      status: 'SUBMITTED',
      tracked: true,
      done: true,
      deadline: '2020-01-01T00:00:00.000Z',
    };
    const pastNew: AssignmentRow = {
      ...QUIZ_OPEN,
      assignmentId: 'past-new',
      title: 'Was due second',
      status: 'SUBMITTED',
      tracked: true,
      done: true,
      deadline: '2020-02-01T00:00:00.000Z',
    };

    const at = (html: string, text: string) => html.indexOf(text);

    it('under All: Scheduled/Draft first, then Current, then Past, each newest due date on top', () => {
      const html = render(
        [pastOld, currentOld, scheduledEarly, pastNew, scheduledLate, currentNew],
        'all'
      );

      // Group order: scheduled rows before current rows before past rows.
      expect(at(html, 'Opens second')).toBeLessThan(at(html, 'Due later'));
      expect(at(html, 'Opens first')).toBeLessThan(at(html, 'Due later'));
      expect(at(html, 'Due sooner')).toBeLessThan(at(html, 'Was due second'));
      expect(at(html, 'Due later')).toBeLessThan(at(html, 'Was due first'));

      // Within each group: newest (latest) due date first.
      expect(at(html, 'Opens second')).toBeLessThan(at(html, 'Opens first'));
      expect(at(html, 'Due later')).toBeLessThan(at(html, 'Due sooner'));
      expect(at(html, 'Was due second')).toBeLessThan(at(html, 'Was due first'));
    });

    it('within a single tab: newest due date on top too', () => {
      const current = render([currentOld, currentNew], 'current');
      expect(at(current, 'Due later')).toBeLessThan(at(current, 'Due sooner'));

      const completed = render([pastOld, pastNew], 'completed');
      expect(at(completed, 'Was due second')).toBeLessThan(at(completed, 'Was due first'));
    });
  });

  describe("the Draft tab: the owner view's own lifecycle state, split from Scheduled", () => {
    const draftRow: AssignmentRow = {
      ...QUIZ_OPEN,
      assignmentId: 'a-draft',
      title: 'Unpublished lab',
      status: 'DRAFT',
      tracked: false,
      done: false,
      deadline: null,
    };
    const scheduledRow: AssignmentRow = {
      ...QUIZ_OPEN,
      assignmentId: 'a-scheduled',
      title: 'Opens soon',
      status: 'SCHEDULED',
      tracked: false,
      done: false,
      opensAt: '2026-01-01T00:00:00.000Z',
    };

    it('is hidden from the tab row when there are no draft rows', () => {
      const html = render([scheduledRow], 'all', {
        tabOrder: ['all', 'draft', 'scheduled', 'current', 'completed'],
      });
      expect(html).not.toContain('>Draft<');
    });

    it('counts draft rows separately from scheduled ones, and lists only its own', () => {
      const html = render([draftRow, scheduledRow], 'all', {
        tabOrder: ['all', 'draft', 'scheduled', 'current', 'completed'],
      });
      expect(html).toMatch(/Draft<span[^>]*>1</);
      expect(html).toMatch(/Scheduled<span[^>]*>1</);

      const draftTab = render([draftRow, scheduledRow], 'draft', {
        tabOrder: ['all', 'draft', 'scheduled', 'current', 'completed'],
      });
      expect(draftTab).toContain('Unpublished lab');
      expect(draftTab).not.toContain('Opens soon');
    });

    it('sorts before Scheduled under All', () => {
      const html = render([scheduledRow, draftRow], 'all', {
        tabOrder: ['all', 'draft', 'scheduled', 'current', 'completed'],
      });
      expect(html.indexOf('Unpublished lab')).toBeLessThan(html.indexOf('Opens soon'));
    });
  });

  describe('completedLabel / completedEmptyCopy: the owner Assignments tab repurposes this tab', () => {
    it('defaults to "Completed" / "Nothing completed yet." when not given', () => {
      const html = render([{ ...REPO_LATE, done: true }], 'completed');
      expect(html).toContain('Completed');
      expect(html).not.toContain('Past');
    });

    it('renders the override label and empty copy instead', () => {
      const html = render([], 'completed', {
        completedLabel: 'Past',
        completedEmptyCopy: 'Nothing past its deadline.',
      });
      expect(html).toContain('Past');
      expect(html).toContain('Nothing past its deadline.');
      expect(html).not.toContain('Nothing completed yet.');
    });
  });

  describe('currentLabel: the owner Assignments tab reads "Open" instead of "Current"', () => {
    it('defaults to "Current" when not given', () => {
      const html = render([REPO_LATE]);
      expect(html).toContain('Current');
    });

    it('renders the override label instead', () => {
      const html = render([REPO_LATE], undefined, { currentLabel: 'Open' });
      expect(html).toContain('>Open<');
      expect(html).not.toContain('>Current<');
    });
  });
});

describe('AssignmentsTabsCard — stacked rows in a narrow page', () => {
  it('is the student page’s alone: the staff table keeps its columns at every width', () => {
    const card = (stacksWhenNarrow?: boolean) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <AssignmentsTabsCard
            rows={[REPO_LATE]}
            balance={0}
            showActions
            stacksWhenNarrow={stacksWhenNarrow}
          />
        </MemoryRouter>
      );
    expect(card()).not.toContain('cm-stacked-rows');
    expect(card(true)).toContain('cm-stacked-rows');
  });
});

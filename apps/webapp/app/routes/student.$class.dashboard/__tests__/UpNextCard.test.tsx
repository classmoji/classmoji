/**
 * The dashboard's Up next card, rendered on the server: one row per thing
 * still owed with its type tag and the button that starts it, the tour's
 * dashboard anchor, and the link to the whole list. The due text is written
 * only after hydration (it is read in the student's own time zone), so
 * `formatDue` is pinned on its own.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import dayjs from 'dayjs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('~/components/features/quiz/useStartQuiz', () => ({
  useStartQuiz: () => ({ startQuiz: vi.fn(), resumeQuiz: vi.fn(), startingQuizId: null }),
}));

const { default: UpNextCard, formatDue } = await import('../UpNextCard');
type UpNextRow = import('../UpNextCard').UpNextRow;

const row = (over: Partial<UpNextRow>): UpNextRow => ({
  assignmentId: 'a',
  type: 'QUIZ',
  title: 'Row',
  module: { id: 'm1', title: 'Week 1' },
  isExtraCredit: false,
  deadline: '2026-10-02T18:00:00.000Z',
  status: 'NOT_STARTED',
  tracked: true,
  done: false,
  scoredAt: null,
  attemptsUsed: 0,
  maxAttempts: 1,
  href: '/student/intro-101/quizzes?quiz=q1',
  external: false,
  action: { kind: 'START_QUIZ', quizId: 'q1' },
  numLateHours: 0,
  isLateOverride: false,
  tokensPerHour: 0,
  extensionHours: 0,
  submittedAt: null,
  missing: false,
  suggestedExtensionHours: 0,
  extend: null,
  materials: [],
  ...over,
});

const render = (rows: UpNextRow[], viewerIsStudent = true) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <UpNextCard rows={rows} classSlug="intro-101" viewerIsStudent={viewerIsStudent} />
    </MemoryRouter>
  );

describe('UpNextCard', () => {
  it('lists each row with its tag and its action, under the tour anchor', () => {
    const html = render([
      row({ assignmentId: 'quiz', title: 'Recursion quiz' }),
      row({
        assignmentId: 'resume',
        title: 'Pointers quiz',
        status: 'IN_PROGRESS',
        action: { kind: 'RESUME_QUIZ', quizId: 'q2', attemptId: 'at-1' },
      }),
      row({
        assignmentId: 'repo',
        type: 'REPO',
        title: 'Lab 2',
        status: 'NOT_SUBMITTED',
        // The in-app windowed instructions screen, not the git host directly
        // (resolveRepoAssignmentHref) — so this button navigates in-app now,
        // unlike the form's (still external, out of scope for this feature).
        href: '/student/intro-101/assignments/repo',
        external: false,
        action: { kind: 'OPEN', href: '/student/intro-101/assignments/repo' },
      }),
      row({
        assignmentId: 'form',
        type: 'FORM',
        title: 'Team sign-up',
        status: 'NOT_SUBMITTED',
        href: 'https://pages.test/intro-101/forms/signup',
        external: true,
        action: { kind: 'FILL_OUT', href: 'https://pages.test/intro-101/forms/signup' },
      }),
    ]);

    expect(html).toContain('data-tour="dashboard-spotlight"');
    expect(html).toContain('UP NEXT');
    for (const text of ['Recursion quiz', 'Pointers quiz', 'Lab 2', 'Team sign-up']) {
      expect(html).toContain(text);
    }
    for (const tag of ['>Quiz<', '>Repo<', '>Form<']) expect(html).toContain(tag);
    expect(html).toContain('>Start quiz<');
    expect(html).toContain('>Resume<');
    expect(html).toContain('href="/student/intro-101/assignments/repo"');
    expect(html).toContain('>Open<');
    expect(html).toContain('href="https://pages.test/intro-101/forms/signup"');
    expect(html).toContain('>Fill out<');
    expect(html).toContain('href="/student/intro-101/assignments"');
  });

  it('opens a REPO row in-app and a FORM row same-tab, neither in a new tab', () => {
    const html = render([
      row({
        assignmentId: 'repo',
        type: 'REPO',
        title: 'Lab 2',
        status: 'NOT_SUBMITTED',
        href: '/student/intro-101/assignments/repo',
        external: false,
        action: { kind: 'OPEN', href: '/student/intro-101/assignments/repo' },
      }),
      row({
        assignmentId: 'form',
        type: 'FORM',
        title: 'Team sign-up',
        status: 'NOT_SUBMITTED',
        href: 'https://pages.test/intro-101/forms/signup',
        external: true,
        action: { kind: 'FILL_OUT', href: 'https://pages.test/intro-101/forms/signup' },
      }),
    ]);

    const repoTag = html.match(/<a[^>]*href="\/student\/intro-101\/assignments\/repo"[^>]*>/)?.[0];
    expect(repoTag).toBeDefined();
    expect(repoTag).not.toContain('target="_blank"');
    const formTag = html.match(
      /<a[^>]*href="https:\/\/pages\.test\/intro-101\/forms\/signup"[^>]*>/
    )?.[0];
    expect(formTag).toBeDefined();
    // A form is still a deliberate, in-place navigation to the one thing
    // clicked — same tab, like the REPO row, not a popup.
    expect(formTag).not.toContain('target="_blank"');
  });

  it("links a row's pages and decks under its module", () => {
    const html = render([
      row({
        title: 'Lab 2',
        materials: [
          {
            kind: 'PAGE',
            id: 'p-1',
            title: 'Lab 2 spec',
            href: 'https://pages.test/intro-101/p-1',
          },
          { kind: 'SLIDE', id: 's-1', title: 'Week 2 lecture', href: 'https://slides.test/s-1' },
        ],
      }),
    ]);

    expect(html).toContain('>Lab 2 spec<');
    expect(html).toContain('>Week 2 lecture<');
    // No peek drawer outside the student shell: the page opens in a new tab.
    expect(html).toContain('href="https://pages.test/intro-101/p-1"');
    expect(html).toContain('href="https://slides.test/s-1"');
    expect(html.indexOf('Lab 2 spec')).toBeLessThan(html.indexOf('Week 2 lecture'));
    // One icon each, beside the All assignments arrow.
    expect(html.match(/<svg/g)).toHaveLength(3);
    // The row's own button is still there.
    expect(html).toContain('>Start quiz<');
  });

  it('draws no materials line for a row with nothing linked', () => {
    const html = render([row({ title: 'Lab 2' })]);

    expect(html).not.toContain('pages.test');
    expect(html).not.toContain('slides.test');
    expect(html).not.toContain('target="_blank"');
    // Only the All assignments arrow: no material icons.
    expect(html.match(/<svg/g)).toHaveLength(1);
  });

  it('sends staff to the quiz list to start a quiz', () => {
    const html = render([row({})], false);

    expect(html).toContain('href="/student/intro-101/quizzes?quiz=q1"');
    expect(html).toContain('>Start quiz<');
  });

  it('says there is nothing due when nothing is owed', () => {
    const html = render([]);

    expect(html).toContain('Nothing due');
    expect(html).toContain('href="/student/intro-101/assignments"');
  });

  it('shows a learner with no git account the notice in place of a repository row’s step', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <UpNextCard
          rows={[
            row({
              assignmentId: 'repo',
              type: 'REPO',
              title: 'Lab 2',
              href: null,
              action: null,
              needsGitAccount: true,
            }),
          ]}
          comingUp={[
            {
              assignmentId: 'prep',
              type: 'REPO',
              title: 'Lab 3',
              moduleTitle: 'Week 2',
              opensAt: null,
              teamHref: null,
              needsGitAccount: true,
            },
          ]}
          classSlug="intro-101"
          viewerIsStudent
        />
      </MemoryRouter>
    );

    expect(html.match(/data-testid="assignment-needs-git-account"/g)).toHaveLength(2);
    expect(html).toContain('This assignment needs a Github or Gitlab account');
    expect(html).not.toContain('Being set up');
    expect(html).not.toContain('Join a team');
    expect(html).not.toContain('/student/intro-101/assignments/repo');
  });
});

describe('formatDue', () => {
  const now = dayjs('2026-10-01T12:00:00');

  it('flags an overdue date', () => {
    expect(formatDue('2026-09-30T12:00:00', now)).toEqual({
      text: 'Overdue · Sep 30',
      urgent: true,
    });
  });

  it('does not call a date overdue inside the hours the student bought', () => {
    // Due Sep 30 noon, now Oct 1 noon: 24h past it.
    expect(formatDue('2026-09-30T12:00:00', now, 30)).toEqual({
      text: 'Sep 30 · +30h applied',
      urgent: true,
    });
    // The hours bought have run out: overdue again.
    expect(formatDue('2026-09-30T12:00:00', now, 10).text).toBe('Overdue · Sep 30');
  });

  it('names today and tomorrow, with the time', () => {
    expect(formatDue('2026-10-01T17:00:00', now)).toEqual({ text: 'Today, 5:00 PM', urgent: true });
    expect(formatDue('2026-10-02T14:00:00', now)).toEqual({
      text: 'Tomorrow, 2:00 PM',
      urgent: true,
    });
  });

  it('gives the day and date for anything later', () => {
    expect(formatDue('2026-10-04T23:59:00', now)).toEqual({
      text: 'Sun Oct 4, 11:59 PM',
      urgent: false,
    });
  });
});

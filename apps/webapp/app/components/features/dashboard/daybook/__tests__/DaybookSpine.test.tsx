/**
 * Unlike WeeklyCalendarCard's fixed 7-column grid, the daybook's very
 * structure (which dates get a row) depends on "today" — so the pre-hydration
 * frame must use the server's own date, never the test runner's ambient
 * `dayjs()`, or the server and first client render would disagree (React
 * error #418). `renderToStaticMarkup` only ever sees that pre-hydration
 * frame, which is exactly what these tests check.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { StudentCourseworkRow } from '@classmoji/services';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';
import DaybookSpine from '../DaybookSpine';
import type { DaybookEvent, DaybookRepository } from '../daybook';

const row = (overrides: Partial<StudentCourseworkRow> = {}): StudentCourseworkRow => ({
  assignmentId: 'a1',
  type: 'REPO',
  title: 'Assignment',
  module: { id: 'm1', title: 'Module' },
  isExtraCredit: false,
  deadline: null,
  status: null,
  tracked: true,
  done: false,
  score: null,
  scoredAt: null,
  numLateHours: 0,
  isLateOverride: false,
  tokensPerHour: 0,
  extensionHours: 0,
  submittedAt: null,
  missing: false,
  suggestedExtensionHours: 0,
  extend: null,
  attemptsUsed: null,
  maxAttempts: null,
  href: null,
  external: false,
  action: null,
  ...overrides,
});

const render = (props: Partial<React.ComponentProps<typeof DaybookSpine>> = {}) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <DaybookSpine
        coursework={[]}
        events={[]}
        repositories={[]}
        isRepoOnly={false}
        serverToday="2026-12-01"
        {...props}
      />
    </MemoryRouter>
  );

describe('DaybookSpine — hydration safety', () => {
  it("uses serverToday as the agenda's anchor, regardless of the real current date", () => {
    const html = render({
      coursework: [row({ title: 'Problem Set 4', deadline: '2026-12-02T23:59:00', href: '/a' })],
    });
    // 2026-12-01 is a Tuesday; the due date (Dec 2) is included as "tomorrow".
    // Weekday and month are separate spans (no comma between them), so
    // checked independently rather than as one contiguous string.
    expect(html).toContain('>Tue<');
    expect(html).toContain('>Dec<');
    expect(html).toContain('Problem Set 4');
  });

  it('always shows a row for serverToday, even with nothing else', () => {
    const html = render({ serverToday: '2026-07-04' });
    expect(html).toContain('>Sat<');
    expect(html).toContain('>Jul<');
    expect(html).toContain('Nothing new.');
  });
});

describe('DaybookSpine — rendering', () => {
  const events: DaybookEvent[] = [
    {
      id: 'e1',
      title: 'Hash maps',
      start_time: '2026-12-01T18:00:00',
      event_type: 'LECTURE',
      resources: [],
    },
  ];

  it("renders a meeting card on today's row", () => {
    const html = render({ events });
    expect(html).toContain('Hash maps');
    expect(html).toContain('Lecture');
  });

  it('shows a Submitted pill on a done due card', () => {
    const html = render({
      coursework: [row({ title: 'Lab 6', deadline: '2026-12-01T23:59:00', done: true })],
    });
    expect(html).toContain('Submitted');
  });

  it("shows the repository list on today's row for a repo-only class", () => {
    const repositories: DaybookRepository[] = [{ id: 'r1', title: 'cs31-ps4', url: '/repo/r1' }];
    const html = render({ repositories, isRepoOnly: true });
    expect(html).toContain('cs31-ps4');
  });

  it('renders a "Not published" pill and title on the unpublished item\'s own due-date row', () => {
    const html = render({
      unpublishedSoon: [
        {
          assignmentId: 'a2',
          title: 'Quiz 3',
          href: '/admin/cs31/assignments/a2',
          deadline: '2026-12-01T23:59:00',
          reason: 'due',
        },
      ],
    });
    expect(html).toContain('Not published');
    expect(html).toContain('Quiz 3');
    expect(html).toContain('href="/admin/cs31/assignments/a2"');
    expect(html).toContain('Due');
  });

  it('renders a single "Nothing new." for a day with neither column (the narrow-layout placeholder), plus the desktop pair', () => {
    const html = render({ serverToday: '2026-07-04' });
    // Both columns empty: one narrow-only placeholder (`sm:hidden`) and the
    // original desktop pair (`hidden sm:grid`), side by side in markup — CSS,
    // not conditional rendering, decides which copy actually shows.
    expect((html.match(/Nothing new\./g) ?? []).length).toBe(3);
  });

  it('drops the empty side\'s "Nothing new." placeholder entirely when the other side has real content, rather than toggling it with CSS', () => {
    const html = render({
      coursework: [row({ title: 'Lab 6', deadline: '2026-12-01T23:59:00' })],
    });
    // Only content is empty here — its desktop-only placeholder is the
    // single copy in markup; there's no narrow-layout copy to hide via CSS,
    // since the narrow column just shows the due card with nothing beside it.
    expect((html.match(/Nothing new\./g) ?? []).length).toBe(1);
  });

  it('phrases an unpublished item scheduled to open this week as "Opens", not "Due"', () => {
    const html = render({
      unpublishedSoon: [
        {
          assignmentId: 'a3',
          title: 'Lab 7',
          href: '/admin/cs31/assignments/a3',
          deadline: '2026-12-01T09:00:00',
          reason: 'opening',
        },
      ],
    });
    expect(html).toContain('Opens');
    expect(html).not.toContain('>Due');
  });
});

describe('DaybookSpine — a learner with no git account', () => {
  it('says a repository assignment needs one, with no link and no completion pill', () => {
    const html = render({
      coursework: [
        {
          ...row({ title: 'Problem Set 4', deadline: '2026-12-02T23:59:00' }),
          needsGitAccount: true,
        },
      ],
    });
    expect(html).toContain('Problem Set 4');
    expect(html).toContain(NEEDS_GIT_ACCOUNT_MESSAGE);
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('Not submitted');
  });

  it('says nothing of the kind to anyone else', () => {
    const html = render({
      coursework: [row({ title: 'Problem Set 4', deadline: '2026-12-02T23:59:00', href: '/a' })],
    });
    expect(html).not.toContain(NEEDS_GIT_ACCOUNT_MESSAGE);
    expect(html).toContain('Not submitted');
  });
});

describe('DaybookSpine — repository cards', () => {
  it('opens the git host in a new tab, never in this window (an LMS may be framing it)', () => {
    const html = render({
      isRepoOnly: true,
      repositories: [{ id: 'r1', title: 'Lab repo', url: 'https://github.com/org/lab-ada' }],
    });
    const anchor = html.match(/<a [^>]*github\.com[^>]*>/)?.[0];
    expect(anchor).toContain('target="_blank"');
    expect(anchor).toContain('rel="noopener noreferrer"');
  });
});

describe('DaybookSpine — a due card names the row’s own status', () => {
  const due = (over: Partial<StudentCourseworkRow>) =>
    render({ coursework: [row({ title: 'Survey', deadline: '2026-12-01T23:59:00', ...over })] });

  it('says Closed, not Submitted, for work that closed unanswered', () => {
    const html = due({ type: 'FORM', status: 'CLOSED', done: true });
    expect(html).toContain('Closed');
    expect(html).not.toContain('Submitted');
  });

  it('uses the Assignments page’s word for a quiz not started', () => {
    const html = due({ type: 'QUIZ', status: 'NOT_STARTED' });
    expect(html).toContain('Not started');
    expect(html).not.toContain('Not submitted');
  });
});

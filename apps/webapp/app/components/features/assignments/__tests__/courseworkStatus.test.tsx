/**
 * A coursework row reads the same on the dashboard's due card as on the
 * Assignments page, whatever its state: both take the word from
 * `courseworkStatus`. Every state goes through both, rendered.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

// The due card holds a clock time back until the page is hydrated.
vi.mock('~/hooks/useHydrated', () => ({ useHydrated: () => true }));

const { default: AssignmentsTabsCard } = await import('../AssignmentsTabsCard');
const { default: DaybookSpine } =
  await import('~/components/features/dashboard/daybook/DaybookSpine');
const { NEEDS_GIT_ACCOUNT_MESSAGE } = await import('~/utils/repoAccess');
const { opensLabel } = await import('../CourseworkTags');
type AssignmentRow = import('../AssignmentsTabsCard').AssignmentRow;

const DAY = 24 * 60 * 60 * 1000;
const now = new Date();
const tomorrow = new Date(now.getTime() + DAY).toISOString();
const opensAt = new Date(now.getTime() + DAY / 2).toISOString();
const localDay = (d: Date) =>
  [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');

const row = (over: Partial<AssignmentRow>): AssignmentRow => ({
  assignmentId: 'a1',
  type: 'REPO',
  title: 'Survey',
  module: { id: 'm1', title: 'Week 1' },
  isExtraCredit: false,
  deadline: tomorrow,
  status: 'NOT_SUBMITTED',
  tracked: true,
  done: false,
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
  ...over,
});

/** The words of every pill in the markup. */
const pills = (html: string) =>
  [...html.matchAll(/<span class="(pill [^"]*)">(.*?)<\/span>/g)].map(
    ([, hue, label]) => `${hue}: ${label.replace(/<[^>]*>/g, '')}`
  );

const onAssignments = (r: AssignmentRow) =>
  renderToStaticMarkup(
    <MemoryRouter initialEntries={['/student/intro-101/assignments']}>
      <Routes>
        <Route
          path="/student/:class/assignments"
          element={<AssignmentsTabsCard rows={[r]} balance={0} initialTab="all" />}
        />
      </Routes>
    </MemoryRouter>
  );
const onDueCard = (r: AssignmentRow) =>
  // Its due card alone: a scheduled row has an "Out" card too.
  renderToStaticMarkup(
    <MemoryRouter>
      <DaybookSpine
        coursework={[r]}
        events={[]}
        repositories={[]}
        isRepoOnly={false}
        serverToday={localDay(now)}
      />
    </MemoryRouter>
  );

const STATES: Array<[string, Partial<AssignmentRow>, string | null]> = [
  ['closed with nothing sent', { type: 'FORM', status: 'CLOSED', done: true }, 'Closed'],
  ['submitted', { status: 'SUBMITTED', done: true }, 'Submitted'],
  ['not submitted', {}, 'Not submitted'],
  ['a quiz not started', { type: 'QUIZ', status: 'NOT_STARTED' }, 'Not started'],
  ['a quiz under way', { type: 'QUIZ', status: 'IN_PROGRESS' }, 'In progress'],
  ['its repo being set up', { status: 'PREPARING' }, 'Being set up'],
  ['no team yet', { status: 'PREPARING', teamHref: '/student/x/repos/lab/team' }, 'Needs a team'],
  ['scheduled', { status: 'SCHEDULED', opensAt, tracked: false }, opensLabel(opensAt)],
  ['due earlier today', { deadline: now.toISOString() }, 'Not submitted'],
  ['a public form', { type: 'FORM', status: null, tracked: false }, null],
];

describe('a coursework row’s status, on the Assignments page and on its due card', () => {
  it.each(STATES)('%s', (_, over, label) => {
    const r = row(over);
    const page = pills(onAssignments(r));
    expect(pills(onDueCard(r))).toEqual(page);
    expect(page.map(p => p.split(': ').slice(1).join(': '))).toEqual(label === null ? [] : [label]);
  });

  it('says only that it needs an account, to a learner with none', () => {
    const r = row({ status: 'PREPARING', needsGitAccount: true });
    for (const html of [onAssignments(r), onDueCard(r)]) {
      expect(html).toContain(NEEDS_GIT_ACCOUNT_MESSAGE);
      expect(pills(html)).toEqual([]);
    }
  });

  it('shows no status on a staff card, which reports on no one student', () => {
    const { done: _done, ...staff } = row({ status: 'SCHEDULED', opensAt });
    expect(pills(onDueCard(staff as AssignmentRow))).toEqual([]);
  });
});

describe('the Assignments table, read as a table however it is laid out', () => {
  it('gives every row a cell for every header, empty or not', () => {
    const html = onAssignments(row({ status: null }));
    const count = (role: string) => html.split(`role="${role}"`).length - 1;
    expect(count('table')).toBe(1);
    expect(count('rowgroup')).toBe(2);
    expect(count('row')).toBe(2);
    expect(count('columnheader')).toBe(6);
    expect(count('cell')).toBe(6);
  });
});

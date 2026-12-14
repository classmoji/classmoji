import { describe, it, expect } from 'vitest';
import dayjs from 'dayjs';
import type { WeekEvent } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import type { WeekSummaryClause } from '~/components/features/dashboard/daybook/weekSummary';
import { generateStaffWeekSummary, type UnpublishedSoonItem } from '../staffWeekSummary';

const NOW = dayjs('2026-12-01T12:00:00');
const GRADING_HREF = '/admin/cs31/grading';
const REGRADE_HREF = '/admin/cs31/regrade-requests';
const UNPUBLISHED_HREF = '/admin/cs31/assignments';

const event = (overrides: Partial<WeekEvent> = {}): WeekEvent => ({
  id: 'e1',
  title: 'Event',
  start_time: '2026-12-01T18:00:00',
  event_type: 'LECTURE',
  is_deadline: false,
  ...overrides,
});

const text = (clause: WeekSummaryClause) => clause.segments.map(s => s.text).join('');

const generate = (
  needsAttentionCount = 0,
  openRegradeRequests = 0,
  unpublishedSoon: UnpublishedSoonItem[] | null = null,
  calendarEvents: WeekEvent[] = []
) =>
  generateStaffWeekSummary(
    needsAttentionCount,
    openRegradeRequests,
    unpublishedSoon,
    calendarEvents,
    GRADING_HREF,
    REGRADE_HREF,
    UNPUBLISHED_HREF,
    NOW
  );

describe('generateStaffWeekSummary', () => {
  it('returns no clauses when there is nothing to flag', () => {
    expect(generate()).toEqual({ clauses: [] });
  });

  it("leads with today's lecture/lab, same as every role's summary", () => {
    const { clauses } = generate(0, 0, null, [event({ title: 'Hash maps' })]);
    expect(text(clauses[0])).toContain('Hash maps');
  });

  it('leads with a lecture/lab later this week, unlike the student summary (which stops at tomorrow)', () => {
    // NOW is Tuesday Dec 1; Thursday Dec 3 is later this week, not tomorrow.
    const { clauses } = generate(0, 0, null, [
      event({ title: 'Recursion Patterns', start_time: '2026-12-03T10:00:00' }),
    ]);
    expect(text(clauses[0])).toBe("We're covering Recursion Patterns Thursday in class.");
  });

  it('still says nothing when no lecture/lab falls anywhere in the rest of the week', () => {
    const { clauses } = generate(0, 0, null, [
      event({ title: 'Last week', start_time: '2026-11-24T10:00:00' }),
      event({ title: 'Next week', start_time: '2026-12-10T10:00:00' }),
    ]);
    expect(clauses.some(c => text(c).startsWith("We're covering"))).toBe(false);
  });

  it('includes an assessment callout, no chip, same copy as the student summary', () => {
    const { clauses } = generate(0, 0, null, [
      event({ title: 'Midterm', event_type: 'ASSESSMENT', start_time: '2026-12-01T14:00:00' }),
    ]);
    const clause = clauses.find(c => text(c).includes('quiz'))!;
    expect(text(clause)).toBe("There's a quiz on Midterm today in class.");
    expect(clause.chip).toBeNull();
  });

  it('phrases a later-in-week assessment as "Later this week"', () => {
    const { clauses } = generate(0, 0, null, [
      event({ title: 'Midterm', event_type: 'ASSESSMENT', start_time: '2026-12-04T14:00:00' }),
    ]);
    const clause = clauses.find(c => text(c).includes('quiz'))!;
    expect(text(clause)).toBe('Later this week, there’s a quiz on Midterm.');
  });

  it('puts the assessment callout right after the lead sentence, before needs-attention', () => {
    const { clauses } = generate(5, 0, null, [
      event({ title: 'Week 1 Lecture', start_time: '2026-12-01T10:00:00' }),
      event({ title: 'Midterm', event_type: 'ASSESSMENT', start_time: '2026-12-01T14:00:00' }),
    ]);
    expect(text(clauses[0])).toContain('Week 1 Lecture');
    expect(text(clauses[1])).toContain('Midterm');
    expect(text(clauses[2])).toContain('submissions');
  });

  it('reports the classroom-wide needs-attention count with a chip to the grading queue', () => {
    const { clauses } = generate(5);
    const clause = clauses.find(c => text(c).includes('need attention'))!;
    expect(text(clause)).toBe('5 submissions need attention.');
    expect(clause.chip).toEqual({ label: 'Open grading queue', href: GRADING_HREF });
  });

  it('uses singular phrasing for exactly one', () => {
    const { clauses } = generate(1);
    expect(text(clauses[0])).toBe('1 submission needs attention.');
  });

  it('includes the unpublished-soon clause only when the list is non-null and non-empty (OWNER only)', () => {
    expect(generate(0, 0, null).clauses).toHaveLength(0);
    expect(generate(0, 0, []).clauses).toHaveLength(0);
    const { clauses } = generate(0, 0, [{ assignmentId: 'a1', title: 'Quiz 3' }]);
    const clause = clauses.find(c => text(c).includes('published'))!;
    expect(text(clause)).toContain("1 assignment is due this week but isn't published yet.");
    expect(clause.chip).toEqual({ label: 'Review assignments', href: UNPUBLISHED_HREF });
  });

  it('pluralizes the unpublished-soon clause for more than one', () => {
    const { clauses } = generate(0, 0, [
      { assignmentId: 'a1', title: 'Quiz 3' },
      { assignmentId: 'a2', title: 'Form 1' },
    ]);
    const clause = clauses.find(c => text(c).includes('published'))!;
    expect(text(clause)).toContain("2 assignments are due this week but aren't published yet.");
  });

  it('reports open regrade requests with a chip to the regrade-requests page', () => {
    const { clauses } = generate(0, 2);
    const clause = clauses.find(c => text(c).includes('regrade request'))!;
    expect(text(clause)).toBe('There are 2 open regrade requests.');
    expect(clause.chip).toEqual({ label: 'Review requests', href: REGRADE_HREF });
  });

  it('uses singular "is" for exactly one open regrade request', () => {
    const { clauses } = generate(0, 1);
    const clause = clauses.find(c => text(c).includes('regrade request'))!;
    expect(text(clause)).toBe('There is 1 open regrade request.');
  });

  it('never mentions at-risk students (dropped per the user correction)', () => {
    const { clauses } = generate(3, 2, [{ assignmentId: 'a1', title: 'Quiz 3' }]);
    expect(clauses.some(c => text(c).toLowerCase().includes('risk'))).toBe(false);
  });
});

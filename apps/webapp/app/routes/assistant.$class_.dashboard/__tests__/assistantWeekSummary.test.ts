import { describe, it, expect } from 'vitest';
import dayjs from 'dayjs';
import type { WeekEvent } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import type { WeekSummaryClause } from '~/components/features/dashboard/daybook/weekSummary';
import type { WaitingUploadsItem } from '~/components/features/dashboard/daybook/weekSummaryShared';
import {
  generateAssistantWeekSummary,
  type AssistantQueueItem,
  type AssistantRegradeRequestItem,
} from '../assistantWeekSummary';

// Tuesday, so "today"/"tomorrow" land predictably.
const NOW = dayjs('2026-12-01T12:00:00');
const GRADING_HREF = '/assistant/cs31/grading';
const REGRADE_HREF = '/assistant/cs31/regrade-requests';

const event = (overrides: Partial<WeekEvent> = {}): WeekEvent => ({
  id: 'e1',
  title: 'Event',
  start_time: '2026-12-01T18:00:00',
  event_type: 'LECTURE',
  is_deadline: false,
  ...overrides,
});

const queueItem = (overrides: Partial<AssistantQueueItem> = {}): AssistantQueueItem => ({
  repositoryAssignmentId: 'ra1',
  title: 'Problem Set 4',
  lastTouchedAt: NOW.toISOString(),
  ...overrides,
});

const regradeItem = (
  overrides: Partial<AssistantRegradeRequestItem> = {}
): AssistantRegradeRequestItem => ({
  id: 'r1',
  createdAt: NOW.toISOString(),
  ...overrides,
});

const text = (clause: WeekSummaryClause) => clause.segments.map(s => s.text).join('');

const generate = (
  queue: AssistantQueueItem[] = [],
  openRegradeRequests: AssistantRegradeRequestItem[] = [],
  calendarEvents: WeekEvent[] = [],
  hasPastDueAssignment = false,
  waitingUploads: WaitingUploadsItem[] = []
) =>
  generateAssistantWeekSummary(
    queue,
    waitingUploads,
    openRegradeRequests,
    calendarEvents,
    GRADING_HREF,
    REGRADE_HREF,
    hasPastDueAssignment,
    NOW
  );

describe('generateAssistantWeekSummary', () => {
  it('returns no clauses when there is nothing to flag', () => {
    expect(generate()).toEqual({ clauses: [] });
  });

  it("leads with today's lecture/lab", () => {
    const { clauses } = generate([], [], [event({ title: 'Hash maps' })]);
    expect(text(clauses[0])).toContain('Hash maps');
  });

  it('leads with a lecture/lab later this week, unlike the student summary (which stops at tomorrow)', () => {
    // NOW is Tuesday Dec 1; Thursday Dec 3 is later this week, not tomorrow.
    const { clauses } = generate(
      [],
      [],
      [event({ title: 'Recursion Patterns', start_time: '2026-12-03T10:00:00' })]
    );
    expect(text(clauses[0])).toBe("We're covering Recursion Patterns Thursday in class.");
  });

  it('includes an assessment callout, no chip, same copy as the student summary', () => {
    const { clauses } = generate(
      [],
      [],
      [
        event({
          title: 'Midterm: Loops',
          event_type: 'ASSESSMENT',
          start_time: '2026-12-01T14:00:00',
        }),
      ]
    );
    const clause = clauses.find(c => text(c).includes('midterm'))!;
    expect(text(clause)).toBe("Heads up — there's a midterm on Loops today in class.");
    expect(clause.chip).toBeNull();
  });

  it('reports a needs-attention count with a chip to the grading queue', () => {
    const { clauses } = generate([queueItem(), queueItem({ repositoryAssignmentId: 'ra2' })]);
    const clause = clauses.find(c => text(c).includes('to grade'))!;
    expect(text(clause)).toBe("You've got 2 submissions to grade.");
    expect(clause.chip).toEqual({ label: 'Open grading queue', href: GRADING_HREF });
  });

  it('uses singular phrasing for exactly one item needing attention', () => {
    const { clauses } = generate([queueItem()]);
    expect(text(clauses[0])).toBe("You've got 1 submission to grade.");
  });

  it('calls out the single oldest-waiting item when it has sat at least a day', () => {
    const { clauses } = generate([
      queueItem({ title: 'Fresh one', lastTouchedAt: NOW.toISOString() }),
      queueItem({
        repositoryAssignmentId: 'ra2',
        title: 'Stale one',
        lastTouchedAt: NOW.subtract(3, 'day').toISOString(),
      }),
    ]);
    const clause = clauses.find(c => text(c).includes('waiting'))!;
    expect(text(clause)).toContain('Stale one');
    expect(text(clause)).toContain('3 days');
  });

  it('omits the oldest-waiting clause when the oldest item is from today', () => {
    const { clauses } = generate([queueItem({ lastTouchedAt: NOW.toISOString() })]);
    expect(clauses.some(c => text(c).includes('waiting'))).toBe(false);
  });

  it('reports open regrade requests with a chip to the regrade-requests page', () => {
    const { clauses } = generate([], [regradeItem(), regradeItem({ id: 'r2' })]);
    const clause = clauses.find(c => text(c).includes('regrade request'))!;
    expect(text(clause)).toBe("You've got 2 open regrade requests on your assignments.");
    expect(clause.chip).toEqual({ label: 'Review requests', href: REGRADE_HREF });
  });

  it('uses singular phrasing for exactly one open regrade request', () => {
    const { clauses } = generate([], [regradeItem()]);
    const clause = clauses.find(c => text(c).includes('regrade request'))!;
    expect(text(clause)).toBe("You've got 1 open regrade request on your assignments.");
  });

  it('says "all caught up" when the queue is empty but something has been due', () => {
    const { clauses } = generate([], [], [], true);
    expect(clauses.some(c => text(c) === "You're all caught up on grading — nice job! ✨")).toBe(
      true
    );
  });

  const essay: WaitingUploadsItem = {
    assignmentId: 'a-1',
    title: 'Essay',
    waiting: 1,
    oldestSubmittedAt: NOW.subtract(2, 'day').toISOString(),
    href: '/assistant/cs31/handins/a-1?from=dashboard',
  };

  it('is not caught up while a file upload waits, and links to it', () => {
    const { clauses } = generate([], [], [], true, [essay]);
    expect(clauses.map(text)).toEqual(['1 file upload is waiting for a grade in Essay.']);
    expect(clauses[0]!.chip).toEqual({ label: 'Grade Essay', href: essay.href });
  });

  it('counts the uploads of every assignment, naming the one waiting longest', () => {
    const lab = { ...essay, assignmentId: 'a-2', title: 'Lab', waiting: 3 };
    const { clauses } = generate([], [], [], true, [essay, lab]);
    expect(clauses.map(text)).toEqual([
      '4 file uploads are waiting for a grade in Essay and 1 other assignment.',
    ]);
  });

  it('shows both the queue and the uploads even when the sentences are long', () => {
    const { clauses } = generate(
      [1, 2, 3, 4, 5].map(n => queueItem({ repositoryAssignmentId: `r-${n}` })),
      [],
      [
        event({ title: `Lecture 12: ${'Dynamic programming '.repeat(6)}` }),
        event({ id: 'e2', title: 'Midterm: Trees and graphs', event_type: 'ASSESSMENT' }),
      ],
      true,
      [{ ...essay, title: 'Problem set 4: recursion and trees, with a written part' }]
    );
    const all = clauses.map(text).join(' ');
    expect(all).toContain('5 submissions');
    expect(all).toContain('1 file upload is waiting');
  });

  it('says nothing about grading when the queue is empty and nothing has been due yet', () => {
    const { clauses } = generate([], [], [], false);
    expect(clauses.some(c => text(c).toLowerCase().includes('caught up'))).toBe(false);
  });

  it('omits "all caught up" when the queue itself has work', () => {
    const { clauses } = generate([queueItem()], [], [], true);
    expect(clauses.some(c => text(c).includes('caught up'))).toBe(false);
  });

  it('omits "all caught up" when the queue is empty but a regrade request of this grader\'s own is still open', () => {
    const { clauses } = generate([], [regradeItem()], [], true);
    expect(clauses.some(c => text(c).includes('caught up'))).toBe(false);
    expect(clauses.some(c => text(c).includes('open regrade request'))).toBe(true);
  });
});

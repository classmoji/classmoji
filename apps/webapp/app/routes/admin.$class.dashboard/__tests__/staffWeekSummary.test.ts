import { describe, it, expect } from 'vitest';
import dayjs from 'dayjs';
import type { WeekEvent } from '~/components/features/dashboard/daybook/WeeklyCalendarCard';
import type { DaybookEvent } from '~/components/features/dashboard/daybook/daybook';
import type { WeekSummaryClause } from '~/components/features/dashboard/daybook/weekSummary';
import type { WaitingUploadsItem } from '~/components/features/dashboard/daybook/weekSummaryShared';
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

const daybookEvent = (overrides: Partial<DaybookEvent> = {}): DaybookEvent => ({
  id: 'e1',
  title: 'Event',
  start_time: '2026-12-01T18:00:00',
  event_type: 'LECTURE',
  resources: [],
  ...overrides,
});

const text = (clause: WeekSummaryClause) => clause.segments.map(s => s.text).join('');

const generate = (
  needsAttentionCount = 0,
  openRegradeRequests = 0,
  unpublishedSoon: UnpublishedSoonItem[] | null = null,
  calendarEvents: WeekEvent[] = [],
  hasPastDueAssignment = false,
  daybookEvents: DaybookEvent[] = [],
  waitingUploads: WaitingUploadsItem[] | null = []
) =>
  generateStaffWeekSummary(
    needsAttentionCount,
    waitingUploads,
    openRegradeRequests,
    unpublishedSoon,
    calendarEvents,
    daybookEvents,
    GRADING_HREF,
    REGRADE_HREF,
    UNPUBLISHED_HREF,
    hasPastDueAssignment,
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
      event({
        title: 'Midterm: Loops',
        event_type: 'ASSESSMENT',
        start_time: '2026-12-01T14:00:00',
      }),
    ]);
    const clause = clauses.find(c => text(c).includes('midterm'))!;
    expect(text(clause)).toBe("Heads up — there's a midterm on Loops today in class.");
    expect(clause.chip).toBeNull();
  });

  it('phrases a later-in-week assessment as "later this week"', () => {
    const { clauses } = generate(0, 0, null, [
      event({
        title: 'Midterm: Loops',
        event_type: 'ASSESSMENT',
        start_time: '2026-12-04T14:00:00',
      }),
    ]);
    const clause = clauses.find(c => text(c).includes('midterm'))!;
    expect(text(clause)).toBe("Heads up — there's a midterm on Loops later this week.");
  });

  it('drops "on <title>" when an assessment title is nothing but the label itself (no topic)', () => {
    const { clauses } = generate(0, 0, null, [
      event({ title: 'Midterm 1', event_type: 'ASSESSMENT', start_time: '2026-12-01T14:00:00' }),
    ]);
    const clause = clauses.find(c => text(c).includes('midterm'))!;
    expect(text(clause)).toBe("Heads up — there's a midterm today.");
  });

  it('puts the assessment callout right after the lead sentence, before needs-attention', () => {
    const { clauses } = generate(5, 0, null, [
      event({ title: 'Recursion basics', start_time: '2026-12-01T10:00:00' }),
      event({
        title: 'Midterm: Recursion',
        event_type: 'ASSESSMENT',
        start_time: '2026-12-01T14:00:00',
      }),
    ]);
    expect(text(clauses[0])).toContain('Recursion basics');
    expect(text(clauses[1])).toContain('Recursion');
    expect(text(clauses[2])).toContain('submissions');
  });

  it('reports the classroom-wide needs-attention count with a chip to the grading queue', () => {
    const { clauses } = generate(5);
    const clause = clauses.find(c => text(c).includes('could use a look'))!;
    expect(text(clause)).toBe('5 submissions could use a look.');
    expect(clause.chip).toEqual({ label: 'Open grading queue', href: GRADING_HREF });
  });

  it('uses singular phrasing for exactly one', () => {
    const { clauses } = generate(1);
    expect(text(clauses[0])).toBe('1 submission could use a look.');
  });

  it('includes the unpublished-soon clause only when the list is non-null and non-empty (OWNER only)', () => {
    expect(generate(0, 0, null).clauses).toHaveLength(0);
    expect(generate(0, 0, []).clauses).toHaveLength(0);
    const { clauses } = generate(0, 0, [{ assignmentId: 'a1', title: 'Quiz 3' }]);
    const clause = clauses.find(c => text(c).includes('published'))!;
    expect(text(clause)).toContain(
      "Don't forget — 1 assignment is due or set to open this week but isn't published yet."
    );
    expect(clause.chip).toEqual({ label: 'Review assignments', href: UNPUBLISHED_HREF });
  });

  it('pluralizes the unpublished-soon clause for more than one', () => {
    const { clauses } = generate(0, 0, [
      { assignmentId: 'a1', title: 'Quiz 3' },
      { assignmentId: 'a2', title: 'Form 1' },
    ]);
    const clause = clauses.find(c => text(c).includes('published'))!;
    expect(text(clause)).toContain(
      "Don't forget — 2 assignments are due or set to open this week but aren't published yet."
    );
  });

  it('reports open regrade requests with a chip to the regrade-requests page', () => {
    const { clauses } = generate(0, 2);
    const clause = clauses.find(c => text(c).includes('regrade request'))!;
    expect(text(clause)).toBe("You've got 2 open regrade requests to look at.");
    expect(clause.chip).toEqual({ label: 'Review requests', href: REGRADE_HREF });
  });

  it('uses singular phrasing for exactly one open regrade request', () => {
    const { clauses } = generate(0, 1);
    const clause = clauses.find(c => text(c).includes('regrade request'))!;
    expect(text(clause)).toBe("You've got 1 open regrade request to look at.");
  });

  it('never mentions at-risk students (dropped per the user correction)', () => {
    const { clauses } = generate(3, 2, [{ assignmentId: 'a1', title: 'Quiz 3' }]);
    expect(clauses.some(c => text(c).toLowerCase().includes('risk'))).toBe(false);
  });

  it('says "all caught up" when the queue is empty but something has been due', () => {
    const { clauses } = generate(0, 0, null, [], true);
    expect(clauses.some(c => text(c) === "You're all caught up on grading — nice job! ✨")).toBe(
      true
    );
  });

  it('says nothing about grading when the queue is empty and nothing has been due yet', () => {
    const { clauses } = generate(0, 0, null, [], false);
    expect(clauses.some(c => text(c).toLowerCase().includes('caught up'))).toBe(false);
  });

  it('omits "all caught up" when the queue itself has work', () => {
    const { clauses } = generate(2, 0, null, [], true);
    expect(clauses.some(c => text(c).includes('caught up'))).toBe(false);
  });

  it('omits "all caught up" when the queue is empty but a regrade request is still open', () => {
    const { clauses } = generate(0, 1, null, [], true);
    expect(clauses.some(c => text(c).includes('caught up'))).toBe(false);
    expect(clauses.some(c => text(c).includes('open regrade request'))).toBe(true);
  });

  describe('file uploads waiting for a grade', () => {
    const essay: WaitingUploadsItem = {
      assignmentId: 'h-1',
      title: 'Essay',
      waiting: 2,
      oldestSubmittedAt: '2026-11-28T12:00:00',
      href: '/admin/cs31/handins/h-1?from=dashboard',
    };
    const lab = { ...essay, assignmentId: 'h-2', title: 'Lab report', waiting: 1 };
    const caughtUp = (clauses: WeekSummaryClause[]) =>
      clauses.some(c => text(c).includes('caught up'));

    it('names them, links to the longest waiting, and never says caught up', () => {
      const { clauses } = generate(0, 0, null, [], true, [], [essay, lab]);
      expect(clauses).toHaveLength(1);
      expect(text(clauses[0])).toBe(
        '3 file uploads are waiting for a grade in Essay and 1 other assignment.'
      );
      expect(clauses[0].chip).toEqual({ label: 'Grade Essay', href: essay.href });
    });

    it('share the repository queue sentence when both have work', () => {
      const { clauses } = generate(5, 0, null, [], true, [], [lab]);
      expect(clauses.map(text)).toEqual([
        '5 submissions could use a look, and 1 file upload is waiting for a grade.',
      ]);
      expect(clauses[0].chip).toEqual({ label: 'Open grading queue', href: GRADING_HREF });
    });

    // A class today with a draft linked, and an assessment this week: three sentences first.
    const busyWeek = [
      event({ title: 'Recursion basics' }),
      event({ id: 'e2', title: 'Midterm: Recursion', event_type: 'ASSESSMENT' }),
    ];
    const draft = daybookEvent({
      resources: [{ kind: 'page', id: 'p1', title: 'Lecture Slides', is_draft: true }],
    });

    it('are still named in a busy week, with or without repository work', () => {
      for (const submissions of [0, 5]) {
        const { clauses } = generate(submissions, 2, null, busyWeek, true, [draft], [essay]);
        expect(clauses).toHaveLength(4);
        expect(text(clauses[3])).toContain('2 file uploads');
      }
    });

    it('are still named when the sentences before them are long', () => {
      const longWeek = [
        event({ title: 'Lecture 12: Dynamic programming and memoization' }),
        event({ id: 'e2', title: 'Midterm: Trees and graphs', event_type: 'ASSESSMENT' }),
      ];
      const longDraft = daybookEvent({
        resources: [
          {
            kind: 'page',
            id: 'p1',
            title: 'Lecture 12 slides: dynamic programming',
            is_draft: true,
          },
        ],
      });
      const long = { ...essay, title: 'Problem set 4: recursion and trees, with a written part' };
      for (const submissions of [0, 5]) {
        const { clauses } = generate(
          submissions,
          2,
          null,
          longWeek,
          true,
          [longDraft],
          [long, lab]
        );
        // The lead sentence stays first and the uploads keep their own place, last.
        expect(text(clauses[0])).toContain('Lecture 12');
        expect(text(clauses.at(-1)!)).toContain('3 file uploads');
      }
    });

    it('that could not be read never become "caught up"', () => {
      expect(caughtUp(generate(0, 0, null, [], true, [], null).clauses)).toBe(false);
      expect(caughtUp(generate(0, 0, null, [], true, [], []).clauses)).toBe(true);
    });
  });

  it("flags a draft linked to today's class, ranked right after the lead sentence", () => {
    const { clauses } = generate(0, 0, null, [event({ title: 'Recursion basics' })], false, [
      daybookEvent({
        title: 'Recursion basics',
        start_time: '2026-12-01T18:00:00',
        resources: [{ kind: 'page', id: 'p1', title: 'Lecture Slides', is_draft: true }],
      }),
    ]);
    expect(text(clauses[0])).toContain('Recursion basics');
    expect(text(clauses[1])).toBe(
      "Heads up — Lecture Slides is linked to today's class but is still a draft."
    );
    expect(clauses[1].chip).toBeNull();
  });

  it("flags a draft linked to tomorrow's class when nothing meets today", () => {
    const { clauses } = generate(0, 0, null, [], false, [
      daybookEvent({
        start_time: '2026-12-02T18:00:00',
        resources: [{ kind: 'slide', id: 's1', title: 'Deck 2', is_draft: true }],
      }),
    ]);
    expect(text(clauses[0])).toBe(
      "Heads up — Deck 2 is linked to tomorrow's class but is still a draft."
    );
  });

  it('says nothing when the nearest class has no draft linked', () => {
    const { clauses } = generate(0, 0, null, [], false, [
      daybookEvent({
        start_time: '2026-12-01T18:00:00',
        resources: [{ kind: 'page', id: 'p1', title: 'Published Notes', is_draft: false }],
      }),
    ]);
    expect(clauses.some(c => text(c).includes('still a draft'))).toBe(false);
  });

  it('ignores a draft linked to a class beyond today or tomorrow', () => {
    const { clauses } = generate(0, 0, null, [], false, [
      daybookEvent({
        start_time: '2026-12-04T18:00:00',
        resources: [{ kind: 'page', id: 'p1', title: 'Later Notes', is_draft: true }],
      }),
    ]);
    expect(clauses.some(c => text(c).includes('still a draft'))).toBe(false);
  });
});

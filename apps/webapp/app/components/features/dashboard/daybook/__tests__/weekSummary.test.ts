import { describe, it, expect } from 'vitest';
import dayjs from 'dayjs';
import type { StudentCourseworkRow } from '@classmoji/services';
import {
  generateWeekSummary,
  type RecentlyGradedItem,
  type WeekSummaryClause,
} from '../weekSummary';
import type { WeekEvent } from '../WeeklyCalendarCard';

// Tuesday, so "today"/"tomorrow"/"later this week" all land inside one week
// (Sun Nov 29 – Sat Dec 5) without crossing a week boundary.
const NOW = dayjs('2026-12-01T12:00:00');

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

const event = (overrides: Partial<WeekEvent> = {}): WeekEvent => ({
  id: 'e1',
  title: 'Event',
  start_time: '2026-12-01T18:00:00',
  event_type: 'LECTURE',
  is_deadline: false,
  ...overrides,
});

const graded = (overrides: Partial<RecentlyGradedItem> = {}): RecentlyGradedItem => ({
  assignmentId: 'g1',
  title: 'Graded assignment',
  gradedAt: NOW.toISOString(),
  href: '/student/cs31/assignments?assignment=g1',
  ...overrides,
});

const text = (clause: WeekSummaryClause) => clause.segments.map(s => s.text).join('');
const emphasized = (clause: WeekSummaryClause) =>
  clause.segments.filter(s => s.emphasis).map(s => s.text);

describe('generateWeekSummary — today-in-class', () => {
  it("leads with today's lecture/lab", () => {
    const result = generateWeekSummary(
      [],
      [],
      [event({ title: 'Hash maps', event_type: 'LECTURE', start_time: '2026-12-01T18:00:00' })],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toBe("We're covering Hash maps today in class.");
    expect(emphasized(result.clauses[0])).toEqual(['Hash maps']);
    expect(result.clauses[0].chip).toBeNull();
  });

  it("falls back to tomorrow's meeting when none meets today", () => {
    const result = generateWeekSummary(
      [],
      [],
      [event({ title: 'Trees', event_type: 'LAB', start_time: '2026-12-02T18:00:00' })],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toBe("We're covering Trees tomorrow in class.");
  });

  it('names a meeting later this week, not just today or tomorrow', () => {
    const result = generateWeekSummary(
      [],
      [],
      [event({ title: 'Later', event_type: 'LECTURE', start_time: '2026-12-04T18:00:00' })],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toBe("We're covering Later Friday in class.");
  });

  it('omits the clause when nothing meets this week', () => {
    const result = generateWeekSummary(
      [],
      [],
      [event({ title: 'Next week', event_type: 'LECTURE', start_time: '2026-12-08T18:00:00' })],
      [],
      NOW
    );
    expect(result.clauses).toHaveLength(0);
  });

  it('drops the "we\'re covering X" framing when the title names no topic at all', () => {
    const lecture = generateWeekSummary(
      [],
      [],
      [event({ title: 'Lecture', event_type: 'LECTURE', start_time: '2026-12-01T18:00:00' })],
      [],
      NOW
    );
    expect(text(lecture.clauses[0])).toBe("You've got class today.");

    const weekLecture = generateWeekSummary(
      [],
      [],
      [
        event({
          title: 'Week 1 Lecture',
          event_type: 'LECTURE',
          start_time: '2026-12-02T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(text(weekLecture.clauses[0])).toBe("You've got class tomorrow.");

    const classNumber = generateWeekSummary(
      [],
      [],
      [event({ title: 'Class 1', event_type: 'LAB', start_time: '2026-12-04T18:00:00' })],
      [],
      NOW
    );
    expect(text(classNumber.clauses[0])).toBe("You've got class Friday.");

    const weekOnly = generateWeekSummary(
      [],
      [],
      [event({ title: 'Week 1', event_type: 'LECTURE', start_time: '2026-12-01T18:00:00' })],
      [],
      NOW
    );
    expect(text(weekOnly.clauses[0])).toBe("You've got class today.");
  });

  it('still bolds a real topic even alongside a meeting number ("Lecture 3: Recursion")', () => {
    const result = generateWeekSummary(
      [],
      [],
      [
        event({
          title: 'Lecture 3: Recursion',
          event_type: 'LECTURE',
          start_time: '2026-12-01T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toBe("We're covering Lecture 3: Recursion today in class.");
  });

  it('ignores OFFICE_HOURS and ASSESSMENT events for this clause', () => {
    const result = generateWeekSummary(
      [],
      [],
      [
        event({
          title: 'Office hours',
          event_type: 'OFFICE_HOURS',
          start_time: '2026-12-01T18:00:00',
        }),
        event({ title: 'Quiz', event_type: 'ASSESSMENT', start_time: '2026-12-01T19:00:00' }),
      ],
      [],
      NOW
    );
    expect(result.clauses.some(c => text(c).startsWith("We're covering"))).toBe(false);
  });
});

describe('generateWeekSummary — assessment callout', () => {
  it('never folds into the today-in-class clause, even when both are today', () => {
    const result = generateWeekSummary(
      [],
      [],
      [
        event({
          id: 'lec',
          title: 'Hash maps',
          event_type: 'LECTURE',
          start_time: '2026-12-01T16:00:00',
        }),
        event({
          id: 'quiz',
          title: 'Trees',
          event_type: 'ASSESSMENT',
          start_time: '2026-12-01T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(result.clauses).toHaveLength(2);
    expect(text(result.clauses[1])).toBe("Heads up — there's a quiz on Trees today in class.");
  });

  it('uses "Later this week" wording for an assessment that is not today', () => {
    const result = generateWeekSummary(
      [],
      [],
      [
        event({
          title: 'Trees & Traversal',
          event_type: 'ASSESSMENT',
          start_time: '2026-12-04T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toBe(
      "Heads up — there's a quiz on Trees & Traversal later this week."
    );
  });

  it('pulls a recognized label off the title so the sentence says "a midterm" instead of "a quiz", and drops the label from the bolded title', () => {
    const result = generateWeekSummary(
      [],
      [],
      [
        event({
          title: 'Midterm: Loops & Recursion',
          event_type: 'ASSESSMENT',
          start_time: '2026-12-01T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toBe(
      "Heads up — there's a midterm on Loops & Recursion today in class."
    );
  });

  it('recognizes "Final Exam", "Exam" (with "an"), and "Test" labels too', () => {
    const finalExam = generateWeekSummary(
      [],
      [],
      [
        event({
          title: 'Final Exam: Everything',
          event_type: 'ASSESSMENT',
          start_time: '2026-12-01T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(text(finalExam.clauses[0])).toBe(
      "Heads up — there's a final exam on Everything today in class."
    );

    const exam = generateWeekSummary(
      [],
      [],
      [
        event({
          title: 'Exam: Everything',
          event_type: 'ASSESSMENT',
          start_time: '2026-12-01T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(text(exam.clauses[0])).toBe("Heads up — there's an exam on Everything today in class.");

    const test = generateWeekSummary(
      [],
      [],
      [
        event({
          title: 'Test - Everything',
          event_type: 'ASSESSMENT',
          start_time: '2026-12-01T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(text(test.clauses[0])).toBe("Heads up — there's a test on Everything today in class.");
  });

  it('falls back to "a quiz" and the title as given when no recognized label is found', () => {
    const result = generateWeekSummary(
      [],
      [],
      [
        event({
          title: 'Loops & Recursion',
          event_type: 'ASSESSMENT',
          start_time: '2026-12-01T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toBe(
      "Heads up — there's a quiz on Loops & Recursion today in class."
    );
  });

  it('drops "on <title>" when an assessment title is nothing but a recognized label (e.g. "Midterm 1", "Final Exam") — no topic to name', () => {
    const midterm = generateWeekSummary(
      [],
      [],
      [event({ title: 'Midterm 1', event_type: 'ASSESSMENT', start_time: '2026-12-01T18:00:00' })],
      [],
      NOW
    );
    expect(text(midterm.clauses[0])).toBe("Heads up — there's a midterm today.");

    const tomorrow = generateWeekSummary(
      [],
      [],
      [event({ title: 'Quiz', event_type: 'ASSESSMENT', start_time: '2026-12-02T18:00:00' })],
      [],
      NOW
    );
    expect(text(tomorrow.clauses[0])).toBe("Heads up — there's a quiz tomorrow.");

    const finalExam = generateWeekSummary(
      [],
      [],
      [event({ title: 'Final Exam', event_type: 'ASSESSMENT', start_time: '2026-12-04T18:00:00' })],
      [],
      NOW
    );
    expect(text(finalExam.clauses[0])).toBe("Heads up — there's a final exam Friday.");
  });

  it('has no chip — no study-guide link field exists on an assessment event today', () => {
    const result = generateWeekSummary(
      [],
      [],
      [event({ title: 'Trees', event_type: 'ASSESSMENT', start_time: '2026-12-01T18:00:00' })],
      [],
      NOW
    );
    expect(result.clauses[0].chip).toBeNull();
  });

  it('ignores an assessment outside this week', () => {
    const result = generateWeekSummary(
      [],
      [],
      [event({ title: 'Next week', event_type: 'ASSESSMENT', start_time: '2026-12-08T18:00:00' })],
      [],
      NOW
    );
    expect(result.clauses).toHaveLength(0);
  });
});

describe('generateWeekSummary — due soon', () => {
  it('reminds to submit, never claims "not started"', () => {
    const result = generateWeekSummary(
      [
        row({
          assignmentId: 'ps4',
          title: 'Problem Set 4',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-02T23:59:00',
          href: '/student/cs31/assignments?assignment=ps4',
        }),
      ],
      [],
      [],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toBe("Don't forget — Problem Set 4 is due tomorrow.");
    expect(result.clauses[0].chip).toEqual({
      label: 'Submit Problem Set 4',
      href: '/student/cs31/assignments?assignment=ps4',
    });
  });

  it('ranks soonest first and caps at 2', () => {
    const result = generateWeekSummary(
      [
        row({
          assignmentId: 'a',
          title: 'Later',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-04T12:00:00',
        }),
        row({
          assignmentId: 'b',
          title: 'Soonest',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-01T12:00:00',
        }),
        row({
          assignmentId: 'c',
          title: 'Middle',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-02T12:00:00',
        }),
      ],
      [],
      [],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toContain("Don't forget — Soonest");
    expect(text(result.clauses[1])).toBe('Middle is due tomorrow too.');
    expect(text(result.clauses[2])).toContain('Later');
  });

  it('excludes anything not NOT_SUBMITTED, and anything already past due', () => {
    const result = generateWeekSummary(
      [
        row({
          title: 'Submitted already',
          status: 'SUBMITTED',
          done: true,
          deadline: '2026-12-02T12:00:00',
        }),
        row({ title: 'Overdue', status: 'NOT_SUBMITTED', deadline: '2026-11-30T12:00:00' }),
      ],
      [],
      [],
      [],
      NOW
    );
    // No reminder for either; with nothing else to say, the finished one is
    // named as finished.
    expect(result.clauses.map(text)).toEqual([
      "Submitted already is due tomorrow, and you've finished it.",
    ]);
    expect(result.clauses[0].chip).toBeNull();
  });

  it('omits the chip when the row has no href', () => {
    const result = generateWeekSummary(
      [
        row({
          title: 'No link',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-02T12:00:00',
          href: null,
        }),
      ],
      [],
      [],
      [],
      NOW
    );
    expect(result.clauses[0].chip).toBeNull();
  });
});

describe('generateWeekSummary — grades just released', () => {
  it('announces a grade from within the last few days', () => {
    const result = generateWeekSummary(
      [],
      [graded({ title: 'Lab 5', gradedAt: NOW.subtract(2, 'day').toISOString() })],
      [],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toBe('Grades for Lab 5 were just released.');
    expect(result.clauses[0].chip?.label).toBe('View grades for Lab 5');
  });

  it('ignores a grade released more than ~4 days ago', () => {
    const result = generateWeekSummary(
      [],
      [graded({ gradedAt: NOW.subtract(10, 'day').toISOString() })],
      [],
      [],
      NOW
    );
    expect(result.clauses).toHaveLength(0);
  });

  it('omits the chip when there is no href', () => {
    const result = generateWeekSummary([], [graded({ href: null })], [], [], NOW);
    expect(result.clauses[0].chip).toBeNull();
  });
});

describe('generateWeekSummary — needs a team', () => {
  it('names the self-formed module and links to the team page', () => {
    const result = generateWeekSummary(
      [],
      [],
      [],
      [{ moduleTitle: 'Final Project', href: '/student/cs31/repos/final-project/team' }],
      NOW
    );
    expect(text(result.clauses[0])).toBe("Don't forget to choose a team for Final Project.");
    expect(result.clauses[0].chip).toEqual({
      label: 'Choose a team',
      href: '/student/cs31/repos/final-project/team',
    });
  });

  it('is empty when nothing needs a team', () => {
    const result = generateWeekSummary([], [], [], [], NOW);
    expect(result.clauses).toHaveLength(0);
  });
});

describe('generateWeekSummary — opens/due later', () => {
  it('fills with a due-later assignment beyond the due-soon cap of 2', () => {
    const result = generateWeekSummary(
      [
        row({
          assignmentId: 'a',
          title: 'First',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-01T12:00:00',
        }),
        row({
          assignmentId: 'b',
          title: 'Second',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-02T12:00:00',
        }),
        row({
          assignmentId: 'c',
          title: 'Problem Set 5',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-05T12:00:00',
          href: '/student/cs31/assignments?assignment=c',
        }),
      ],
      [],
      [],
      [],
      NOW
    );
    const fillerClause = result.clauses.find(c => text(c).includes('Problem Set 5'))!;
    expect(text(fillerClause)).toBe('Problem Set 5 is due Saturday.');
    expect(fillerClause.chip).toEqual({
      label: 'Open Problem Set 5',
      href: '/student/cs31/assignments?assignment=c',
    });
  });

  it('includes a SCHEDULED assignment opening later this week, with no chip', () => {
    const result = generateWeekSummary(
      [
        row({
          title: 'Module 6',
          status: 'SCHEDULED',
          opensAt: '2026-12-03T12:00:00',
        }),
      ],
      [],
      [],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toBe('Module 6 opens Thursday.');
    expect(result.clauses[0].chip).toBeNull();
  });
});

describe('generateWeekSummary — composition', () => {
  it('caps at 4 clauses even when every clause type qualifies', () => {
    const result = generateWeekSummary(
      [
        row({
          assignmentId: 'a',
          title: 'Due A',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-01T12:00:00',
        }),
        row({
          assignmentId: 'b',
          title: 'Due B',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-02T12:00:00',
        }),
        row({
          assignmentId: 'c',
          title: 'Due C',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-03T12:00:00',
        }),
        row({ title: 'Opens D', status: 'SCHEDULED', opensAt: '2026-12-04T12:00:00' }),
      ],
      [graded({ title: 'Graded E' })],
      [
        event({
          id: 'lec',
          title: 'Meeting',
          event_type: 'LECTURE',
          start_time: '2026-12-01T16:00:00',
        }),
        event({
          id: 'quiz',
          title: 'Assessment',
          event_type: 'ASSESSMENT',
          start_time: '2026-12-01T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(result.clauses.length).toBeLessThanOrEqual(4);
  });

  it('keeps clause priority order: meeting, assessment, due-soon, then fillers', () => {
    const result = generateWeekSummary(
      [row({ title: 'Due A', status: 'NOT_SUBMITTED', deadline: '2026-12-01T12:00:00' })],
      [graded({ title: 'Graded B' })],
      [
        event({
          id: 'lec',
          title: 'Meeting',
          event_type: 'LECTURE',
          start_time: '2026-12-01T16:00:00',
        }),
        event({
          id: 'quiz',
          title: 'Assessment',
          event_type: 'ASSESSMENT',
          start_time: '2026-12-01T18:00:00',
        }),
      ],
      [],
      NOW
    );
    expect(text(result.clauses[0])).toContain('Meeting');
    expect(text(result.clauses[1])).toContain('Assessment');
    expect(text(result.clauses[2])).toContain('Due A');
    expect(text(result.clauses[3])).toContain('Graded B');
  });

  it('trims lower-priority clauses once the character budget is exceeded, but always keeps the first', () => {
    const longTitle = 'A'.repeat(150);
    const result = generateWeekSummary(
      [],
      [],
      [
        event({
          id: 'lec',
          title: longTitle,
          event_type: 'LECTURE',
          start_time: '2026-12-01T16:00:00',
        }),
        event({
          id: 'quiz',
          title: 'B'.repeat(150),
          event_type: 'ASSESSMENT',
          start_time: '2026-12-01T18:00:00',
        }),
      ],
      [],
      NOW
    );
    // Both clauses individually are long; the budget keeps the paragraph from
    // growing unbounded by stopping after the first once it's already over.
    expect(result.clauses).toHaveLength(1);
    expect(text(result.clauses[0])).toContain(longTitle);
  });

  it('returns no clauses when nothing qualifies, for the caller to render its own quiet state', () => {
    const result = generateWeekSummary([], [], [], [], NOW);
    expect(result.clauses).toEqual([]);
  });
});

describe('generateWeekSummary — a learner with no git account', () => {
  const needsGit = (overrides: Partial<StudentCourseworkRow> = {}) => ({
    ...row({ title: 'Lab 1', status: 'NOT_SUBMITTED', deadline: '2026-12-02T23:59:00' }),
    ...overrides,
    needsGitAccount: true,
  });

  it('says why, without asking for it, when that is the only work due this week', () => {
    const { clauses } = generateWeekSummary([needsGit()], [], [], [], NOW);
    expect(clauses.map(text)).toEqual([
      'Lab 1 is due tomorrow, but it needs a Github or Gitlab account.',
    ]);
    expect(clauses[0].chip).toBeNull();
  });

  it('leaves it to the daybook card when there is anything else to say', () => {
    const { clauses } = generateWeekSummary(
      [
        needsGit(),
        needsGit({
          title: 'Lab 2',
          status: 'SCHEDULED',
          deadline: null,
          opensAt: '2026-12-03T09:00:00',
        }),
      ],
      [],
      [],
      [],
      NOW
    );
    expect(clauses.map(text).join(' ')).not.toContain('Lab 1');
    expect(clauses.map(text).join(' ')).toContain('Lab 2 opens');
  });
});

describe('generateWeekSummary — never empty while something is due this week', () => {
  it('names a quiz not started yet, which no other clause covers', () => {
    const { clauses } = generateWeekSummary(
      [
        row({
          type: 'QUIZ',
          title: 'Quiz 3',
          status: 'NOT_STARTED',
          deadline: '2026-12-02T23:59:00',
          href: '/student/cs31/quizzes/q3',
        }),
      ],
      [],
      [],
      [],
      NOW
    );
    expect(clauses.map(text)).toEqual(['Quiz 3 is due tomorrow.']);
    expect(clauses[0].chip).toEqual({ label: 'Open Quiz 3', href: '/student/cs31/quizzes/q3' });
  });

  it('says so when what is due is already done, after what is not', () => {
    const { clauses } = generateWeekSummary(
      [
        row({ title: 'Lab 0', done: true, status: 'SUBMITTED', deadline: '2026-12-01T23:59:00' }),
        row({
          type: 'QUIZ',
          title: 'Quiz 3',
          status: 'NOT_STARTED',
          deadline: '2026-12-02T23:59:00',
        }),
      ],
      [],
      [],
      [],
      NOW
    );
    expect(clauses.map(text)).toEqual([
      'Quiz 3 is due tomorrow.',
      "Lab 0 is due today, and you've finished it.",
    ]);
  });

  it('never says a form or quiz that closed unanswered was finished', () => {
    const { clauses } = generateWeekSummary(
      [
        row({
          type: 'FORM',
          title: 'Survey',
          done: true,
          status: 'CLOSED',
          deadline: '2026-12-01T12:00:00',
          href: 'https://pages.test/cs31/forms/survey',
        }),
      ],
      [],
      [],
      [],
      NOW
    );
    expect(clauses.map(text)).toEqual(['Survey is closed.']);
    expect(clauses[0].chip).toBeNull();
  });

  it('names work the learner can do before work that needs a git account', () => {
    const lab = (title: string, deadline: string) => ({
      ...row({ title, status: 'PREPARING', deadline }),
      needsGitAccount: true,
    });
    const { clauses } = generateWeekSummary(
      [
        lab('Lab 1', '2026-12-01T23:59:00'),
        lab('Lab 2', '2026-12-02T23:59:00'),
        row({
          type: 'QUIZ',
          title: 'Quiz 1',
          status: 'NOT_STARTED',
          deadline: '2026-12-03T23:59:00',
        }),
      ],
      [],
      [],
      [],
      NOW
    );
    expect(clauses.map(text)).toEqual([
      'Quiz 1 is due Thursday.',
      'Lab 1 is due today, but it needs a Github or Gitlab account.',
    ]);
  });

  it('stays quiet when nothing is due before the week ends', () => {
    const { clauses } = generateWeekSummary(
      [row({ title: 'Lab 9', status: 'NOT_STARTED', deadline: '2026-12-20T23:59:00' })],
      [],
      [],
      [],
      NOW
    );
    expect(clauses).toEqual([]);
  });
});

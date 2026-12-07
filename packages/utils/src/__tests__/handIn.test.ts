import { describe, expect, it } from 'vitest';
import {
  HANDIN_FILENAME_MAX_CHARS,
  handInGradeItem,
  handInLateHours,
  normalizeHandInText,
  safeHandInFilename,
} from '../handIn.ts';
import { openToStudents, scheduledForStudents } from '../assignmentVisibility.ts';

const HOUR = 3_600_000;
const now = new Date('2026-12-07T12:00:00Z');
const scale = { star: 100, thumbsup: 80 };
const assignment = (over: Record<string, unknown> = {}) => ({
  id: 'a1',
  type: 'SUBMISSION',
  module_id: 'm1',
  weight: 10,
  is_published: true,
  release_at: null,
  student_deadline: new Date(now.getTime() - 3 * HOUR),
  ...over,
});

describe('hand-in text and file names', () => {
  it('normalizes line endings, drops NUL and trailing space', () => {
    expect(normalizeHandInText('a\r\nb\rc\u0000  \n')).toBe('a\nb\nc');
  });

  it('keeps the base name only, without control characters or quotes, bounded and never empty', () => {
    expect(safeHandInFilename('../../etc/pass"wd')).toBe('passwd');
    expect(safeHandInFilename('C:\\Users\\me\\essay.pdf')).toBe('essay.pdf');
    expect(safeHandInFilename('a\u0007\nb.txt')).toBe('ab.txt');
    expect(safeHandInFilename('')).toBe('file');
    expect(safeHandInFilename(null)).toBe('file');
    expect(safeHandInFilename('x'.repeat(500) + '.txt')).toHaveLength(HANDIN_FILENAME_MAX_CHARS);
  });
});

describe('handInLateHours', () => {
  it('counts whole hours past the deadline plus the hours bought, never below zero', () => {
    const deadline = new Date(now.getTime() - 3.5 * HOUR);
    expect(handInLateHours({ submittedAt: now, deadline })).toBe(3);
    expect(handInLateHours({ submittedAt: now, deadline, extensionHours: 2 })).toBe(1);
    expect(handInLateHours({ submittedAt: now, deadline, extensionHours: 10 })).toBe(0);
    expect(handInLateHours({ submittedAt: now, deadline: null })).toBe(0);
  });
});

describe('hand-in visibility', () => {
  it('opens at release like any assignment and is scheduled before it', () => {
    const later = assignment({ release_at: new Date(now.getTime() + HOUR) });
    expect(openToStudents(later, now, { quizzesVisible: false })).toBe(false);
    expect(scheduledForStudents(later, now, { quizzesVisible: false })).toBe(true);
    expect(openToStudents(assignment(), now, { quizzesVisible: false })).toBe(true);
    expect(
      openToStudents(assignment({ is_published: false }), now, {
        quizzesVisible: false,
      })
    ).toBe(false);
  });
});

describe('handInGradeItem', () => {
  it('counts the graded emoji less the late penalty', () => {
    const item = handInGradeItem({
      assignment: assignment(),
      submission: {
        submitted_at: now,
        grade_emoji: 'star',
        is_late_override: false,
      },
      latePenaltyPerHour: 2,
      emojiScale: scale,
      now,
    });
    expect(item).toMatchObject({
      grade: 94,
      raw_grade: 100,
      late_hours: 3,
      counts_as_zero: false,
    });
  });

  it('counts the full grade when the late penalty is waived', () => {
    const item = handInGradeItem({
      assignment: assignment(),
      submission: {
        submitted_at: now,
        grade_emoji: 'thumbsup',
        is_late_override: true,
      },
      latePenaltyPerHour: 2,
      emojiScale: scale,
      now,
    });
    expect(item).toMatchObject({ grade: 80, late_hours: 0, late_waived: true });
  });

  it('is pending while ungraded or graded off the scale', () => {
    const base = { assignment: assignment(), emojiScale: scale, now };
    expect(
      handInGradeItem({
        ...base,
        submission: {
          submitted_at: now,
          grade_emoji: null,
          is_late_override: false,
        },
      })
    ).toBeNull();
    expect(
      handInGradeItem({
        ...base,
        submission: {
          submitted_at: now,
          grade_emoji: 'gone',
          is_late_override: false,
        },
      })
    ).toBeNull();
  });

  it('counts a zero for nothing handed in once the deadline (plus hours bought) has passed', () => {
    expect(
      handInGradeItem({
        assignment: assignment(),
        submission: null,
        emojiScale: scale,
        now,
      })
    ).toMatchObject({
      grade: 0,
      counts_as_zero: true,
    });
    expect(
      handInGradeItem({
        assignment: assignment(),
        submission: null,
        extensionHours: 5,
        emojiScale: scale,
        now,
      })
    ).toBeNull();
    expect(
      handInGradeItem({
        assignment: assignment({ student_deadline: null }),
        submission: null,
        emojiScale: scale,
        now,
      })
    ).toBeNull();
  });

  it('counts nothing for another type or an assignment not open', () => {
    const graded = {
      submitted_at: now,
      grade_emoji: 'star',
      is_late_override: false,
    };
    expect(
      handInGradeItem({
        assignment: assignment({ type: 'REPO' }),
        submission: graded,
        emojiScale: scale,
        now,
      })
    ).toBeNull();
    expect(
      handInGradeItem({
        assignment: assignment({ is_published: false }),
        submission: graded,
        emojiScale: scale,
        now,
      })
    ).toBeNull();
  });
});

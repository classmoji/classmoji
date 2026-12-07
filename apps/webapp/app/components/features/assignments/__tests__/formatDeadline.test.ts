import { describe, it, expect } from 'vitest';
import dayjs from 'dayjs';
import { formatDeadline } from '../formatDeadline';

const now = dayjs('2026-09-23T12:00:00');

describe('formatDeadline', () => {
  it('never calls a completed (submitted) row overdue: the weekday, date and time classmoji uses everywhere else', () => {
    expect(formatDeadline('2026-09-20T12:00:00', 'completed', now)).toBe('Sun Sep 20, 12:00 PM');
    expect(formatDeadline('2026-09-23T18:00:00', 'completed', now)).toBe('Wed Sep 23, 6:00 PM');
    expect(formatDeadline('2026-09-24T18:00:00', 'completed', now)).toBe('Thu Sep 24, 6:00 PM');
  });

  it('counts down, and past, for a current row, with the time of day', () => {
    expect(formatDeadline('2026-09-20T12:00:00', 'current', now)).toBe(
      'overdue · Sun Sep 20, 12:00 PM'
    );
    expect(formatDeadline('2026-09-23T18:00:00', 'current', now)).toBe('due today, 6:00 PM');
    expect(formatDeadline('2026-09-24T18:00:00', 'current', now)).toBe('due tomorrow, 6:00 PM');
    expect(formatDeadline('2026-10-01T18:00:00', 'current', now)).toBe('Thu Oct 1, 6:00 PM');
  });
});

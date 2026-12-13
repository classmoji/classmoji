import { describe, it, expect } from 'vitest';
import dayjs from 'dayjs';
import type { StudentCourseworkRow } from '@classmoji/services';
import { buildDaybook, type DaybookEvent, type DaybookRepository } from '../daybook';

// Tuesday, so "today"/"tomorrow"/"this week" land predictably.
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

const event = (overrides: Partial<DaybookEvent> = {}): DaybookEvent => ({
  id: 'e1',
  title: 'Event',
  start_time: '2026-12-01T18:00:00',
  event_type: 'LECTURE',
  resources: [],
  ...overrides,
});

const findRow = <T extends { date: string }>(rows: T[], date: string) =>
  rows.find(r => r.date === date)!;

describe('buildDaybook — inclusion rule', () => {
  it('always includes today, even with nothing in either column', () => {
    const result = buildDaybook([], [], [], false, NOW);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toEqual({
      date: '2026-12-01',
      isToday: true,
      content: [],
      assignments: [],
    });
  });

  it('excludes a future date with nothing in either column', () => {
    const result = buildDaybook(
      [],
      [event({ title: 'Lecture', start_time: '2026-12-02T18:00:00' })],
      [],
      false,
      NOW
    );
    expect(result.rows.map(r => r.date)).toEqual(['2026-12-01', '2026-12-02']);
  });

  it('drops a past event entirely — the spine is forward-looking only', () => {
    const result = buildDaybook(
      [],
      [event({ title: 'Yesterday', start_time: '2026-11-30T18:00:00' })],
      [],
      false,
      NOW
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].date).toBe('2026-12-01');
  });

  it('sorts rows ascending by date', () => {
    const result = buildDaybook(
      [],
      [
        event({ id: 'later', start_time: '2026-12-05T18:00:00' }),
        event({ id: 'sooner', start_time: '2026-12-03T18:00:00' }),
      ],
      [],
      false,
      NOW
    );
    expect(result.rows.map(r => r.date)).toEqual(['2026-12-01', '2026-12-03', '2026-12-05']);
  });
});

describe('buildDaybook — content column', () => {
  it('turns a LECTURE/LAB/SECTION event into a meeting card', () => {
    const result = buildDaybook(
      [],
      [event({ title: 'Hash maps', event_type: 'LECTURE' })],
      [],
      false,
      NOW
    );
    expect(findRow(result.rows, '2026-12-01').content).toEqual([
      {
        kind: 'meeting',
        id: 'e1',
        title: 'Hash maps',
        meetingType: 'LECTURE',
        startTime: '2026-12-01T18:00:00',
        resources: [],
      },
    ]);
  });

  it('turns an ASSESSMENT event into an assessment card', () => {
    const result = buildDaybook(
      [],
      [
        event({
          title: 'Quiz 2',
          event_type: 'ASSESSMENT',
          end_time: '2026-12-01T18:30:00',
          location: 'online',
        }),
      ],
      [],
      false,
      NOW
    );
    expect(findRow(result.rows, '2026-12-01').content).toEqual([
      {
        kind: 'assessment',
        id: 'e1',
        title: 'Quiz 2',
        startTime: '2026-12-01T18:00:00',
        endTime: '2026-12-01T18:30:00',
        location: 'online',
      },
    ]);
  });

  it('leaves out OFFICE_HOURS, same exclusion as the week-strip', () => {
    const result = buildDaybook([], [event({ event_type: 'OFFICE_HOURS' })], [], false, NOW);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].content).toEqual([]);
  });
});

describe('buildDaybook — assignments column', () => {
  it('creates a due card at the deadline date, with its relative-day phrase', () => {
    const result = buildDaybook(
      [row({ title: 'Problem Set 4', deadline: '2026-12-02T23:59:00', href: '/a' })],
      [],
      [],
      false,
      NOW
    );
    expect(findRow(result.rows, '2026-12-02').assignments).toEqual([
      {
        kind: 'due',
        assignmentId: 'a1',
        title: 'Problem Set 4',
        href: '/a',
        relativeDay: 'tomorrow',
        deadline: '2026-12-02T23:59:00',
        done: false,
      },
    ]);
  });

  it('marks a due card done when the row is', () => {
    const result = buildDaybook(
      [row({ deadline: '2026-12-01T23:59:00', done: true })],
      [],
      [],
      false,
      NOW
    );
    expect(findRow(result.rows, '2026-12-01').assignments[0]).toMatchObject({ done: true });
  });

  it('creates an out card at the opening date for a SCHEDULED row', () => {
    const result = buildDaybook(
      [
        row({
          title: 'Problem Set 5',
          status: 'SCHEDULED',
          opensAt: '2026-12-03T12:00:00',
          deadline: '2026-12-07T23:59:00',
          href: '/ps5',
        }),
      ],
      [],
      [],
      false,
      NOW
    );
    expect(findRow(result.rows, '2026-12-03').assignments).toEqual([
      {
        kind: 'out',
        assignmentId: 'a1',
        title: 'Problem Set 5',
        href: '/ps5',
        opensRelativeDay: 'Thursday',
        opensAt: '2026-12-03T12:00:00',
        dueRelativeDay: 'Monday',
        deadline: '2026-12-07T23:59:00',
      },
    ]);
  });

  it('gives an out card a null dueRelativeDay when the row has no deadline', () => {
    const result = buildDaybook(
      [row({ status: 'SCHEDULED', opensAt: '2026-12-03T12:00:00', deadline: null })],
      [],
      [],
      false,
      NOW
    );
    expect(findRow(result.rows, '2026-12-03').assignments[0]).toMatchObject({
      dueRelativeDay: null,
    });
  });

  it('ignores a SCHEDULED row with no opensAt, and any other status', () => {
    const result = buildDaybook(
      [
        row({ status: 'SCHEDULED', opensAt: null }),
        row({ assignmentId: 'a2', status: 'PREPARING', opensAt: '2026-12-03T12:00:00' }),
      ],
      [],
      [],
      false,
      NOW
    );
    expect(result.rows).toHaveLength(1);
  });

  it('the same assignment can appear as both an out card and a due card on different rows', () => {
    const result = buildDaybook(
      [
        row({
          title: 'Problem Set 5',
          status: 'SCHEDULED',
          opensAt: '2026-12-03T12:00:00',
          deadline: '2026-12-07T23:59:00',
        }),
      ],
      [],
      [],
      false,
      NOW
    );
    expect(findRow(result.rows, '2026-12-03').assignments[0].kind).toBe('out');
    expect(findRow(result.rows, '2026-12-07').assignments[0].kind).toBe('due');
  });
});

describe('buildDaybook — repo-only classes', () => {
  const repos: DaybookRepository[] = [
    { id: 'r1', title: 'cs31-ps4', url: '/repo/r1' },
    { id: 'r2', title: 'cs31-lab6', url: '/repo/r2' },
  ];

  it("puts the repository list in today's assignments column instead of empty", () => {
    const result = buildDaybook([], [], repos, true, NOW);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].assignments).toEqual([
      { kind: 'repository', id: 'r1', title: 'cs31-ps4', href: '/repo/r1' },
      { kind: 'repository', id: 'r2', title: 'cs31-lab6', href: '/repo/r2' },
    ]);
  });

  it('gives no other day an assignments-column card even when repo-only', () => {
    const result = buildDaybook(
      [],
      [event({ title: 'Office hours', event_type: 'LECTURE', start_time: '2026-12-03T18:00:00' })],
      repos,
      true,
      NOW
    );
    expect(findRow(result.rows, '2026-12-03').assignments).toEqual([]);
  });

  it('is a no-op when the class is repo-only but has no repositories yet', () => {
    const result = buildDaybook([], [], [], true, NOW);
    expect(result.rows[0].assignments).toEqual([]);
  });

  it('never adds repository cards for a class that is not repo-only', () => {
    const result = buildDaybook([], [], repos, false, NOW);
    expect(result.rows[0].assignments).toEqual([]);
  });
});

describe('buildDaybook — row cap', () => {
  it('caps the agenda at 8 rows total, including today, keeping the soonest', () => {
    const events: DaybookEvent[] = Array.from({ length: 12 }, (_, i) =>
      event({ id: `e${i}`, start_time: `2026-12-${String(2 + i).padStart(2, '0')}T18:00:00` })
    );
    const result = buildDaybook([], events, [], false, NOW);
    expect(result.rows).toHaveLength(8);
    expect(result.rows[0].date).toBe('2026-12-01'); // today
    expect(result.rows[7].date).toBe('2026-12-08'); // the 7 soonest after today
  });
});

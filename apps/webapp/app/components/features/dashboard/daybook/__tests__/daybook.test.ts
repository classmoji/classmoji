import { describe, it, expect, afterEach } from 'vitest';
import dayjs from 'dayjs';
import type { StudentCourseworkRow } from '@classmoji/services';
import {
  buildDaybook,
  buildWeekAndDaybookEvents,
  daybookEventsThrough,
  laterDaybookWindow,
  type DaybookEvent,
  type DaybookRepository,
  type DaybookUnpublishedItem,
} from '../daybook';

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

  it('shows an open assignment with no due date today, until it is done', () => {
    const cards = (overrides: Parameters<typeof row>[0]) =>
      findRow(
        buildDaybook([row({ title: 'Essay', href: '/e', ...overrides })], [], [], false, NOW).rows,
        NOW.format('YYYY-MM-DD')
      ).assignments;
    expect(cards({})).toEqual([{ kind: 'open', assignmentId: 'a1', title: 'Essay', href: '/e' }]);
    expect(cards({ done: true })).toEqual([]);
    expect(cards({ status: 'SCHEDULED' })).toEqual([]);
    expect(cards({ status: 'PREPARING' })).toEqual([]);
    // A staff view's rows carry no `done`: no card.
    expect(cards({ done: undefined })).toEqual([]);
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

describe('buildDaybook — unpublished card', () => {
  const item = (overrides: Partial<DaybookUnpublishedItem> = {}): DaybookUnpublishedItem => ({
    assignmentId: 'a1',
    title: 'Quiz 3',
    href: '/admin/cs31/assignments/a1',
    deadline: '2026-12-03T23:59:00',
    reason: 'due',
    ...overrides,
  });

  it('places an unpublished item on its own deadline row in the assignments column', () => {
    const result = buildDaybook([], [], [], false, NOW, [item()]);
    expect(findRow(result.rows, '2026-12-03').assignments).toEqual([
      {
        kind: 'unpublished',
        assignmentId: 'a1',
        title: 'Quiz 3',
        href: '/admin/cs31/assignments/a1',
        relativeDay: 'Thursday',
        deadline: '2026-12-03T23:59:00',
        reason: 'due',
      },
    ]);
  });

  it('places an unpublished item scheduled to open this week, phrased as "opening" not "due"', () => {
    const result = buildDaybook([], [], [], false, NOW, [
      item({ deadline: '2026-12-04T09:00:00', reason: 'opening' }),
    ]);
    expect(findRow(result.rows, '2026-12-04').assignments).toEqual([
      {
        kind: 'unpublished',
        assignmentId: 'a1',
        title: 'Quiz 3',
        href: '/admin/cs31/assignments/a1',
        relativeDay: 'Friday',
        deadline: '2026-12-04T09:00:00',
        reason: 'opening',
      },
    ]);
  });

  it('drops an unpublished item whose deadline has already passed', () => {
    const result = buildDaybook([], [], [], false, NOW, [
      item({ deadline: '2026-11-30T23:59:00' }),
    ]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].assignments).toEqual([]);
  });

  it('adds no unpublished cards when the list is empty (the default)', () => {
    const result = buildDaybook([], [], [], false, NOW);
    expect(result.rows[0].assignments).toEqual([]);
  });

  it('can share a row with a due card for a different assignment', () => {
    const result = buildDaybook(
      [row({ title: 'Problem Set 4', deadline: '2026-12-03T23:59:00' })],
      [],
      [],
      false,
      NOW,
      [item()]
    );
    const kinds = findRow(result.rows, '2026-12-03').assignments.map(a => a.kind);
    expect(kinds.sort()).toEqual(['due', 'unpublished']);
  });
});

describe('buildDaybook — row cap', () => {
  it('caps the agenda at 6 rows total, including today, keeping the soonest', () => {
    const events: DaybookEvent[] = Array.from({ length: 12 }, (_, i) =>
      event({ id: `e${i}`, start_time: `2026-12-${String(2 + i).padStart(2, '0')}T18:00:00` })
    );
    const result = buildDaybook([], events, [], false, NOW);
    expect(result.rows).toHaveLength(6);
    expect(result.rows[0].date).toBe('2026-12-01'); // today
    expect(result.rows[5].date).toBe('2026-12-06'); // the 5 soonest after today
  });
});

describe('daybookEventsThrough — how far events have to be fetched', () => {
  const originalTZ = process.env.TZ;
  afterEach(() => {
    process.env.TZ = originalTZ;
  });

  // Saturday afternoon in UTC: `eventFetchWindow` alone used to end Monday.
  const SERVER_NOW = '2026-12-05T15:00:00Z';
  const due = (id: string, deadline: string) => row({ assignmentId: id, title: id, deadline });

  it('is null with no coursework date still ahead — the base window is all there is to cover', () => {
    const now = dayjs(SERVER_NOW);
    expect(daybookEventsThrough([], [], now)).toBeNull();
    expect(daybookEventsThrough([due('past', '2026-12-01T04:59:00Z')], [], now)).toBeNull();
    // A SCHEDULED row's opening counts; any other row's `opensAt` makes no card.
    expect(
      daybookEventsThrough(
        [row({ status: 'NOT_SUBMITTED', opensAt: '2027-01-20T14:00:00Z' })],
        [],
        now
      )
    ).toBeNull();
  });

  it('reaches past the last coursework date when there are fewer of them than rows', () => {
    const through = daybookEventsThrough(
      [due('far', '2027-02-10T04:59:00Z')],
      [],
      dayjs(SERVER_NOW)
    )!;
    expect(through.valueOf()).toBeGreaterThan(dayjs('2027-02-10T23:59:59Z').valueOf());
  });

  it('stops at the date that fills the last row, not at the furthest deadline', () => {
    const coursework = [
      ...['08', '10', '12', '14', '16'].map(d => due(`dec-${d}`, `2026-12-${d}T04:59:00Z`)),
      due('far', '2027-03-01T04:59:00Z'),
    ];
    const through = daybookEventsThrough(coursework, [], dayjs(SERVER_NOW))!;
    expect(through.valueOf()).toBeGreaterThan(dayjs('2026-12-16T04:59:00Z').valueOf());
    expect(through.valueOf()).toBeLessThan(dayjs('2026-12-19T00:00:00Z').valueOf());
  });

  it('does not let several deadlines on one day count as several rows', () => {
    // Five deadlines, but on two dates: the far one still gets a row.
    const coursework = [
      due('a', '2026-12-08T01:00:00Z'),
      due('b', '2026-12-08T02:00:00Z'),
      due('c', '2026-12-08T03:00:00Z'),
      due('d', '2026-12-09T04:59:00Z'),
      due('far', '2027-01-15T04:59:00Z'),
    ];
    const through = daybookEventsThrough(coursework, [], dayjs(SERVER_NOW))!;
    expect(through.valueOf()).toBeGreaterThan(dayjs('2027-01-15T04:59:00Z').valueOf());
  });

  it('covers every row the daybook shows, whichever zone the browser buckets in', () => {
    // 11:59pm Eastern deadlines (04:59Z, the next UTC day) and afternoon
    // openings: what a UTC server sees as separate dates a US browser merges,
    // so the browser's sixth row sits later than the server's would.
    const coursework = [
      due('d1', '2026-12-08T04:59:00Z'),
      row({
        assignmentId: 'o1',
        title: 'o1',
        status: 'SCHEDULED',
        opensAt: '2026-12-07T19:00:00Z',
      }),
      due('d2', '2026-12-10T04:59:00Z'),
      row({
        assignmentId: 'o2',
        title: 'o2',
        status: 'SCHEDULED',
        opensAt: '2026-12-09T19:00:00Z',
      }),
      due('d3', '2026-12-12T04:59:00Z'),
      row({
        assignmentId: 'o3',
        title: 'o3',
        status: 'SCHEDULED',
        opensAt: '2026-12-11T19:00:00Z',
      }),
      due('d4', '2026-12-15T04:59:00Z'),
      due('d5', '2026-12-18T04:59:00Z'),
      due('d6', '2026-12-22T04:59:00Z'),
      due('d7', '2027-01-12T04:59:00Z'),
    ];
    process.env.TZ = 'UTC';
    const through = daybookEventsThrough(coursework, [], dayjs(SERVER_NOW))!;

    for (const tz of [
      'Pacific/Honolulu',
      'America/New_York',
      'UTC',
      'Asia/Tokyo',
      'Pacific/Kiritimati',
    ]) {
      process.env.TZ = tz;
      const { rows } = buildDaybook(coursework, [], [], false, dayjs(SERVER_NOW));
      expect(rows, tz).toHaveLength(6);
      const lastRowEnds = dayjs(rows[rows.length - 1].date).endOf('day');
      expect(lastRowEnds.valueOf(), tz).toBeLessThanOrEqual(through.valueOf());
    }
  });
});

describe('laterDaybookWindow', () => {
  const now = dayjs('2026-12-05T15:00:00Z');
  const windowEnd = dayjs('2026-12-21T00:00:00Z');

  it('asks for nothing when the first window already reaches every row', () => {
    expect(laterDaybookWindow(windowEnd, [], [], now)).toBeNull();
    expect(
      laterDaybookWindow(windowEnd, [row({ deadline: '2026-12-12T04:59:00Z' })], [], now)
    ).toBeNull();
  });

  it('asks for the span just past the first window, with no overlap, through a far deadline', () => {
    const later = laterDaybookWindow(
      windowEnd,
      [row({ deadline: '2027-01-12T04:59:00Z' })],
      [],
      now
    )!;
    expect(later.from.valueOf()).toBe(windowEnd.valueOf() + 1);
    expect(later.to.valueOf()).toBeGreaterThan(dayjs('2027-01-12T23:59:59Z').valueOf());
  });
});

describe('buildWeekAndDaybookEvents', () => {
  const raw = (id: string, start: string) =>
    ({
      id,
      title: id,
      start_time: new Date(start),
      end_time: null,
      event_type: 'LECTURE',
      location: null,
    }) as unknown as Parameters<typeof buildWeekAndDaybookEvents>[0][number];

  it("adds the later read to the daybook's events only — the week strip keeps its own window", () => {
    const { weekEvents, daybookEvents } = buildWeekAndDaybookEvents(
      [raw('this-week', '2026-12-07T15:00:00Z')],
      [raw('january', '2027-01-12T15:00:00Z')]
    );
    expect(weekEvents.map(e => e.id)).toEqual(['this-week']);
    expect(daybookEvents.map(e => e.id)).toEqual(['this-week', 'january']);
  });

  it("gives a far deadline's row the lecture that falls on it", () => {
    const { daybookEvents } = buildWeekAndDaybookEvents(
      [],
      [raw('january', '2027-01-12T15:00:00')]
    );
    const { rows } = buildDaybook(
      [row({ deadline: '2027-01-12T23:59:00' })],
      daybookEvents,
      [],
      false,
      NOW
    );
    const january = findRow(rows, '2027-01-12');
    expect(january.content.map(c => c.id)).toEqual(['january']);
    expect(january.assignments).toHaveLength(1);
  });
});

describe('buildDaybook — a learner with no git account', () => {
  it('carries the mark onto the card of work with no due date', () => {
    // No repository is ever made for them, so the row stays PREPARING.
    const { rows } = buildDaybook(
      [{ ...row({ status: 'PREPARING' }), needsGitAccount: true }],
      [],
      [],
      false,
      NOW
    );
    expect(findRow(rows, NOW.format('YYYY-MM-DD')).assignments).toEqual([
      expect.objectContaining({ kind: 'open', needsGitAccount: true }),
    ]);
  });

  it('carries the mark onto the due and out cards, and onto no other row', () => {
    const { rows } = buildDaybook(
      [
        { ...row({ assignmentId: 'due', deadline: '2026-12-02T23:59:00' }), needsGitAccount: true },
        {
          ...row({ assignmentId: 'out', status: 'SCHEDULED', opensAt: '2026-12-02T09:00:00' }),
          needsGitAccount: true,
        },
        row({ assignmentId: 'quiz', type: 'QUIZ', deadline: '2026-12-02T23:59:00' }),
      ],
      [],
      [],
      false,
      NOW
    );
    const cards = findRow(rows, '2026-12-02').assignments;
    expect(
      cards.map(c => [c.kind, 'assignmentId' in c && c.assignmentId, 'needsGitAccount' in c])
    ).toEqual([
      ['due', 'due', true],
      ['out', 'out', true],
      ['due', 'quiz', false],
    ]);
  });
});

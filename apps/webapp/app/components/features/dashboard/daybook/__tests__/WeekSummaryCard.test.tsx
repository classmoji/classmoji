/**
 * Same hydration-safety reasoning as DaybookSpine.test.tsx: which clause wins
 * depends on "today", which depends on the time zone, so the pre-hydration
 * frame must use `serverToday`, never the test runner's ambient `dayjs()`.
 * `renderToStaticMarkup` only ever sees that pre-hydration frame.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { StudentCourseworkRow } from '@classmoji/services';
import type { WeekEvent } from '../WeeklyCalendarCard';
import { generateWeekSummary, type RecentlyGradedItem } from '../weekSummary';
import WeekSummaryCard from '../WeekSummaryCard';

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

const render = ({
  coursework = [],
  recentlyGraded = [],
  calendarEvents = [],
  ...props
}: Partial<React.ComponentProps<typeof WeekSummaryCard>> & {
  coursework?: StudentCourseworkRow[];
  recentlyGraded?: RecentlyGradedItem[];
} = {}) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <WeekSummaryCard
        calendarEvents={calendarEvents}
        weekOpenings={[]}
        weekStart="2026-11-29"
        serverToday="2026-12-01"
        generateSummary={now =>
          generateWeekSummary(coursework, recentlyGraded, calendarEvents, [], now)
        }
        {...props}
      />
    </MemoryRouter>
  );

describe('WeekSummaryCard', () => {
  it('falls back to a quiet-state sentence when nothing qualifies', () => {
    expect(render()).toContain('Nothing new happening this week.');
  });

  it('uses serverToday as the clause anchor, regardless of the real current date', () => {
    // 2026-12-01 is a Tuesday; a lecture that day is "today", never
    // whatever day the test actually runs on.
    const html = render({
      calendarEvents: [event({ title: 'Hash maps', event_type: 'LECTURE' })],
    });
    expect(html).toContain('Hash maps');
    expect(html).toContain('today in class');
  });

  it('renders a due-soon clause with its chip as a link', () => {
    const html = render({
      coursework: [
        row({
          title: 'Problem Set 4',
          status: 'NOT_SUBMITTED',
          deadline: '2026-12-02T23:59:00',
          href: '/student/cs31/assignments/a1',
        }),
      ],
    });
    expect(html).toContain('Problem Set 4');
    expect(html).toContain('Submit Problem Set 4');
    expect(html).toContain('href="/student/cs31/assignments/a1"');
  });
});

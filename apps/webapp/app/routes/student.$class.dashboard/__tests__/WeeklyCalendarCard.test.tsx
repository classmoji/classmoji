/**
 * What the server renders for the week strip, which is also what the first
 * client render must reproduce for hydration to match. `renderToStaticMarkup`
 * takes the server snapshot of `useHydrated`, so this is the pre-hydration
 * frame: the loader's week, with no icons and no "today" circle, neither of
 * which can be known without the browser's time zone.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import WeeklyCalendarCard, { type WeekEvent, type WeekOpening } from '../WeeklyCalendarCard';

const events: WeekEvent[] = [
  {
    id: 'e1',
    title: 'Wed lecture',
    start_time: '2026-09-23T18:00:00Z',
    event_type: 'LECTURE',
    is_deadline: false,
  },
];

const openings: WeekOpening[] = [{ opensAt: '2026-09-24T12:00:00Z' }];

const render = (weekStart: string) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <WeeklyCalendarCard
        events={events}
        openings={openings}
        weekStart={weekStart}
        classSlug="intro-101"
      />
    </MemoryRouter>
  );

describe('WeeklyCalendarCard server render', () => {
  it("shows the loader's week as given, Sunday first, no icons until hydrated", () => {
    const html = render('2026-09-20');
    const dates = [...html.matchAll(/tabular-nums[^>]*>(\d+)</g)].map(m => m[1]);
    expect(dates).toEqual(['20', '21', '22', '23', '24', '25', '26']);
  });

  it('leaves out the time-zone-dependent icons until hydration', () => {
    const html = render('2026-09-20');
    expect(html).not.toContain('--accent');
    expect(html).not.toContain('event-ink-indigo');
  });

  it('still renders the link to the full calendar', () => {
    const html = render('2026-09-20');
    expect(html).toContain('/student/intro-101/calendar');
    expect(html).toContain('View calendar');
  });
});

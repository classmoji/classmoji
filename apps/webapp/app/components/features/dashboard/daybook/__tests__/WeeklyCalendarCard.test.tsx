/**
 * What the server renders for the week strip, which is also what the first
 * client render must reproduce for hydration to match. `renderToStaticMarkup`
 * takes the server snapshot of `useHydrated`, so this is the pre-hydration
 * frame: the loader's week, with no icons and no "today" highlight, neither of
 * which can be known without the browser's time zone.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import WeeklyCalendarCard, {
  meetingTypesForDay,
  type WeekEvent,
  type WeekOpening,
} from '../WeeklyCalendarCard';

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
      <WeeklyCalendarCard events={events} openings={openings} weekStart={weekStart} />
    </MemoryRouter>
  );

describe('WeeklyCalendarCard server render', () => {
  it('shows the week as seven day-of-week abbreviations, Sunday first', () => {
    const html = render('2026-09-20');
    const labels = [...html.matchAll(/<span[^>]*>(Sun|Mon|Tue|Wed|Thu|Fri|Sat)</g)].map(m => m[1]);
    expect(labels).toEqual(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
  });

  it('leaves out the time-zone-dependent icons until hydration', () => {
    const html = render('2026-09-20');
    expect(html).not.toContain('--accent');
    expect(html).not.toContain('event-ink-indigo');
  });
});

describe('meetingTypesForDay', () => {
  it('returns every distinct meeting type a day has, not just the first', () => {
    expect(
      meetingTypesForDay([{ event_type: 'LECTURE' }, { event_type: 'LAB' }])
    ).toEqual(['LECTURE', 'LAB']);
  });

  it('de-dupes repeats of the same type', () => {
    expect(meetingTypesForDay([{ event_type: 'LAB' }, { event_type: 'LAB' }])).toEqual(['LAB']);
  });

  it('ignores non-meeting event types and missing ones', () => {
    expect(
      meetingTypesForDay([{ event_type: 'ASSESSMENT' }, { event_type: null }])
    ).toEqual([]);
  });

  it('orders results by MEETING_META, regardless of input order', () => {
    expect(
      meetingTypesForDay([{ event_type: 'SECTION' }, { event_type: 'LECTURE' }])
    ).toEqual(['LECTURE', 'SECTION']);
  });
});

// @vitest-environment jsdom
/**
 * The real thing the "hydration safety" tests beside this one only
 * approximate: render the dashboard's two date-driven cards on a server in
 * one time zone, hydrate that markup in a browser in another, and require
 * React to accept it as-is (no recoverable hydration error, which is what
 * throws the streamed HTML away and reports to Sentry) — then, once hydrated,
 * to show the reader's own local day and clock time.
 *
 * Node re-reads `process.env.TZ` whenever it is assigned (see week.test.ts),
 * so one process can play both sides.
 */
import { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DaybookSpine from '../DaybookSpine';
import type { DaybookCourseworkRow, DaybookEvent } from '../daybook';
import type { WeekEvent } from '../WeeklyCalendarCard';
import { generateWeekSummary } from '../weekSummary';
import WeekSummaryCard from '../WeekSummaryCard';

const originalTZ = process.env.TZ;
const inZone = (tz: string) => {
  process.env.TZ = tz;
};

/** The browser's clock: Sunday Dec 20 2026, 8:00pm in New York. Only `Date` is faked. */
const BROWSER_NOW = new Date('2026-12-21T01:00:00Z');

let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: BROWSER_NOW });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
});
afterEach(() => {
  container.remove();
  process.env.TZ = originalTZ;
  vi.useRealTimers();
});

/**
 * Server-renders `ui` in `serverZone`, hydrates it in `browserZone`, and
 * answers the server's markup, what React complained about while hydrating,
 * and the text on screen once hydration has settled.
 */
const serverThenBrowser = async (ui: React.ReactNode, serverZone: string, browserZone: string) => {
  inZone(serverZone);
  const serverHtml = renderToString(ui);
  container.innerHTML = serverHtml;

  inZone(browserZone);
  const errors: unknown[] = [];
  const root = await act(async () =>
    hydrateRoot(container, ui, { onRecoverableError: error => errors.push(error) })
  );
  const hydratedText = container.textContent ?? '';
  await act(async () => root.unmount());
  return { serverHtml, errors, hydratedText };
};

// The reviewer's case: 11:59pm Monday Dec 21 in New York is 04:59 Tuesday
// Dec 22 in UTC. The server's "today" is Sunday Dec 20.
const SERVER_TODAY = '2026-12-20';
const coursework: DaybookCourseworkRow[] = [
  {
    assignmentId: 'a1',
    title: 'Problem Set 4',
    href: '/student/cs31/assignments/a1',
    deadline: '2026-12-22T04:59:00Z',
    status: 'NOT_SUBMITTED',
    done: false,
  },
  {
    assignmentId: 'a2',
    title: 'Lab 7',
    href: null,
    deadline: '2026-12-24T04:59:00Z',
    status: 'SCHEDULED',
    opensAt: '2026-12-22T02:00:00Z', // Mon Dec 21, 9:00pm in New York
  },
];
const events: DaybookEvent[] = [
  {
    id: 'e1',
    title: 'Hash maps',
    start_time: '2026-12-22T00:30:00Z', // Mon Dec 21, 7:30pm in New York
    event_type: 'LECTURE',
    resources: [],
  },
  {
    id: 'e2',
    title: 'Midterm',
    start_time: '2026-12-23T00:00:00Z', // Tue Dec 22, 7:00pm in New York
    end_time: '2026-12-23T01:30:00Z',
    event_type: 'ASSESSMENT',
    location: 'Room 101',
    resources: [],
  },
];

const spine = (
  <MemoryRouter>
    <DaybookSpine
      coursework={coursework}
      events={events}
      repositories={[]}
      isRepoOnly={false}
      serverToday={SERVER_TODAY}
    />
  </MemoryRouter>
);

const ZONES = ['America/New_York', 'America/Los_Angeles', 'Asia/Tokyo', 'Pacific/Kiritimati'];

describe('DaybookSpine — server render vs. hydration in another time zone', () => {
  it.each(ZONES)('hydrates a UTC server render in %s without a mismatch', async zone => {
    const { errors } = await serverThenBrowser(spine, 'UTC', zone);
    expect(errors).toEqual([]);
  });

  it('hydrates without a mismatch when it is the server that is off UTC', async () => {
    const { errors } = await serverThenBrowser(spine, 'America/New_York', 'Asia/Tokyo');
    expect(errors).toEqual([]);
  });

  it('server-renders no clock time at all — the server has no zone to print one in', async () => {
    const { serverHtml } = await serverThenBrowser(spine, 'UTC', 'America/New_York');
    expect(serverHtml).not.toMatch(/\d{1,2}:\d{2}[ap]/);
    // The rest of each card is there before hydration.
    expect(serverHtml).toContain('Problem Set 4');
    expect(serverHtml).toContain('Hash maps');
    expect(serverHtml).toContain('Room 101');
  });

  it("shows the reader's own day and clock time once hydrated", async () => {
    const { hydratedText } = await serverThenBrowser(spine, 'UTC', 'America/New_York');
    // Sunday Dec 20 in New York: the deadline is tomorrow night, not "Tuesday at 4:59a".
    expect(hydratedText).toContain('Tomorrow at 11:59p');
    expect(hydratedText).not.toContain('4:59a');
    expect(hydratedText).toContain('Lecture•7:30p');
    expect(hydratedText).toContain('7:00p–8:30p, Room 101');
    expect(hydratedText).toContain('Opens tomorrow at 9:00p, due Wednesday at 11:59p');
  });
});

describe('WeekSummaryCard — server render vs. hydration in another time zone', () => {
  // Sunday Dec 20, 8:00pm in New York; already Monday Dec 21 in UTC.
  const calendarEvents: WeekEvent[] = [
    {
      id: 'e1',
      title: 'Hash maps',
      start_time: '2026-12-21T01:00:00Z',
      event_type: 'LECTURE',
      is_deadline: false,
    },
  ];
  const card = (
    <MemoryRouter>
      <WeekSummaryCard
        calendarEvents={calendarEvents}
        weekStart="2026-12-20"
        serverToday={SERVER_TODAY}
        generateSummary={now => generateWeekSummary([], [], calendarEvents, [], now)}
      />
    </MemoryRouter>
  );

  it.each(ZONES)('hydrates a UTC server render in %s without a mismatch', async zone => {
    const { errors } = await serverThenBrowser(card, 'UTC', zone);
    expect(errors).toEqual([]);
  });

  it("phrases the day in the reader's zone once hydrated", async () => {
    const { serverHtml, hydratedText } = await serverThenBrowser(card, 'UTC', 'America/New_York');
    expect(serverHtml).toContain('tomorrow in class');
    expect(hydratedText).toContain('today in class');
  });
});

/**
 * Editing ONE date of a repeating event, against a REAL Postgres: every test
 * writes through the service and reads the date back the way people see it
 * (the calendar expansion, and the subscription feed), since an edit that is
 * accepted and then not shown is the bug these pin.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the organization cascades its classroom and events). Skipped
 * unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';
import * as calendarService from '../calendar.service.ts';
import { generateCalendarFeed } from '../icsGenerator.service.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

/** Three Mondays of a weekly 14:00 to 15:00 UTC series; edits are on the second. */
const FIRST = '2026-09-21';
const DATE = '2026-09-28';
const THIRD = '2026-10-05';
const at = (day: string, time: string) => new Date(`${day}T${time}:00.000Z`);
const OCCURRENCE = at(DATE, '14:00');

describe.skipIf(!RUN)('editing one date of a repeating event (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId = '';
  let classroomId = '';
  let ownerId = '';

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `caldate-${suite}`, login: `caldate-org-${suite}` },
    });
    orgId = org.id;
    const classroom = await prisma.classroom.create({
      data: {
        slug: `caldate-${suite}`,
        git_org_id: orgId,
        name: `Single date ${suite}`,
        content_namespace: `caldate-${suite}`,
        content_repo: `content-caldate-${suite}`,
      },
    });
    classroomId = classroom.id;
    const user = await prisma.user.create({
      data: { email: `caldate-${suite}@example.test`, name: 'Calendar Owner' },
    });
    ownerId = user.id;
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } });
    if (ownerId) await prisma.user.delete({ where: { id: ownerId } });
  });

  const makeSeries = async (
    extra: Partial<Parameters<typeof calendarService.createEvent>[2]> = {}
  ) =>
    (
      await calendarService.createEvent(classroomId, ownerId, {
        event_type: 'LECTURE',
        title: 'Lecture',
        description: 'Weekly notes',
        location: 'Room 1',
        start_time: at(FIRST, '14:00'),
        end_time: at(FIRST, '15:00'),
        is_recurring: true,
        recurrence_rule: { days: ['monday'], until: THIRD },
        ...extra,
      })
    ).id;

  /** What the calendar shows for these events, one row per date. */
  const shown = async (...eventIds: string[]) =>
    (
      await calendarService.getClassroomCalendar(
        classroomId,
        at('2026-09-01', '00:00'),
        at('2026-10-31', '00:00')
      )
    )
      .filter(e => eventIds.includes(String(e.id)))
      .sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime());
  const titles = async (...ids: string[]) => (await shown(...ids)).map(e => e.title);
  const dateOf = async (eventId: string) =>
    (await shown(eventId)).find(
      e => 'occurrence_date' in e && e.occurrence_date?.toISOString().startsWith(DATE)
    )!;
  const overrides = (eventId: string) =>
    prisma.calendarEventOverride.findMany({ where: { event_id: eventId } });
  const editDate = (
    eventId: string,
    data: Parameters<typeof calendarService.updateEventWithScope>[1],
    date = OCCURRENCE
  ) => calendarService.updateEventWithScope(eventId, data, 'this_only', date);

  it('shows a new title, description and type on that date only', async () => {
    const id = await makeSeries();
    const result = await editDate(id, {
      title: 'Guest speaker',
      description: 'Bring questions',
      event_type: 'LAB',
    });

    const rows = await shown(id);
    expect(rows.map(r => [r.title, 'description' in r && r.description, r.event_type])).toEqual([
      ['Lecture', 'Weekly notes', 'LECTURE'],
      ['Guest speaker', 'Bring questions', 'LAB'],
      ['Lecture', 'Weekly notes', 'LECTURE'],
    ]);
    expect([...result.updated_fields].sort()).toEqual(['description', 'event_type', 'title']);
  });

  it('puts the new title and description in the calendar feed', async () => {
    const id = await makeSeries({ title: `Feed ${suite}` });
    await editDate(id, { title: `Guest ${suite}`, description: 'Bring questions' });

    // The feed covers the dates around today.
    vi.useFakeTimers({ toFake: ['Date'], now: OCCURRENCE });
    const feed = String(
      await generateCalendarFeed(classroomId, `caldate-${suite}`).finally(() => vi.useRealTimers())
    ).replace(/\r\n[ \t]/g, '');
    expect(feed.match(new RegExp(`SUMMARY:.*Guest ${suite}`, 'g'))).toHaveLength(1);
    expect(feed.match(new RegExp(`SUMMARY:.*Feed ${suite}`, 'g'))).toHaveLength(2);
    expect(feed).toContain('Bring questions');
  });

  it('keeps an earlier time change when a later edit leaves the times out', async () => {
    const id = await makeSeries();
    await editDate(id, { start_time: at(DATE, '16:00'), end_time: at(DATE, '17:30') });
    await editDate(id, { title: 'Guest speaker' });

    const row = await dateOf(id);
    expect(row.title).toBe('Guest speaker');
    expect(row.start_time).toEqual(at(DATE, '16:00'));
    expect(row.end_time).toEqual(at(DATE, '17:30'));
  });

  it('keeps an earlier title when a later edit moves only the time', async () => {
    const id = await makeSeries();
    await editDate(id, { title: 'Guest speaker' });
    await editDate(id, { start_time: at(DATE, '16:00'), end_time: at(DATE, '17:00') });

    expect((await dateOf(id)).title).toBe('Guest speaker');
  });

  it("keeps the date's own length when only the start moves, and checks a lone end", async () => {
    const id = await makeSeries();
    await editDate(id, { start_time: at(DATE, '16:00'), end_time: at(DATE, '18:00') });
    await editDate(id, { start_time: at(DATE, '17:00') });
    expect((await dateOf(id)).end_time).toEqual(at(DATE, '19:00'));

    await expect(editDate(id, { end_time: at(DATE, '16:30') })).rejects.toBeInstanceOf(
      calendarService.CalendarTimeRangeError
    );
  });

  it('a move that sends the unchanged title, type and location stores the time alone', async () => {
    const id = await makeSeries();
    const result = await editDate(id, {
      title: 'Lecture',
      event_type: 'LECTURE',
      location: 'Room 1',
      start_time: at(DATE, '16:00'),
      end_time: at(DATE, '17:00'),
    });
    expect([...result.updated_fields].sort()).toEqual(['end_time', 'start_time']);

    await calendarService.updateEventWithScope(
      id,
      { title: 'Seminar', event_type: 'LAB', location: 'Room 9' },
      'all',
      at(FIRST, '14:00')
    );
    expect(await dateOf(id)).toMatchObject({
      title: 'Seminar',
      event_type: 'LAB',
      location: 'Room 9',
      start_time: at(DATE, '16:00'),
    });
  });

  it('setting a field back to the series value clears the stored difference', async () => {
    const id = await makeSeries();
    await editDate(id, { title: 'Guest speaker', event_type: 'LAB', description: 'Other' });
    const result = await editDate(id, {
      title: 'Lecture',
      event_type: 'LECTURE',
      description: 'Weekly notes',
    });

    expect([...result.updated_fields].sort()).toEqual(['description', 'event_type', 'title']);
    expect(await overrides(id)).toEqual([]);
    expect(await dateOf(id)).toMatchObject({ is_overridden: false });
  });

  it('stores nothing, and says so, for an edit that changes nothing', async () => {
    const id = await makeSeries();
    const result = await editDate(id, {
      title: 'Lecture',
      start_time: OCCURRENCE,
      end_time: at(DATE, '15:00'),
    });

    expect(result.updated_fields).toEqual([]);
    expect(await overrides(id)).toEqual([]);
  });

  it('a description can be emptied for one date', async () => {
    const id = await makeSeries();
    await editDate(id, { description: null });

    const rows = await shown(id);
    expect(rows.map(r => 'description' in r && r.description)).toEqual([
      'Weekly notes',
      null,
      'Weekly notes',
    ]);
  });

  it("adds a pasted invitation to that date's description, not the series'", async () => {
    const id = await makeSeries();
    const paste = 'Join us: https://zoom.us/j/123456789 passcode 42';
    const result = await editDate(id, { meeting_link: paste });

    expect(await dateOf(id)).toMatchObject({
      meeting_link: 'https://zoom.us/j/123456789',
      description: `Weekly notes\n\n${paste}`,
    });
    expect((await shown(id))[0]).toMatchObject({ description: 'Weekly notes' });
    expect([...result.updated_fields].sort()).toEqual(['description', 'meeting_link']);
  });

  it.each([
    ['location', { location: '' }],
    ['meeting link', { meeting_link: '' }],
  ])('refuses to clear the %s the series has, and stores nothing', async (_name, change) => {
    const id = await makeSeries({ meeting_link: 'https://zoom.us/j/1' });

    await expect(editDate(id, { title: 'Guest speaker', ...change })).rejects.toThrow(
      /all events/i
    );
    expect(await titles(id)).toEqual(['Lecture', 'Lecture', 'Lecture']);
  });

  it("clears a date's own location when the series has none", async () => {
    const id = await makeSeries({ location: null });
    await editDate(id, { location: 'Room 2' });
    await editDate(id, { location: null });

    expect(await dateOf(id)).toMatchObject({ location: null });
  });

  it.each<[string, Parameters<typeof calendarService.updateEventWithScope>[1], string?]>([
    ['the days', { recurrence_rule: { days: ['tuesday'], until: THIRD } }],
    ['the end date', { recurrence_rule: { days: ['monday'], until: DATE } }],
    [
      'an end date stored as an instant',
      { recurrence_rule: { days: ['monday'], until: DATE } },
      `${THIRD}T17:20:00.000Z`,
    ],
    ['whether it repeats', { is_recurring: false, recurrence_rule: null }],
  ])('refuses to change %s for one date', async (_name, change, until = THIRD) => {
    const id = await makeSeries({ recurrence_rule: { days: ['monday'], until } });
    await expect(editDate(id, { title: 'Guest speaker', ...change })).rejects.toThrow(/repeats/);
    expect(await overrides(id)).toEqual([]);
  });

  it('refuses a cancelled date', async () => {
    const id = await makeSeries();
    await calendarService.deleteEventWithScope(id, 'this_only', OCCURRENCE);

    await expect(editDate(id, { title: 'Guest speaker' })).rejects.toThrow(/cancelled/i);
  });

  it.each([
    ['another weekday', at('2026-09-29', '14:00')],
    ['before the series starts', at('2026-09-14', '14:00')],
    ['after the series ends', at('2026-10-12', '14:00')],
  ])('refuses a date the event does not happen on: %s', async (_name, date) => {
    const id = await makeSeries();

    await expect(editDate(id, { title: 'Guest speaker' }, date)).rejects.toThrow(
      /does not happen on/i
    );
    expect(await overrides(id)).toEqual([]);
  });

  it('finds an evening date that falls on the next UTC day', async () => {
    await prisma.classroomSettings.create({
      data: { classroom_id: classroomId, timezone: 'America/New_York' },
    });
    try {
      // Mondays 20:30 in New York: 00:30 UTC on Tuesday.
      const id = await makeSeries({
        start_time: at('2026-09-22', '00:30'),
        end_time: at('2026-09-22', '01:30'),
      });
      await editDate(id, { title: 'Guest speaker' }, at('2026-09-29', '00:30'));
      expect(await titles(id)).toEqual(['Lecture', 'Guest speaker', 'Lecture']);
    } finally {
      await prisma.classroomSettings.delete({ where: { classroom_id: classroomId } });
    }
  });

  it('a link sent back as shown is not an edit, even one the save rules would move', async () => {
    const id = await makeSeries();
    await prisma.calendarEvent.update({ where: { id }, data: { meeting_link: 'See the board' } });
    const result = await editDate(id, { title: 'Guest speaker', meeting_link: 'See the board' });

    expect(result.updated_fields).toEqual(['title']);
    expect(await dateOf(id)).toMatchObject({
      meeting_link: 'See the board',
      description: 'Weekly notes',
    });
  });

  it('says to edit all events when the series names no days', async () => {
    const id = await makeSeries({ recurrence_rule: {} });
    await expect(editDate(id, { title: 'Guest' }, at(FIRST, '14:00'))).rejects.toThrow(
      /all events/i
    );
  });

  it('finds the nearer of two evenings that share a UTC day when the clocks change', async () => {
    await prisma.classroomSettings.create({
      data: { classroom_id: classroomId, timezone: 'America/New_York' },
    });
    try {
      // Daily at 19:30 in New York: Saturday's is 00:30 UTC on Sunday, and
      // Sunday's, an hour earlier by the sun, is 23:30 UTC the same day.
      const id = await makeSeries({
        start_time: at('2027-03-13', '00:30'),
        end_time: at('2027-03-13', '01:30'),
        recurrence_rule: { days: ['friday', 'saturday', 'sunday'], until: '2027-03-21' },
      });
      const sunday = at('2027-03-14', '23:30');
      const result = await editDate(
        id,
        { start_time: sunday, end_time: at('2027-03-15', '00:30') },
        sunday
      );
      expect(result.updated_fields).toEqual([]);
    } finally {
      await prisma.classroomSettings.delete({ where: { classroom_id: classroomId } });
    }
  });

  describe('a later edit of the series', () => {
    const times = async (...ids: string[]) =>
      (await shown(...ids)).map(r => [
        r.start_time.toISOString().slice(0, 16),
        r.end_time.toISOString().slice(0, 16),
      ]);
    const editSeries = (
      id: string,
      data: Parameters<typeof calendarService.updateEventWithScope>[1],
      scope: 'all' | 'this_and_future',
      date = OCCURRENCE
    ) => calendarService.updateEventWithScope(id, data, scope, date);

    it.each([
      ['unchanged', '14:00', '15:00'],
      ['moved', '16:00', '17:30'],
    ])(
      "'all' saved from a later date with its times %s keeps the dates before it",
      async (_name, start, end) => {
        const id = await makeSeries();
        await editSeries(
          id,
          { title: 'Seminar', start_time: at(DATE, start), end_time: at(DATE, end) },
          'all'
        );
        expect(await times(id)).toEqual(
          [FIRST, DATE, THIRD].map(day => [`${day}T${start}`, `${day}T${end}`])
        );
      }
    );

    it.each([
      ['a later weekday', ['tuesday'], '2026-09-29', ['2026-09-22', '2026-09-29']],
      ['an earlier weekday', ['sunday'], '2026-09-27', ['2026-09-20', '2026-09-27', '2026-10-04']],
    ])(
      "'all' saved with the date moved to %s keeps the earlier dates",
      async (_name, days, movedTo, expected) => {
        const id = await makeSeries();
        await editSeries(
          id,
          {
            start_time: at(movedTo, '10:00'),
            end_time: at(movedTo, '11:00'),
            is_recurring: true,
            recurrence_rule: { days, until: THIRD },
          },
          'all'
        );
        expect(await times(id)).toEqual(expected.map(day => [`${day}T10:00`, `${day}T11:00`]));
      }
    );

    it.each(['all', 'this_and_future'] as const)(
      "'%s' with a new time, saved from a date moved to another day, loses no date",
      async scope => {
        const id = await makeSeries();
        await editDate(id, {
          start_time: at('2026-09-30', '14:00'),
          end_time: at('2026-09-30', '15:00'),
        });
        const next = await editSeries(
          id,
          { start_time: at('2026-09-30', '16:00'), end_time: at('2026-09-30', '17:00') },
          scope
        );
        expect((await times(id, next.id)).map(([start]) => start)).toEqual([
          `${FIRST}T${scope === 'all' ? '16:00' : '14:00'}`,
          `${DATE}T16:00`,
          `${THIRD}T16:00`,
        ]);
      }
    );

    it("'this and future' from a moved date set back to its own day repeats no class", async () => {
      const id = await makeSeries({
        recurrence_rule: { days: ['monday', 'wednesday'], until: THIRD },
      });
      const wednesday = at('2026-09-30', '14:00');
      const friday = { start_time: at('2026-10-02', '14:00'), end_time: at('2026-10-02', '15:00') };
      await editDate(id, friday, wednesday);
      const next = await editSeries(
        id,
        { start_time: at('2026-09-30', '16:00') },
        'this_and_future',
        wednesday
      );
      expect((await times(id, next.id)).map(([start]) => start)).toEqual([
        '2026-09-21T14:00',
        '2026-09-23T14:00',
        '2026-09-28T14:00',
        '2026-09-30T16:00',
        '2026-10-05T16:00',
      ]);
    });

    it.each(['all', 'this_and_future'] as const)(
      "'%s' refuses a date moved to another day with the repeat days left alone",
      async scope => {
        const id = await makeSeries();
        await expect(
          editSeries(
            id,
            {
              start_time: at('2026-09-29', '14:00'),
              end_time: at('2026-09-29', '15:00'),
              is_recurring: true,
              recurrence_rule: { days: ['monday'], until: THIRD },
            },
            scope
          )
        ).rejects.toThrow(/repeat days/);
        expect(await times(id)).toHaveLength(3);
      }
    );

    it.each([
      ['all', FIRST, '2026-09-23', ['2026-09-23', DATE, '2026-09-30', THIRD]],
      ['this_and_future', DATE, '2026-09-30', [FIRST, '2026-09-23', '2026-09-30', THIRD]],
    ] as const)(
      "'%s' from %s can start the series on another of its repeat days",
      async (scope, from, to, days) => {
        const rule = { days: ['monday', 'wednesday'], until: THIRD };
        const id = await makeSeries({ recurrence_rule: rule });
        const next = await editSeries(
          id,
          {
            start_time: at(to, '14:00'),
            end_time: at(to, '15:00'),
            is_recurring: true,
            recurrence_rule: rule,
          },
          scope,
          at(from, '14:00')
        );
        const ids = [...new Set([id, next.id])];
        expect((await times(...ids)).map(([start]) => start)).toEqual(
          days.map(day => `${day}T14:00`)
        );
      }
    );

    it("'all' with a date moved back adds no class before the first", async () => {
      const id = await makeSeries({
        recurrence_rule: { days: ['monday', 'friday'], until: THIRD },
      });
      await editSeries(
        id,
        {
          start_time: at('2026-09-22', '16:00'),
          is_recurring: true,
          recurrence_rule: { days: ['monday', 'tuesday', 'friday'], until: THIRD },
        },
        'all',
        at('2026-09-25', '14:00')
      );
      expect((await times(id))[0][0]).toBe(`${FIRST}T16:00`);
    });

    it('an end sent alone goes with the start the date shows', async () => {
      const id = await makeSeries();
      await editDate(id, {
        start_time: at('2026-09-30', '14:00'),
        end_time: at('2026-09-30', '15:00'),
      });
      await editSeries(id, { end_time: at('2026-09-30', '17:00') }, 'all');
      expect((await times(id))[0]).toEqual([`${FIRST}T14:00`, `${FIRST}T17:00`]);
    });

    it("'all' moves the local time, not the UTC one, across a clock change", async () => {
      await prisma.classroomSettings.create({
        data: { classroom_id: classroomId, timezone: 'America/New_York' },
      });
      try {
        // Mondays at 10:00 in New York, from before the clocks go back on Nov 1.
        const id = await makeSeries({
          start_time: at('2026-10-19', '14:00'),
          end_time: at('2026-10-19', '15:00'),
          recurrence_rule: { days: ['monday'], until: '2026-11-09' },
        });
        // 11:00 on Nov 9.
        await editSeries(
          id,
          { start_time: at('2026-11-09', '16:00'), end_time: at('2026-11-09', '17:00') },
          'all',
          at('2026-11-09', '15:00')
        );
        expect((await times(id))[0]).toEqual(['2026-10-19T15:00', '2026-10-19T16:00']);
      } finally {
        await prisma.classroomSettings.delete({ where: { classroom_id: classroomId } });
      }
    });

    it("'all' with times refuses a date the event does not happen on", async () => {
      const id = await makeSeries();
      await expect(
        editSeries(id, { start_time: at('2026-09-29', '16:00') }, 'all', at('2026-09-29', '14:00'))
      ).rejects.toThrow(/does not happen on/i);
    });

    it("'all' with a start alone keeps the length", async () => {
      const id = await makeSeries();
      const result = await editSeries(id, { start_time: at(DATE, '16:00') }, 'all');
      expect((await times(id))[0]).toEqual([`${FIRST}T16:00`, `${FIRST}T17:00`]);
      expect(result.updated_fields).toEqual(['start_time', 'end_time']);
    });

    it("'all' with new times replaces the date's own", async () => {
      const id = await makeSeries();
      await editDate(id, { start_time: at(DATE, '18:00'), end_time: at(DATE, '19:00') });
      await editSeries(id, { start_time: at(DATE, '16:00'), end_time: at(DATE, '17:00') }, 'all');
      expect((await times(id)).map(([start]) => start.slice(11))).toEqual(Array(3).fill('16:00'));
      expect(await overrides(id)).toEqual([]);
    });

    it("'this and future' without times starts on that date", async () => {
      const id = await makeSeries();
      const next = await editSeries(id, { title: 'Seminar' }, 'this_and_future');
      expect(await titles(id, next.id)).toEqual(['Lecture', 'Seminar', 'Seminar']);
      expect((await times(next.id))[0]).toEqual([`${DATE}T14:00`, `${DATE}T15:00`]);
    });

    it("'this and future' without times refuses a date the event does not happen on", async () => {
      const id = await makeSeries();
      await expect(
        editSeries(id, { title: 'Seminar' }, 'this_and_future', at('2026-09-29', '14:00'))
      ).rejects.toThrow(/does not happen on/i);
      expect(await titles(id)).toEqual(['Lecture', 'Lecture', 'Lecture']);
    });

    it("a new location for the series replaces the date's own", async () => {
      const id = await makeSeries();
      await editDate(id, { location: 'Hall' });
      await editSeries(id, { location: 'Room 9' }, 'all');
      expect((await shown(id)).map(r => 'location' in r && r.location)).toEqual(
        Array(3).fill('Room 9')
      );
    });

    it("an invitation pasted for the series leaves the date's own description", async () => {
      const id = await makeSeries();
      await editDate(id, { description: 'Bring questions' });
      await editSeries(id, { meeting_link: 'Join: https://zoom.us/j/123456789' }, 'all');
      expect(await dateOf(id)).toMatchObject({
        description: 'Bring questions',
        meeting_link: 'https://zoom.us/j/123456789',
      });
    });

    it("'this and future': the date keeps its own title, and the rest take the new one", async () => {
      const id = await makeSeries();
      await editDate(id, { title: 'Guest speaker' }, at(THIRD, '14:00'));
      const next = await calendarService.updateEventWithScope(
        id,
        { title: 'Seminar', start_time: OCCURRENCE, end_time: at(DATE, '15:00') },
        'this_and_future',
        OCCURRENCE
      );

      expect(await titles(id, next.id)).toEqual(['Lecture', 'Seminar', 'Guest speaker']);
    });

    it.each(['all', 'this_and_future'] as const)(
      "'%s' with a new title replaces the edited date's own title",
      async scope => {
        const id = await makeSeries();
        await editDate(id, { title: 'Guest speaker', event_type: 'LAB' });
        const next = await calendarService.updateEventWithScope(
          id,
          {
            title: 'Seminar',
            ...(scope === 'all' ? {} : { start_time: OCCURRENCE, end_time: at(DATE, '15:00') }),
          },
          scope,
          OCCURRENCE
        );

        const rows = await shown(id, next.id);
        expect(rows.map(r => r.title)).toEqual([
          scope === 'all' ? 'Seminar' : 'Lecture',
          'Seminar',
          'Seminar',
        ]);
        // What the edit did not mention stays the date's own.
        expect(rows.map(r => r.event_type)).toEqual(['LECTURE', 'LAB', 'LECTURE']);
      }
    );

    it("'this and future' can empty the description", async () => {
      const id = await makeSeries();
      const next = await calendarService.updateEventWithScope(
        id,
        { description: null, start_time: OCCURRENCE, end_time: at(DATE, '15:00') },
        'this_and_future',
        OCCURRENCE
      );
      expect((await shown(next.id)).map(r => 'description' in r && r.description)).toEqual([
        null,
        null,
      ]);
    });
  });
});

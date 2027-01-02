/**
 * `calendar_event_update` on ONE date of a repeating event, against a REAL
 * Postgres through the real registry and service: the edit is read back with
 * the calendar resource a client reads, and `updated_fields` and the audit row
 * name only what was stored.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const OCCURRENCE = '2026-09-28T14:00:00.000Z';

describe.skipIf(!RUN)('calendar_event_update on one date (database)', () => {
  const suite = randomUUID().slice(0, 8);
  const slug = `mcpcal-${suite}`;
  const ref = `mcpcal-org-${suite}/${slug}`;
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let orgId = '';
  let classroomId = '';
  let ownerId = '';
  let assistantId = '';

  async function withClient<T>(userId: string, run: (client: Client) => Promise<T>): Promise<T> {
    const { buildMcpServer } = await import('../../mcp/registry.ts');
    const server = buildMcpServer({
      userId,
      clientId: 'db-test-client',
      tokenKind: 'jwt',
      scopes: new Set(['read', 'write']),
    } as never);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'calendar-db-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  }

  const update = (userId: string, eventId: string, args: Record<string, unknown>) =>
    withClient(userId, async client => {
      const result = (await client.callTool({
        name: 'calendar_event_update',
        arguments: {
          classroom: ref,
          event_id: eventId,
          edit_scope: 'this_only',
          occurrence_date: OCCURRENCE,
          ...args,
        },
      })) as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: Boolean(result.isError), json: JSON.parse(result.content[0].text) };
    });

  /** The rows a client reads for this event, in date order. */
  const read = (eventId: string) =>
    withClient(ownerId, async client => {
      const result = await client.readResource({
        uri: `classmoji://${ref}/calendar/2026-09-01/2026-10-31`,
      });
      const body = JSON.parse((result.contents[0] as { text: string }).text);
      return (body.events as Array<Record<string, unknown>>).filter(e => e.id === eventId);
    });

  const makeSeries = async (createdBy: string, event_type: 'LECTURE' | 'OFFICE_HOURS') =>
    (
      await prisma.calendarEvent.create({
        data: {
          classroom_id: classroomId,
          created_by: createdBy,
          event_type,
          title: 'Weekly',
          location: 'Room 1',
          start_time: new Date('2026-09-21T14:00:00.000Z'),
          end_time: new Date('2026-09-21T15:00:00.000Z'),
          is_recurring: true,
          recurrence_rule: { days: ['monday'], until: '2026-10-05' },
        },
      })
    ).id;

  const auditRows = (eventId: string) =>
    prisma.auditLog.findMany({ where: { resource_id: eventId, action: 'UPDATE' } });

  beforeAll(async () => {
    (await import('../index.ts')).registerAllTools();
    (await import('../../resources/index.ts')).registerAllResources();
    prisma = (await import('@classmoji/database')).default();
    orgId = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: slug, login: `mcpcal-org-${suite}` },
      })
    ).id;
    classroomId = (
      await prisma.classroom.create({
        data: {
          slug,
          git_org_id: orgId,
          name: slug,
          content_namespace: slug,
          content_repo: `content-${slug}`,
        },
      })
    ).id;
    const person = async (role: 'OWNER' | 'ASSISTANT') => {
      const { id } = await prisma.user.create({
        data: { email: `${slug}-${role.toLowerCase()}@example.test`, name: role },
      });
      await prisma.classroomMembership.create({
        data: { classroom_id: classroomId, user_id: id, role, has_accepted_invite: true },
      });
      return id;
    };
    ownerId = await person('OWNER');
    assistantId = await person('ASSISTANT');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, assistantId] } } });
  });

  it('renames one date, which a client then reads', async () => {
    const id = await makeSeries(ownerId, 'LECTURE');
    const result = await update(ownerId, id, {
      title: 'Guest speaker',
      description: 'Bring questions',
      event_type: 'LAB',
    });

    expect(result.isError).toBe(false);
    expect([...result.json.updated_fields].sort()).toEqual(['description', 'event_type', 'title']);
    expect((await read(id)).map(e => [e.title, e.description, e.event_type])).toEqual([
      ['Weekly', null, 'LECTURE'],
      ['Guest speaker', 'Bring questions', 'LAB'],
      ['Weekly', null, 'LECTURE'],
    ]);
  });

  it('lists, and records, only what was stored', async () => {
    const id = await makeSeries(ownerId, 'LECTURE');
    const result = await update(ownerId, id, { title: 'Guest speaker', location: 'Room 1' });

    expect(result.json.updated_fields).toEqual(['title']);
    expect((await auditRows(id)).map(r => (r.data as { fields: string[] }).fields)).toEqual([
      ['title'],
    ]);
  });

  it('lists nothing and records nothing when the date already reads that way', async () => {
    const id = await makeSeries(ownerId, 'LECTURE');
    const result = await update(ownerId, id, { title: 'Weekly' });

    expect(result).toMatchObject({ isError: false, json: { updated_fields: [] } });
    expect(await auditRows(id)).toEqual([]);
  });

  it.each([
    ['clearing the location', { title: 'Guest speaker', location: '' }, /location/],
    [
      'a date the event does not happen on',
      { title: 'Guest speaker', occurrence_date: '2026-09-29T14:00:00.000Z' },
      /does not happen on/,
    ],
    ['an end before the start', { end_time: '2026-09-28T13:00:00.000Z' }, /End time/],
  ])('refuses %s with the reason', async (_name, args, message) => {
    const id = await makeSeries(ownerId, 'LECTURE');
    const result = await update(ownerId, id, args);

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.json)).toMatch(message);
    expect(JSON.stringify(result.json)).toContain('invalid_params');
    expect((await read(id)).map(e => e.title)).toEqual(['Weekly', 'Weekly', 'Weekly']);
  });

  it('refuses a cancelled date with the reason', async () => {
    const id = await makeSeries(ownerId, 'LECTURE');
    await prisma.calendarEventOverride.create({
      data: { event_id: id, date: new Date(OCCURRENCE), is_cancelled: true },
    });
    const result = await update(ownerId, id, { title: 'Guest speaker' });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.json)).toMatch(/invalid_params.*cancelled/);
  });

  it('a start moved alone reports the end it moved too', async () => {
    const id = await makeSeries(ownerId, 'LECTURE');
    const result = await update(ownerId, id, { start_time: '2026-09-28T16:00:00.000Z' });
    expect([...result.json.updated_fields].sort()).toEqual(['end_time', 'start_time']);
  });

  it("'this and future' with a title alone leaves the dates before it once each", async () => {
    const id = await makeSeries(ownerId, 'LECTURE');
    await update(ownerId, id, { title: `Seminar ${id}`, edit_scope: 'this_and_future' });

    expect((await read(id)).map(e => e.title)).toEqual(['Weekly']);
    const next = await prisma.calendarEvent.findFirstOrThrow({ where: { title: `Seminar ${id}` } });
    expect(next.start_time).toEqual(new Date(OCCURRENCE));
  });

  it('records a split that changed no field', async () => {
    const id = await makeSeries(ownerId, 'LECTURE');
    const result = await update(ownerId, id, {
      start_time: OCCURRENCE,
      end_time: '2026-09-28T15:00:00.000Z',
      edit_scope: 'this_and_future',
    });
    expect(result.json.event_id).not.toBe(id);
    expect(await auditRows(result.json.event_id)).toHaveLength(1);
  });

  it('an explicit series title is applied, even one this date already has', async () => {
    const id = await makeSeries(ownerId, 'LECTURE');
    await update(ownerId, id, { title: 'Guest speaker' });
    await update(ownerId, id, { title: 'Guest speaker', edit_scope: 'all' });

    expect((await read(id)).map(e => e.title)).toEqual(Array(3).fill('Guest speaker'));
  });

  it("an assistant's type limit reads the date's own type, and the series' for a series edit", async () => {
    const id = await makeSeries(assistantId, 'OFFICE_HOURS');
    await update(ownerId, id, { event_type: 'LECTURE' });

    // The type this date already has is not a change.
    const same = await update(assistantId, id, { event_type: 'LECTURE', location: 'Room 2' });
    expect(same).toMatchObject({ isError: false, json: { updated_fields: ['location'] } });

    const spread = await update(assistantId, id, { event_type: 'LECTURE', edit_scope: 'all' });
    expect(spread.isError).toBe(true);

    const other = await update(assistantId, id, {
      event_type: 'LECTURE',
      occurrence_date: '2026-10-05T14:00:00.000Z',
    });
    expect(other.isError).toBe(true);
    expect((await read(id)).map(e => e.event_type)).toEqual([
      'OFFICE_HOURS',
      'LECTURE',
      'OFFICE_HOURS',
    ]);
  });

  it.each(['this_only', 'all', 'this_and_future'])(
    "an assistant may not put the series' type over a date that is office hours: %s",
    async edit_scope => {
      const id = await makeSeries(assistantId, 'LECTURE');
      await update(ownerId, id, { event_type: 'OFFICE_HOURS' });

      const result = await update(assistantId, id, { event_type: 'LECTURE', edit_scope });
      expect(result.isError).toBe(true);
      expect((await read(id))[1].event_type).toBe('OFFICE_HOURS');
    }
  );
});

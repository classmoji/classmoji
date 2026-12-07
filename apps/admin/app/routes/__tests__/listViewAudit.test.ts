import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deterministicAuditId } from '@classmoji/services/audit';

/**
 * The admin lists that name people across classrooms record their reads as
 * the detail pages do: a platform row per page load (`people.list.view`,
 * `classrooms.list.view`, `home.view`), for the admin, with counts and the
 * filter's shape only (the search's length, never its text, and nothing of
 * the rows shown). While a search is typed the list reloads, so the loads of
 * one minute with the same view share one row (an upsert on an id derived
 * from the action, the admin, the minute and every filter but the search),
 * and the ⌘K search keeps one row per admin and minute, counting its
 * queries. Like the detail views the row is awaited before the data is
 * handed over, so a read whose row cannot be written fails. A HEAD request
 * writes none, and a CSV export writes its `export` row only.
 */

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  create: vi.fn(),
  users: vi.fn(),
  executeRaw: vi.fn(),
}));

/** Every other query answers empty: these tests are about the row, not the lists. */
const emptyModel = new Proxy(
  {},
  {
    get: (_target, method) => async () =>
      method === 'count' ? 0 : method === 'findUnique' || method === 'findFirst' ? null : [],
  }
);

vi.mock('~/utils/db.server', () => ({
  requirePlatformAdmin: (...a: unknown[]) => mocks.requirePlatformAdmin(...a),
  prisma: new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'platformAuditLog') return { create: (...a: unknown[]) => mocks.create(...a) };
        if (key === 'user') {
          return {
            findMany: (...a: unknown[]) => mocks.users(...a),
            count: async () => 1,
          };
        }
        if (key === '$queryRaw') return async () => [];
        if (key === '$executeRaw') return (...a: unknown[]) => mocks.executeRaw(...a);
        return emptyModel;
      },
    }
  ),
}));
vi.mock('~/utils/insights.server', () => ({
  insightsRange: () => '12w',
  loadInsightsSections: () => ({}),
}));
vi.mock('~/utils/metrics.server', () => ({
  loadKpis: () => Promise.resolve({}),
  loadLatestActivity: async () => [],
}));

const { loadPeople } = await import('../_shell.people/route.server');
const { loadClassrooms } = await import('../_shell.classrooms/route.server');
const { loadHome } = await import('../_shell._index/route.server');
const { loader: searchLoader } = await import('../api.search/route');

const load = <T>(fn: (args: never) => T, path: string, method = 'GET') =>
  fn({ request: new Request(`http://admin.test${path}`, { method }) } as never);

const SECRET_QUERY = 'ada.lovelace@school.edu';

const NOW = new Date('2026-11-29T10:01:30.000Z');
const MINUTE = '2026-11-29T10:01';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requirePlatformAdmin.mockResolvedValue({ user: { id: 'admin-1' } });
  mocks.create.mockResolvedValue({});
  mocks.executeRaw.mockResolvedValue(1);
  mocks.users.mockResolvedValue([
    {
      id: 'user-1',
      name: 'Ada Lovelace',
      email: SECRET_QUERY,
      image: null,
      last_seen_at: null,
      first_sign_in_at: null,
      created_at: new Date('2026-01-01T00:00:00Z'),
      accounts: [],
      classroom_memberships: [],
    },
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

const onlyRow = () => {
  expect(mocks.create).toHaveBeenCalledTimes(1);
  expect(mocks.executeRaw).not.toHaveBeenCalled();
  return mocks.create.mock.calls[0][0].data;
};

/** The one raw statement a load sent: its text and the values bound to it. */
const onlyUpsert = () => {
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
  const [strings, ...values] = mocks.executeRaw.mock.calls[0] as [
    TemplateStringsArray,
    ...unknown[],
  ];
  return { sql: strings.join('?'), values };
};

/** The bound `data` of an upsert (the one JSON value). */
const upsertData = (values: unknown[]) =>
  JSON.parse(values.find(v => typeof v === 'string' && v.startsWith('{')) as string);

describe('people list', () => {
  it('without a search: one row per load, the admin, counts and the filter shape', async () => {
    await load(loadPeople, `/people?role=students&page=2`);

    expect(onlyRow()).toEqual({
      actor_id: 'admin-1',
      action: 'people.list.view',
      target_type: 'users',
      target_id: null,
      classroom_id: null,
      data: {
        rows: 1,
        total: 1,
        page: 2,
        role: 'students',
        sort: 'seen',
        dir: 'desc',
        query_length: 0,
      },
    });
    expect(JSON.stringify(mocks.create.mock.calls)).not.toMatch(/ada|lovelace|user-1/i);
  });

  it('with a search: one upsert on the minute and view, counting the loads, never the text', async () => {
    await load(loadPeople, `/people?q=${encodeURIComponent(SECRET_QUERY)}&role=students&page=2`);

    const { sql, values } = onlyUpsert();
    expect(sql).toContain('INSERT INTO platform_audit_logs');
    expect(sql).toContain('ON CONFLICT ("id") DO UPDATE');
    expect(sql).toContain("'loads'");
    // Every filter but the search is the key: page, chip, sort, direction.
    const id = await deterministicAuditId([
      'people.list.view',
      'admin-1',
      MINUTE,
      [
        ['page', 2],
        ['role', 'students'],
        ['sort', 'seen'],
        ['dir', 'desc'],
      ],
    ]);
    expect(values).toContain(id);
    expect(values).toContain('admin-1');
    expect(upsertData(values)).toEqual({
      rows: 1,
      total: 1,
      page: 2,
      role: 'students',
      sort: 'seen',
      dir: 'desc',
      query_length: SECRET_QUERY.length,
      loads: 1,
    });
    expect(JSON.stringify(values)).not.toContain(SECRET_QUERY);
    expect(JSON.stringify(values)).not.toMatch(/ada|lovelace|user-1/i);
  });

  it('the search is not in the key: another query in the minute names the same row', async () => {
    await load(loadPeople, '/people?q=al&role=students');
    await load(loadPeople, '/people?q=alice&role=students');
    const [first, second] = mocks.executeRaw.mock.calls.map(c => c.slice(1));
    const idOf = (values: unknown[]) =>
      values.find(v => typeof v === 'string' && /^[0-9a-f]{8}-/.test(v));
    expect(idOf(first)).toBe(idOf(second));

    // Another page is a view of its own.
    await load(loadPeople, '/people?q=alice&role=students&page=2');
    expect(idOf(mocks.executeRaw.mock.calls[2].slice(1))).not.toBe(idOf(first));
  });

  it('a load whose row cannot be written fails, as a detail view does', async () => {
    mocks.create.mockRejectedValue(new Error('database away'));
    await expect(load(loadPeople, '/people')).rejects.toThrow('database away');
    mocks.executeRaw.mockRejectedValue(new Error('database away'));
    await expect(load(loadPeople, '/people?q=ada')).rejects.toThrow('database away');
  });

  it('HEAD writes none', async () => {
    await load(loadPeople, '/people', 'HEAD');
    await load(loadPeople, '/people?q=ada', 'HEAD');
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it('a CSV export writes its export row only', async () => {
    await load(loadPeople, '/people?format=csv');
    expect(onlyRow().action).toBe('export');
  });

  it('an unknown chip or sort, a name every object inherits included, falls back to the default', async () => {
    for (const [role, sort] of [
      ['constructor', 'toString'],
      ['__proto__', 'hasOwnProperty'],
      ['nope', 'nope'],
    ]) {
      mocks.create.mockClear();
      await load(loadPeople, `/people?role=${role}&sort=${sort}`);
      expect(onlyRow().data).toMatchObject({ role: null, sort: 'seen' });
    }
  });
});

describe('classrooms list', () => {
  it('one row per load with the filter shape; a provider outside the known two is not copied', async () => {
    await load(loadClassrooms, `/classrooms?status=archived&provider=other%20host&health=problems`);

    expect(onlyRow()).toEqual({
      actor_id: 'admin-1',
      action: 'classrooms.list.view',
      target_type: 'classrooms',
      target_id: null,
      classroom_id: null,
      data: {
        rows: 0,
        total: 0,
        page: 1,
        status: 'archived',
        provider: null,
        problems_only: true,
        sort: 'activity',
        dir: 'desc',
        query_length: 0,
      },
    });
    expect(JSON.stringify(mocks.create.mock.calls)).not.toMatch(/other host/i);
  });

  it('with a search: one upsert on the minute and view, never the text', async () => {
    await load(
      loadClassrooms,
      `/classrooms?q=${encodeURIComponent(SECRET_QUERY)}&status=archived&provider=gitlab&health=problems&sort=name&dir=asc`
    );

    const { sql, values } = onlyUpsert();
    expect(sql).toContain('ON CONFLICT ("id") DO UPDATE');
    const id = await deterministicAuditId([
      'classrooms.list.view',
      'admin-1',
      MINUTE,
      [
        ['page', 1],
        ['status', 'archived'],
        ['provider', 'gitlab'],
        ['problems_only', true],
        ['sort', 'name'],
        ['dir', 'asc'],
      ],
    ]);
    expect(values).toContain(id);
    expect(values).toContain('admin-1');
    expect(upsertData(values)).toMatchObject({
      rows: 0,
      total: 0,
      query_length: SECRET_QUERY.length,
      loads: 1,
    });
    expect(JSON.stringify(values)).not.toContain(SECRET_QUERY);
  });

  it('a known provider is recorded; HEAD writes none; a failed row fails the load', async () => {
    await load(loadClassrooms, '/classrooms?provider=gitlab');
    expect(onlyRow().data).toMatchObject({ provider: 'gitlab', query_length: 0 });

    mocks.create.mockClear();
    await load(loadClassrooms, '/classrooms', 'HEAD');
    expect(mocks.create).not.toHaveBeenCalled();

    mocks.create.mockRejectedValue(new Error('database away'));
    await expect(load(loadClassrooms, '/classrooms')).rejects.toThrow('database away');
    mocks.executeRaw.mockRejectedValue(new Error('database away'));
    await expect(load(loadClassrooms, '/classrooms?q=cs')).rejects.toThrow('database away');
  });

  it('an unknown status, a name every object inherits included, falls back to Active', async () => {
    await load(loadClassrooms, '/classrooms?status=constructor');
    expect(onlyRow().data).toMatchObject({ status: null });
  });

  it('a CSV export writes its export row only', async () => {
    await load(loadClassrooms, '/classrooms?format=csv');
    expect(onlyRow().action).toBe('export');
  });
});

describe('home', () => {
  it('one row per load, with the range only', async () => {
    await load(loadHome, '/');
    expect(onlyRow()).toMatchObject({
      actor_id: 'admin-1',
      action: 'home.view',
      target_type: 'home',
      data: { range: '12w' },
    });
  });

  it('HEAD writes none; a failed row fails the load', async () => {
    await load(loadHome, '/', 'HEAD');
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.create.mockRejectedValue(new Error('database away'));
    await expect(load(loadHome, '/')).rejects.toThrow('database away');
  });

  it('a refused admin writes nothing', async () => {
    mocks.requirePlatformAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(load(loadHome, '/')).rejects.toBeInstanceOf(Response);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe('⌘K search', () => {
  const search = (q: string, method = 'GET') =>
    searchLoader({
      request: new Request(`http://admin.test/api/search?q=${encodeURIComponent(q)}`, { method }),
    } as never) as Promise<Response>;

  it('one upsert per admin and minute that counts the queries, never the text', async () => {
    const res = await search(SECRET_QUERY);
    expect(res.status).toBe(200);

    const { sql, values } = onlyUpsert();
    expect(sql).toContain('INSERT INTO platform_audit_logs');
    expect(sql).toContain('ON CONFLICT ("id") DO UPDATE');
    expect(sql).toContain("'queries'");
    expect(values).toContain(await deterministicAuditId(['search.view', 'admin-1', MINUTE]));
    expect(values).toContain('admin-1');
    expect(JSON.stringify(values)).not.toContain(SECRET_QUERY);
  });

  it('none for a query too short to search, or HEAD', async () => {
    await search('x');
    await search(SECRET_QUERY, 'HEAD');
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });
});

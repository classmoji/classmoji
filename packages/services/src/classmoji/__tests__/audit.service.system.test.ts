/**
 * System rows (a scheduled job or a webhook, no user) with the database
 * mocked: the row `recordSystem` builds, the input it refuses, its failure
 * policy, and that the person's writers (`create`, `record`) never produce
 * one. Against a real database: auditSystemRows.integration.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const findManyMock = vi.fn();
const createMock = vi.fn();

vi.mock('@classmoji/database', () => ({
  default: () => ({
    auditLog: {
      findMany: (...args: unknown[]) => findManyMock(...args),
      create: (...args: unknown[]) => createMock(...args),
      update: vi.fn(),
    },
  }),
}));

vi.mock('@classmoji/database/client', () => ({
  Prisma: { JsonNull: Symbol('JsonNull'), PrismaClientKnownRequestError: class extends Error {} },
}));

const audit = await import('../audit.service.ts');

const input = {
  classroomId: 'class-1',
  action: 'UPDATE' as const,
  resourceType: 'ASSIGNMENT' as const,
  resourceId: 'assignment-1',
  source: 'daily_git_repo_assignments_release',
  data: { released: 3 },
};

beforeEach(() => {
  vi.clearAllMocks();
  findManyMock.mockResolvedValue([]);
  createMock.mockImplementation(({ data }: { data: unknown }) => Promise.resolve(data));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('recordSystem: the row', () => {
  it('no user, no role, the marker and the source as data.tool; always an insert', async () => {
    expect(await audit.recordSystem(input)).toEqual({ written: true });
    expect(createMock).toHaveBeenCalledExactlyOnceWith({
      data: {
        user_id: null,
        classroom_id: 'class-1',
        role: null,
        resource_type: 'ASSIGNMENT',
        resource_id: 'assignment-1',
        action: 'UPDATE',
        data: { released: 3, actor: 'system', tool: 'daily_git_repo_assignments_release' },
      },
    });
    // Never looks for a row to merge into.
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it('the caller’s data cannot override the marker or the source', () => {
    const row = audit.systemAuditRow({
      ...input,
      data: { actor: 'someone', tool: 'web:grades.add', n: 1 },
    });
    expect(row.data).toEqual({ n: 1, actor: 'system', tool: input.source });
    expect(row.user_id).toBeNull();
    expect(row.role).toBeNull();
  });

  it('keeps no data as just the marker and the source, and a numeric id as text', () => {
    const row = audit.systemAuditRow({ ...input, data: undefined, resourceId: 42 });
    expect(row.data).toEqual({ actor: 'system', tool: input.source });
    expect(row.resource_id).toBe('42');
    expect(audit.systemAuditRow({ ...input, resourceId: undefined }).resource_id).toBeNull();
  });

  it('isSystemAuditData reads the marker only from an object', () => {
    expect(audit.isSystemAuditData({ actor: 'system', tool: 'x' })).toBe(true);
    expect(audit.isSystemAuditData({ tool: 'x' })).toBe(false);
    expect(audit.isSystemAuditData(['system'])).toBe(false);
    expect(audit.isSystemAuditData(null)).toBe(false);
  });
});

const invalidSystem = [
  ['no classroom', { ...input, classroomId: '' }, 'missing classroom_id'],
  ['no source', { ...input, source: '' }, 'missing source on a system row'],
  [
    'a counted read (VIEW)',
    { ...input, action: 'VIEW' as const },
    'invalid action "VIEW" on a system row',
  ],
  [
    'a refusal (ACCESS_DENIED)',
    { ...input, action: 'ACCESS_DENIED' as const },
    'invalid action "ACCESS_DENIED" on a system row',
  ],
  [
    'a join (COLLAB_JOIN)',
    { ...input, action: 'COLLAB_JOIN' as const },
    'invalid action "COLLAB_JOIN" on a system row',
  ],
] as const;

describe('recordSystem refuses invalid input', () => {
  it.each(invalidSystem)('throws outside production for %s', async (_label, entry, reason) => {
    vi.stubEnv('NODE_ENV', 'development');
    await expect(audit.recordSystem(entry)).rejects.toMatchObject({
      name: 'AuditInputError',
      message: `Audit row not written: ${reason}`,
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  it.each(invalidSystem)(
    'in production, one audit_miss line for %s and { written: false }',
    async (_label, entry, reason) => {
      vi.stubEnv('NODE_ENV', 'production');
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await audit.recordSystem(entry)).toEqual({ written: false, reason: 'invalid input' });
      expect(error).toHaveBeenCalledExactlyOnceWith(
        'audit_miss',
        JSON.stringify({ reason, row: audit.systemAuditRow(entry) })
      );
      expect(createMock).not.toHaveBeenCalled();
    }
  );

  it('createSystem refuses a row with a user, a role or no marker', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const row = audit.systemAuditRow(input);
    for (const bad of [
      { ...row, user_id: 'user-1' },
      { ...row, role: 'OWNER' },
      { ...row, data: { tool: input.source } },
    ]) {
      await expect(audit.createSystem(bad as never)).rejects.toThrow('not a system row');
    }
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe('recordSystem: report a failed write and continue', () => {
  it('tries once more after a database error, and the row is written', async () => {
    createMock.mockRejectedValueOnce(new Error('connection reset'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await audit.recordSystem(input)).toEqual({ written: true });
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
  });

  it('after two database errors: not written, one audit_miss line with the row, no throw', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    createMock.mockRejectedValue(new Error('database away'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await audit.recordSystem(input)).toEqual({
      written: false,
      reason: 'audit write failed: database away',
    });
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'audit_miss',
      JSON.stringify({
        reason: 'audit write failed: database away',
        row: audit.systemAuditRow(input),
      })
    );
  });

  it('runs the same rule over any writer (recordSystemWith)', async () => {
    const write = vi.fn().mockRejectedValue(new Error('down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await audit.recordSystemWith(write, input)).toMatchObject({ written: false });
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledWith(audit.systemAuditRow(input));
  });
});

describe('a person’s writers never produce a system row', () => {
  const person = {
    user_id: 'user-1',
    classroom_id: 'class-1',
    role: 'TEACHER' as string | null,
    resource_type: 'PAGES' as const,
    resource_id: 'page-1',
    action: 'UPDATE' as const,
    data: { tool: 'web:pages.update' },
  };

  it.each([
    ['a null user', { ...person, user_id: null as unknown as string }, 'missing user_id'],
    [
      'a null user carrying the marker',
      {
        ...person,
        user_id: null as unknown as string,
        role: null,
        data: { actor: 'system', tool: 'web:pages.update' },
      },
      'missing user_id',
    ],
    [
      'a user carrying the marker',
      { ...person, data: { actor: 'system', tool: 'web:pages.update' } },
      'a row with a user cannot carry data.actor "system"',
    ],
    [
      'a read by a user carrying the marker',
      { ...person, action: 'VIEW' as const, data: { actor: 'system', tool: 'web:pages.read' } },
      'a row with a user cannot carry data.actor "system"',
    ],
  ])('create refuses %s (AuditInputError outside production)', async (_label, entry, reason) => {
    vi.stubEnv('NODE_ENV', 'development');
    await expect(audit.create(entry)).rejects.toMatchObject({
      name: 'AuditInputError',
      message: `Audit row not written: ${reason}`,
    });
    await expect(audit.record(entry)).rejects.toMatchObject({ name: 'AuditInputError' });
    expect(createMock).not.toHaveBeenCalled();
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it('in production a user row carrying the marker is not written: one audit_miss line', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const entry = { ...person, data: { actor: 'system', tool: 'web:pages.update' } };
    expect(await audit.record(entry)).toEqual({ written: false, reason: 'invalid input' });
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'audit_miss',
      JSON.stringify({ reason: 'a row with a user cannot carry data.actor "system"', row: entry })
    );
    expect(createMock).not.toHaveBeenCalled();
  });

  it('an actor key with another value is ordinary data', async () => {
    await audit.create({ ...person, data: { actor: 'teacher', tool: 'web:pages.update' } });
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it('recordForActor rows cannot carry the marker either', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    await expect(
      audit.recordForActor(
        { userId: 'user-1', role: 'OWNER', tool: 'web:x' },
        {
          classroomId: 'class-1',
          resourceType: 'PAGES',
          action: 'UPDATE',
          data: { actor: 'system' },
        }
      )
    ).rejects.toMatchObject({ name: 'AuditInputError' });
  });
});

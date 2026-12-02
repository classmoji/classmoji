/**
 * audit.service error reports, with the database mocked. `record` retries a
 * failed write once: a row that is finally NOT written is reported once as
 * `audit.write` (beside its `audit_miss` line), a blip the retry recovered is
 * not reported at all. `create` itself reports nothing (it throws to its
 * caller as before). A row dropped for invalid input in production is
 * reported as `audit.skipped`; a repeat counted on its row reports nothing;
 * with no reporter registered nothing changes.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  setErrorReporter,
  type ErrorReporter,
  type ReportContext,
} from '@classmoji/utils/error-report';

const findManyMock = vi.fn();
const createMock = vi.fn();
const updateMock = vi.fn();
const platformCreateMock = vi.fn();
const executeRawMock = vi.fn();

class FakeKnownRequestError extends Error {
  code: string;
  constructor(code: string) {
    super(`known request error ${code}`);
    this.code = code;
  }
}

vi.mock('@classmoji/database', () => ({
  default: () => ({
    auditLog: {
      findMany: (...args: unknown[]) => findManyMock(...args),
      create: (...args: unknown[]) => createMock(...args),
      update: (...args: unknown[]) => updateMock(...args),
    },
    platformAuditLog: { create: (...args: unknown[]) => platformCreateMock(...args) },
    $executeRaw: (...args: unknown[]) => executeRawMock(...args),
  }),
}));

vi.mock('@classmoji/database/client', () => ({
  Prisma: { JsonNull: Symbol('JsonNull'), PrismaClientKnownRequestError: FakeKnownRequestError },
}));

const audit = await import('../audit.service.ts');

const entry = {
  user_id: 'user-1',
  classroom_id: 'class-1',
  role: 'TEACHER' as string | null,
  resource_type: 'SLIDES' as const,
  resource_id: 'slide-1',
  action: 'UPDATE' as const,
  data: { tool: 'web:slides.save', note_length: 12 },
};

let captured: Array<{ error: unknown; context: ReportContext }>;
const reporter: ErrorReporter = {
  capture: (error, context) => captured.push({ error, context }),
  flush: async () => true,
};

beforeEach(() => {
  vi.clearAllMocks();
  captured = [];
  setErrorReporter(reporter);
  findManyMock.mockResolvedValue([]);
  executeRawMock.mockResolvedValue(1);
  createMock.mockImplementation(({ data }: { data: unknown }) => Promise.resolve(data));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  setErrorReporter(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('record: a failed audit write', () => {
  it('is reported once as audit.write after the retry gives up, and never throws', async () => {
    const first = new Error('connection terminated');
    const second = new Error('connection terminated again');
    createMock.mockRejectedValueOnce(first).mockRejectedValueOnce(second);

    await expect(audit.record(entry)).resolves.toMatchObject({ written: false });

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(captured).toHaveLength(1);
    expect(captured[0].error).toBe(second);
    expect(captured[0].context).toEqual({
      surface: 'audit.write',
      tags: { action: 'UPDATE', resource_type: 'SLIDES', tool: 'web:slides.save' },
    });
    // The audit_miss line staging writes is still there, once.
    const misses = vi.mocked(console.error).mock.calls.filter(call => call[0] === 'audit_miss');
    expect(misses).toHaveLength(1);
  });

  it('is not reported when the retry writes the row', async () => {
    createMock.mockRejectedValueOnce(new Error('blip'));

    await expect(audit.record(entry)).resolves.toEqual({ written: true });

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(captured).toHaveLength(0);
  });

  it('is reported when the repeat lookup of a read fails twice', async () => {
    findManyMock.mockRejectedValue(new Error('query timeout'));

    await audit.record({ ...entry, action: 'VIEW' });

    expect(captured).toHaveLength(1);
    expect(captured[0].context.tags).toMatchObject({ action: 'VIEW' });
  });

  it('changes nothing without a reporter', async () => {
    setErrorReporter(null);
    createMock.mockRejectedValue(new Error('connection terminated'));

    await expect(audit.record(entry)).resolves.toMatchObject({ written: false });
    expect(captured).toHaveLength(0);
  });
});

describe('create: a failed write', () => {
  it('is thrown unchanged and not reported (the caller decides)', async () => {
    const failure = new Error('connection terminated');
    createMock.mockRejectedValueOnce(failure);

    await expect(audit.create(entry)).rejects.toBe(failure);
    expect(captured).toHaveLength(0);
  });
});

describe('writes that succeed', () => {
  it('report nothing', async () => {
    await expect(audit.record(entry)).resolves.toEqual({ written: true });
    expect(captured).toHaveLength(0);
  });

  it('count a repeat read on its row: no insert, nothing reported', async () => {
    const stamp = new Date();
    findManyMock.mockResolvedValueOnce([
      { id: 'row-1', action: 'VIEW', role: 'TEACHER', data: entry.data, timestamp: stamp },
    ]);
    updateMock.mockResolvedValueOnce({ id: 'row-1', count: 2 });

    await expect(audit.record({ ...entry, action: 'VIEW' })).resolves.toEqual({ written: true });

    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(createMock).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('report nothing when the repeated row vanished and a new one is inserted (P2025)', async () => {
    const stamp = new Date();
    findManyMock.mockResolvedValueOnce([
      { id: 'row-1', action: 'VIEW', role: 'TEACHER', data: entry.data, timestamp: stamp },
    ]);
    updateMock.mockRejectedValueOnce(new FakeKnownRequestError('P2025'));

    await expect(audit.record({ ...entry, action: 'VIEW' })).resolves.toEqual({ written: true });

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(0);
  });
});

describe('a row dropped for invalid input', () => {
  it('in production, is reported once as audit.skipped (warning) and not written', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    await expect(audit.record({ ...entry, role: 'ADMIN' })).resolves.toMatchObject({
      written: false,
    });

    expect(createMock).not.toHaveBeenCalled();
    expect(captured).toHaveLength(1);
    expect(captured[0].context).toEqual({
      surface: 'audit.skipped',
      level: 'warning',
      tags: {
        action: 'UPDATE',
        resource_type: 'SLIDES',
        tool: 'web:slides.save',
        reason: 'invalid_role',
      },
    });
    // The message is a closed reason, never the caller's input.
    expect((captured[0].error as Error).message).toBe('Audit row not written: invalid_role');
    expect(JSON.stringify(captured[0])).not.toContain('ADMIN');
    expect(JSON.stringify(captured[0])).not.toContain('user-1');
  });

  it('leaves an unknown action out of the tags', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    await audit.create({ ...entry, action: 'EXPORT' as unknown as 'UPDATE' });

    expect(captured).toHaveLength(1);
    expect(captured[0].context.tags).toMatchObject({ action: undefined, reason: 'invalid_action' });
  });

  it('outside production, throws AuditInputError from create and record, and reports nothing', async () => {
    vi.stubEnv('NODE_ENV', 'development');

    await expect(audit.create({ ...entry, classroom_id: '' })).rejects.toSatisfy(
      audit.isAuditInputError
    );
    await expect(audit.record({ ...entry, classroom_id: '' })).rejects.toThrow(
      'missing classroom_id'
    );
    expect(createMock).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('in production, an AuditInputError from the writer is reported as audit.skipped', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    const result = await audit.recordWith(async () => {
      throw new audit.AuditInputError('missing role');
    }, entry);

    expect(result).toMatchObject({ written: false });
    expect(captured).toHaveLength(1);
    expect(captured[0].context).toMatchObject({
      surface: 'audit.skipped',
      tags: { reason: 'invalid_input' },
    });
  });
});

describe('recordNonMemberRefusal', () => {
  it('reports a failed write as audit.write and still resolves', async () => {
    const failure = new Error('connection terminated');
    executeRawMock.mockRejectedValueOnce(failure);

    await expect(
      audit.recordNonMemberRefusal({ userId: 'user-1', classroomId: 'class-1' })
    ).resolves.toBeUndefined();

    expect(captured).toHaveLength(1);
    expect(captured[0].error).toBe(failure);
    expect(captured[0].context).toEqual({
      surface: 'audit.write',
      tags: { action: 'ACCESS_DENIED', resource_type: 'CLASSROOM', tool: 'gate' },
    });
  });

  it('reports a row dropped for a missing id as audit.skipped, in production only', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    await audit.recordNonMemberRefusal({ userId: '', classroomId: 'class-1' });
    expect(captured).toHaveLength(0);

    vi.stubEnv('NODE_ENV', 'production');
    await audit.recordNonMemberRefusal({ userId: '', classroomId: 'class-1' });
    expect(executeRawMock).not.toHaveBeenCalled();
    expect(captured).toHaveLength(1);
    expect(captured[0].context).toMatchObject({
      surface: 'audit.skipped',
      tags: { reason: 'missing_user' },
    });
  });

  it('reports nothing when the write succeeds', async () => {
    await audit.recordNonMemberRefusal({ userId: 'user-1', classroomId: 'class-1' });
    expect(captured).toHaveLength(0);
  });
});

describe('recordPlatformAudit', () => {
  const row = {
    actor_id: 'admin-1',
    action: 'oauth_grants.revoke',
    target_type: 'user',
    target_id: 'user-1',
    classroom_id: null,
    data: { tool: 'auth:oauth_grants.revoke' },
  };

  it('after two failed writes: reported once as audit.write, one audit_miss line, resolves', async () => {
    const failure = new Error('connection terminated');
    platformCreateMock.mockRejectedValue(failure);

    await expect(audit.recordPlatformAudit(row)).resolves.toEqual({
      written: false,
      reason: 'platform audit write failed: connection terminated',
    });

    expect(platformCreateMock).toHaveBeenCalledTimes(2);
    expect(captured).toHaveLength(1);
    expect(captured[0].error).toBe(failure);
    expect(captured[0].context).toEqual({
      surface: 'audit.write',
      tags: {
        action: 'oauth_grants.revoke',
        resource_type: 'user',
        table: 'platform_audit_logs',
      },
    });
    const misses = vi.mocked(console.error).mock.calls.filter(call => call[0] === 'audit_miss');
    expect(misses).toHaveLength(1);
    expect(JSON.parse(String(misses[0][1]))).toEqual({
      reason: 'platform audit write failed: connection terminated',
      row,
    });
  });

  it('tries once more after a failed write; a write the retry lands reports nothing', async () => {
    platformCreateMock.mockRejectedValueOnce(new Error('connection reset'));
    platformCreateMock.mockResolvedValueOnce({});

    await expect(audit.recordPlatformAudit(row)).resolves.toEqual({ written: true });

    expect(platformCreateMock).toHaveBeenCalledTimes(2);
    expect(captured).toHaveLength(0);
    expect(vi.mocked(console.error)).not.toHaveBeenCalled();
  });

  it('reports nothing when the write succeeds', async () => {
    platformCreateMock.mockResolvedValueOnce({});
    await expect(audit.recordPlatformAudit(row)).resolves.toEqual({ written: true });
    expect(platformCreateMock).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(0);
  });
});

describe('recordNonMemberRefusal: retried only when nothing was written', () => {
  /** An error the database answered the statement with (Prisma 7 over the pg adapter). */
  const answered = (sqlState: string) =>
    Object.assign(new Error(`Raw query failed. Code: \`${sqlState}\``), {
      code: 'P2010',
      meta: { driverAdapterError: { cause: { originalCode: sqlState, kind: 'postgres' } } },
    });
  const notSent = () =>
    new Error('Connection failed while connecting', { cause: new Error('ECONNREFUSED') });
  const misses = () => vi.mocked(console.error).mock.calls.filter(call => call[0] === 'audit_miss');

  it.each([
    ['no connection was made', notSent],
    ['the pool had no free connection', () => new Error('timeout exceeded when trying to connect')],
    ['a serialization failure (40001)', () => answered('40001')],
    ['a cancelled statement (57014)', () => answered('57014')],
  ])('%s: tried once more, and the retry that lands reports nothing', async (_label, error) => {
    executeRawMock.mockRejectedValueOnce(error());
    executeRawMock.mockResolvedValueOnce(1);

    await audit.recordNonMemberRefusal({ userId: 'user-1', classroomId: 'class-1' });

    expect(executeRawMock).toHaveBeenCalledTimes(2);
    expect(captured).toHaveLength(0);
    expect(misses()).toHaveLength(0);
  });

  it.each([
    // The statement may have been committed: a second try could count the refusal twice.
    [
      'a connection lost while the statement ran',
      () => new Error('Connection terminated unexpectedly'),
    ],
    ['an error of an unknown shape', () => new Error('something else')],
    // Refused for its input: the same statement fails the same way again.
    ['an unknown user or classroom (23503)', () => answered('23503')],
    ['bad data (22P02)', () => answered('22P02')],
    // The session ended: when the statement stopped is not known.
    ['the server shutting down (57P01)', () => answered('57P01')],
    ['a connection exception (08006)', () => answered('08006')],
  ])('%s: not tried again; one audit_miss line, reported once', async (_label, error) => {
    const failure = error();
    executeRawMock.mockRejectedValueOnce(failure);

    await audit.recordNonMemberRefusal({ userId: 'user-1', classroomId: 'class-1' });

    expect(executeRawMock).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    expect(captured[0].error).toBe(failure);
    expect(misses()).toHaveLength(1);
  });

  it('a retry that fails too: one audit_miss line and one report, for the last failure', async () => {
    const last = notSent();
    executeRawMock.mockRejectedValueOnce(notSent()).mockRejectedValueOnce(last);

    await expect(
      audit.recordNonMemberRefusal({ userId: 'user-1', classroomId: 'class-1' })
    ).resolves.toBeUndefined();

    expect(executeRawMock).toHaveBeenCalledTimes(2);
    expect(captured).toHaveLength(1);
    expect(captured[0].error).toBe(last);
    expect(misses()).toHaveLength(1);
    expect(JSON.parse(String(misses()[0][1])).reason).toBe(
      'non-member refusal write failed: Connection failed while connecting'
    );
  });
});

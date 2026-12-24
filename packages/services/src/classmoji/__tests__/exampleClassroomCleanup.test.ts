/**
 * Unit tests for deleteAbandonedExampleClassrooms: every example classroom
 * older than the cutoff goes, used or not; one with media is purged from R2
 * first, and kept for the next run if that purge fails. The sandboxes are
 * deleted in chunks, each chunk and its platform row one transaction; a chunk
 * that fails is retried one sandbox at a time, so only the sandbox that fails
 * alone stays (the rollback itself is pinned on a real database in
 * classroomDeleteRecord.integration.test.ts). The run keeps to its time
 * budget, driven here through `clock`. Prisma and the media store are mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const classroomFindMany = vi.fn();
const classroomDeleteMany = vi.fn();
const auditLogCount = vi.fn();
const platformAuditCreate = vi.fn();
const purgeClassroomMedia = vi.fn();
const transaction = vi.fn();
const queryRaw = vi.fn();

vi.mock('@classmoji/database', () => {
  const client: Record<string, unknown> = {
    classroom: {
      findMany: (...a: unknown[]) => classroomFindMany(...a),
      deleteMany: (...a: unknown[]) => classroomDeleteMany(...a),
    },
    auditLog: { count: (...a: unknown[]) => auditLogCount(...a) },
    platformAuditLog: { create: (...a: unknown[]) => platformAuditCreate(...a) },
    $queryRaw: (...a: unknown[]) => queryRaw(...a),
  };
  // An interactive transaction over the same models.
  client.$transaction = (fn: (tx: unknown) => unknown, options: unknown) => {
    transaction(options);
    return fn(client);
  };
  return { default: () => client };
});

vi.mock('../../media/index.ts', () => ({
  purgeClassroomMedia: (...a: unknown[]) => purgeClassroomMedia(...a),
}));
// No bucket unless a test says so (the full run's env may carry one).
const bucket = vi.hoisted(() => ({ configured: false }));
const purgeStoredFiles = vi.fn(async () => ({ deleted: 0 }));
vi.mock('../../media/purgeStoredFiles.ts', () => ({
  purgeStoredFiles: (...a: unknown[]) => purgeStoredFiles(...(a as [])),
}));
vi.mock('../../media/mediaConfig.ts', () => ({ isMediaConfigured: () => bucket.configured }));

const { deleteAbandonedExampleClassrooms, SANDBOX_SWEEP_BUDGET_MS } =
  await import('../exampleClassroom.service.ts');

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-09-16T12:00:00Z');
const sandbox = (id: string, media = 0) => ({ id, _count: { media_objects: media } });

/** Audit rows per sandbox, as `auditLog.count` answers for a set of ids. */
const AUDIT_ROWS: Record<string, number> = {
  a: 2,
  b: 0,
  c: 5,
  'with-media': 4,
  plain: 1,
  stuck: 7,
};

let consoleError: { mock: { calls: unknown[][] } };
const auditMisses = () => consoleError.mock.calls.filter(call => call[0] === 'audit_miss');

/** The one platform row the sweep wrote, as `platformAuditLog.create` got it. */
const sweepRecord = (classrooms: number, auditRows: number) => ({
  data: {
    actor_id: null,
    action: 'classroom.delete_sandboxes',
    target_type: 'classrooms',
    target_id: null,
    classroom_id: null,
    data: { classrooms, audit_rows: auditRows },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  auditLogCount.mockImplementation(
    async ({ where }: { where: { classroom_id: { in: string[] } } }) =>
      where.classroom_id.in.reduce((sum, id) => sum + (AUDIT_ROWS[id] ?? 0), 0)
  );
  platformAuditCreate.mockImplementation(async ({ data }: { data: unknown }) => data);
  classroomDeleteMany.mockImplementation(async ({ where }: { where: { id: unknown } }) => ({
    count: typeof where.id === 'string' ? 1 : (where.id as { in: string[] }).in.length,
  }));
  purgeClassroomMedia.mockResolvedValue(undefined);
  queryRaw.mockResolvedValue([]);
  bucket.configured = false;
});

/** The statement_timeout each transaction set, in order (ms, as text). */
const statementTimeouts = () =>
  queryRaw.mock.calls
    .filter(([strings]) =>
      (strings as string[]).join('?').includes("set_config('statement_timeout'")
    )
    .map(([, value]) => value);

describe('deleteAbandonedExampleClassrooms', () => {
  it('only considers example classrooms older than the cutoff (3 days by default)', async () => {
    classroomFindMany.mockResolvedValue([]);
    await deleteAbandonedExampleClassrooms({ now });
    const where = classroomFindMany.mock.calls[0][0].where;
    expect(where.is_example).toBe(true);
    expect(where.created_at.lt).toEqual(new Date(now.getTime() - 3 * DAY));
  });

  it('deletes every one of them, however much it was used', async () => {
    classroomFindMany.mockResolvedValue([sandbox('a'), sandbox('b'), sandbox('c')]);

    const report = await deleteAbandonedExampleClassrooms({ now });

    expect(report).toEqual({ candidates: 3, deleted: 3, kept: 0 });
    expect(classroomDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['a', 'b', 'c'] }, is_example: true },
    });
    expect(purgeClassroomMedia).not.toHaveBeenCalled();
    // Their audit rows are counted before the delete takes them.
    expect(auditLogCount.mock.invocationCallOrder[0]).toBeLessThan(
      classroomDeleteMany.mock.invocationCallOrder[0]
    );
    expect(platformAuditCreate).toHaveBeenCalledTimes(1);
    expect(platformAuditCreate).toHaveBeenCalledWith(sweepRecord(3, 7));
    expect(auditMisses()).toEqual([]);
  });

  it("purges a sandbox's media from R2 before deleting it", async () => {
    classroomFindMany.mockResolvedValue([sandbox('with-media', 2)]);

    const report = await deleteAbandonedExampleClassrooms({ now });

    expect(report).toEqual({ candidates: 1, deleted: 1, kept: 0 });
    expect(purgeClassroomMedia).toHaveBeenCalledWith('with-media');
    expect(purgeClassroomMedia.mock.invocationCallOrder[0]).toBeLessThan(
      classroomDeleteMany.mock.invocationCallOrder[0]
    );
    expect(classroomDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['with-media'] }, is_example: true },
    });
    expect(platformAuditCreate).toHaveBeenCalledWith(sweepRecord(1, 4));
  });

  it('keeps one whose media purge fails, for the next run, and deletes the rest', async () => {
    classroomFindMany.mockResolvedValue([sandbox('plain'), sandbox('stuck', 1)]);
    purgeClassroomMedia.mockRejectedValueOnce(new Error('R2 down'));

    const report = await deleteAbandonedExampleClassrooms({ now });

    expect(report).toEqual({ candidates: 2, deleted: 1, kept: 1 });
    expect(classroomDeleteMany).toHaveBeenCalledTimes(1);
    expect(classroomDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['plain'] }, is_example: true },
    });
    // Only what was deleted is counted: the kept sandbox's rows are not.
    expect(platformAuditCreate).toHaveBeenCalledWith(sweepRecord(1, 1));
  });

  it('purges each sandbox’s hand-in files when there is a bucket, and keeps one whose purge fails', async () => {
    bucket.configured = true;
    classroomFindMany.mockResolvedValue([sandbox('a'), sandbox('stuck'), sandbox('m', 1)]);
    purgeStoredFiles.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === 'stuck') throw new Error('listing failed');
      return { deleted: 0 };
    });

    const report = await deleteAbandonedExampleClassrooms({ now });

    expect(report).toEqual({ candidates: 3, deleted: 2, kept: 1 });
    expect(purgeStoredFiles.mock.calls.map(c => (c as unknown[])[0])).toEqual(['a', 'stuck', 'm']);
    expect(purgeClassroomMedia).toHaveBeenCalledExactlyOnceWith('m');
    expect(classroomDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['a', 'm'] }, is_example: true },
    });
    purgeStoredFiles.mockReset();
    purgeStoredFiles.mockResolvedValue({ deleted: 0 });
  });

  it('calls no bucket purge with no bucket and no media', async () => {
    classroomFindMany.mockResolvedValue([sandbox('a')]);
    await deleteAbandonedExampleClassrooms({ now });
    expect(purgeStoredFiles).not.toHaveBeenCalled();
  });

  it('deletes nothing when there is nothing old enough', async () => {
    classroomFindMany.mockResolvedValue([]);
    expect(await deleteAbandonedExampleClassrooms({ now })).toEqual({
      candidates: 0,
      deleted: 0,
      kept: 0,
    });
    expect(classroomDeleteMany).not.toHaveBeenCalled();
    expect(platformAuditCreate).not.toHaveBeenCalled();
  });

  it('writes no record when every candidate is kept', async () => {
    classroomFindMany.mockResolvedValue([sandbox('stuck', 1)]);
    purgeClassroomMedia.mockRejectedValueOnce(new Error('R2 down'));

    expect(await deleteAbandonedExampleClassrooms({ now })).toEqual({
      candidates: 1,
      deleted: 0,
      kept: 1,
    });
    expect(platformAuditCreate).not.toHaveBeenCalled();
  });

  it('deletes and records in one transaction, with every sandbox still due', async () => {
    classroomFindMany.mockResolvedValue([sandbox('plain'), sandbox('with-media', 1)]);

    expect(await deleteAbandonedExampleClassrooms({ now })).toEqual({
      candidates: 2,
      deleted: 2,
      kept: 0,
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(classroomDeleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: ['plain', 'with-media'] }, is_example: true },
    });
    // The purge happens before the transaction opens.
    expect(purgeClassroomMedia.mock.invocationCallOrder[0]).toBeLessThan(
      auditLogCount.mock.invocationCallOrder[0]
    );
    expect(platformAuditCreate).toHaveBeenCalledExactlyOnceWith(sweepRecord(2, 5));
  });

  it('runs each chunk with a limit long enough for its cascade, not the 5 s default', async () => {
    classroomFindMany.mockResolvedValue([sandbox('a')]);
    await deleteAbandonedExampleClassrooms({ now });
    expect(transaction).toHaveBeenCalledExactlyOnceWith({ maxWait: 10_000, timeout: 600_000 });
    // And Postgres holds the cascade to it: Prisma checks only between statements.
    expect(statementTimeouts()).toEqual(['600000']);
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      classroomDeleteMany.mock.invocationCallOrder[0]
    );
  });

  it('deletes in chunks, one transaction and one row per chunk, oldest first', async () => {
    const ids = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];
    classroomFindMany.mockResolvedValue(ids.map(id => sandbox(id)));

    expect(await deleteAbandonedExampleClassrooms({ now })).toEqual({
      candidates: 7,
      deleted: 7,
      kept: 0,
    });
    expect(classroomFindMany.mock.calls[0][0].orderBy).toEqual([
      { created_at: 'asc' },
      { id: 'asc' },
    ]);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(classroomDeleteMany.mock.calls.map(call => call[0].where.id.in)).toEqual([
      ['s1', 's2', 's3', 's4', 's5'],
      ['s6', 's7'],
    ]);
    expect(platformAuditCreate.mock.calls.map(call => call[0].data.data.classrooms)).toEqual([
      5, 2,
    ]);
  });

  const deleteFailures = () =>
    consoleError.mock.calls.filter(call =>
      String(call[0]).includes('sandbox delete failed; kept until next run')
    );

  it('a chunk that fails is retried one by one: only the sandbox that fails alone stays', async () => {
    const ids = ['s1', 'bad', 's3', 's4', 's5'];
    classroomFindMany.mockResolvedValue(ids.map(id => sandbox(id)));
    AUDIT_ROWS.s1 = 1;
    AUDIT_ROWS.s3 = 3;
    // Any delete that includes 'bad' fails (its transaction takes it back).
    classroomDeleteMany.mockImplementation(
      async ({ where }: { where: { id: { in: string[] } } }) => {
        if (where.id.in.includes('bad')) throw new Error('statement timeout');
        return { count: where.id.in.length };
      }
    );

    try {
      const report = await deleteAbandonedExampleClassrooms({ now });

      expect(report).toEqual({ candidates: 5, deleted: 4, kept: 1 });
      expect(classroomDeleteMany.mock.calls.map(call => call[0].where.id.in)).toEqual([
        ids,
        ['s1'],
        ['bad'],
        ['s3'],
        ['s4'],
        ['s5'],
      ]);
      // The chunk with the chunk's limit, then each sandbox with the shorter one.
      expect(transaction.mock.calls.map(call => call[0])).toEqual([
        { maxWait: 10_000, timeout: 600_000 },
        ...ids.map(() => ({ maxWait: 10_000, timeout: 120_000 })),
      ]);
      // One row per sandbox that went, with its own counts; none for the chunk.
      expect(platformAuditCreate.mock.calls.map(call => call[0])).toEqual([
        sweepRecord(1, 1),
        sweepRecord(1, 3),
        sweepRecord(1, 0),
        sweepRecord(1, 0),
      ]);
      expect(
        consoleError.mock.calls.filter(call => String(call[0]).includes('retrying one by one'))
      ).toEqual([
        [
          '[exampleClassroom] sandbox chunk delete failed; retrying one by one',
          { classroomIds: ids, error: 'statement timeout' },
        ],
      ]);
      expect(deleteFailures()).toEqual([
        [
          '[exampleClassroom] sandbox delete failed; kept until next run',
          { classroomIds: ['bad'], error: 'statement timeout' },
        ],
      ]);
      expect(auditMisses()).toEqual([]);
    } finally {
      delete AUDIT_ROWS.s1;
      delete AUDIT_ROWS.s3;
    }
  });

  it('a chunk whose row cannot be written is retried one by one, each with its own row', async () => {
    classroomFindMany.mockResolvedValue([sandbox('a'), sandbox('c'), sandbox('plain')]);
    // The first chunk's row cannot be written; its transaction takes the delete back.
    platformAuditCreate.mockRejectedValueOnce(new Error('database down'));

    const report = await deleteAbandonedExampleClassrooms({ now, chunkSize: 2 });

    expect(report).toEqual({ candidates: 3, deleted: 3, kept: 0 });
    expect(platformAuditCreate.mock.calls.map(call => call[0])).toEqual([
      sweepRecord(2, 7), // refused
      sweepRecord(1, 1), // plain's chunk
      sweepRecord(1, 2), // then a and c, each alone
      sweepRecord(1, 5),
    ]);
    expect(deleteFailures()).toEqual([]);
    expect(auditMisses()).toEqual([]);
  });

  it('a lone sandbox whose delete fails is logged and kept, not retried', async () => {
    classroomFindMany.mockResolvedValue([sandbox('a'), sandbox('plain')]);
    platformAuditCreate.mockRejectedValueOnce(new Error('database down'));

    const report = await deleteAbandonedExampleClassrooms({ now, chunkSize: 1 });

    expect(report).toEqual({ candidates: 2, deleted: 1, kept: 1 });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(platformAuditCreate).toHaveBeenLastCalledWith(sweepRecord(1, 1));
    expect(deleteFailures()).toEqual([
      [
        '[exampleClassroom] sandbox delete failed; kept until next run',
        { classroomIds: ['a'], error: 'database down' },
      ],
    ]);
  });

  describe('its time budget', () => {
    const MIN = 60_000;
    let t: number;
    const clock = () => t;
    let consoleWarn: { mock: { calls: unknown[][] } };
    const outOfTimeWarnings = () =>
      consoleWarn.mock.calls.filter(call => String(call[0]).includes('sweep out of time'));

    beforeEach(() => {
      t = 1_000_000;
      consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it('is 14 minutes by default, inside the 15-minute task', () => {
      expect(SANDBOX_SWEEP_BUDGET_MS).toBe(14 * MIN);
      expect(SANDBOX_SWEEP_BUDGET_MS).toBeLessThan(900_000);
    });

    it("cuts a transaction's limit to the time left, in Prisma and in Postgres", async () => {
      classroomFindMany.mockResolvedValue([sandbox('a')]);

      await deleteAbandonedExampleClassrooms({ now, clock, budgetMs: 5 * MIN });

      // 5 minutes left, less the 10 s wait for a connection.
      expect(transaction).toHaveBeenCalledExactlyOnceWith({ maxWait: 10_000, timeout: 290_000 });
      expect(statementTimeouts()).toEqual(['290000']);
    });

    it("runs every chunk before a failed chunk's retries", async () => {
      const ids = ['s1', 'bad', 's3', 's4', 's5', 's6', 's7'];
      classroomFindMany.mockResolvedValue(ids.map(id => sandbox(id)));
      classroomDeleteMany.mockImplementation(
        async ({ where }: { where: { id: { in: string[] } } }) => {
          if (where.id.in.includes('bad')) throw new Error('statement timeout');
          return { count: where.id.in.length };
        }
      );

      expect(await deleteAbandonedExampleClassrooms({ now, clock })).toEqual({
        candidates: 7,
        deleted: 6,
        kept: 1,
      });
      expect(classroomDeleteMany.mock.calls.map(call => call[0].where.id.in)).toEqual([
        ['s1', 'bad', 's3', 's4', 's5'],
        ['s6', 's7'],
        ['s1'],
        ['bad'],
        ['s3'],
        ['s4'],
        ['s5'],
      ]);
      // The healthy chunk is still one row.
      expect(platformAuditCreate.mock.calls.map(call => call[0].data.data.classrooms)).toEqual([
        2, 1, 1, 1, 1,
      ]);
    });

    it('a sandbox that always runs out of time keeps only itself, run after run', async () => {
      const ids = ['bad', 's2', 's3', 's4', 's5', 's6'];
      // Each delete that includes 'bad' runs out its whole limit, then fails.
      classroomDeleteMany.mockImplementation(
        async ({ where }: { where: { id: { in: string[] } } }) => {
          if (where.id.in.includes('bad')) {
            t += transaction.mock.calls.at(-1)![0].timeout + 10_000;
            throw new Error('canceling statement due to statement timeout');
          }
          return { count: where.id.in.length };
        }
      );

      // Run 1: the chunk (10 min) and bad alone (2 min) time out; the rest go,
      // each with the time left (14 min budget, each wait for a connection 10 s).
      classroomFindMany.mockResolvedValue(ids.map(id => sandbox(id)));
      expect(await deleteAbandonedExampleClassrooms({ now, clock })).toEqual({
        candidates: 6,
        deleted: 5,
        kept: 1,
      });
      expect(transaction.mock.calls.map(call => call[0].timeout)).toEqual([
        600_000, // the chunk with bad
        220_000, // s6's chunk: 14 min - 10 min 10 s - 10 s
        120_000, // bad alone
        90_000, // s2 … s5: 14 min - 12 min 20 s - 10 s
        90_000,
        90_000,
        90_000,
      ]);
      expect(outOfTimeWarnings()).toEqual([]);

      // Run 2: only bad is left; it fails alone and is not retried.
      vi.clearAllMocks();
      t += 24 * 60 * MIN;
      classroomFindMany.mockResolvedValue([sandbox('bad')]);
      expect(await deleteAbandonedExampleClassrooms({ now, clock })).toEqual({
        candidates: 1,
        deleted: 0,
        kept: 1,
      });
      expect(transaction).toHaveBeenCalledTimes(1);
    });

    it('starts no new chunk once less than a minute is left; the rest is kept', async () => {
      const ids = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];
      classroomFindMany.mockResolvedValue(ids.map(id => sandbox(id)));
      classroomDeleteMany.mockImplementation(
        async ({ where }: { where: { id: { in: string[] } } }) => {
          t += 13.5 * MIN; // the first chunk takes most of the run
          return { count: where.id.in.length };
        }
      );

      const report = await deleteAbandonedExampleClassrooms({ now, clock });

      expect(report).toEqual({ candidates: 7, deleted: 5, kept: 2 });
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(outOfTimeWarnings()).toHaveLength(1);
    });

    it("stops a failed chunk's retries when the time runs out", async () => {
      const ids = ['bad', 's2', 's3', 's4', 's5'];
      classroomFindMany.mockResolvedValue(ids.map(id => sandbox(id)));
      classroomDeleteMany.mockImplementation(
        async ({ where }: { where: { id: { in: string[] } } }) => {
          if (where.id.in.length > 1) {
            t += 10 * MIN; // the chunk runs out its limit
            throw new Error('transaction timed out');
          }
          if (where.id.in[0] === 'bad') {
            t += 2 * MIN; // and so does the bad one alone
            throw new Error('transaction timed out');
          }
          return { count: 1 };
        }
      );

      const report = await deleteAbandonedExampleClassrooms({ now, clock, budgetMs: 13 * MIN });

      // 13 - 10 - 2 = 1 minute left: too little to start another delete.
      expect(report).toEqual({ candidates: 5, deleted: 0, kept: 5 });
      expect(transaction.mock.calls.map(call => call[0])).toEqual([
        { maxWait: 10_000, timeout: 600_000 },
        { maxWait: 10_000, timeout: 120_000 },
      ]);
      expect(platformAuditCreate).not.toHaveBeenCalled();
      expect(outOfTimeWarnings()).toHaveLength(1);
    });

    it('purges no media once less than a minute is left, and deletes nothing', async () => {
      classroomFindMany.mockResolvedValue([sandbox('plain'), sandbox('with-media', 2)]);

      const report = await deleteAbandonedExampleClassrooms({ now, clock, budgetMs: 30_000 });

      expect(report).toEqual({ candidates: 2, deleted: 0, kept: 2 });
      expect(purgeClassroomMedia).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expect(outOfTimeWarnings()).toHaveLength(1);
    });

    it('deletes each purged chunk before purging the next, so a backlog makes progress', async () => {
      bucket.configured = true;
      const ids = Array.from({ length: 12 }, (_, n) => `s${n + 1}`);
      classroomFindMany.mockResolvedValue(ids.map(id => sandbox(id)));
      const order: string[] = [];
      // Each purge takes 2 minutes: the budget covers about six of them.
      purgeStoredFiles.mockImplementation(async (...a: unknown[]) => {
        order.push(`purge:${a[0]}`);
        t += 2 * MIN;
        return { deleted: 0 };
      });
      classroomDeleteMany.mockImplementation(
        async ({ where }: { where: { id: { in: string[] } } }) => {
          order.push(`delete:${where.id.in.join(',')}`);
          return { count: where.id.in.length };
        }
      );

      const report = await deleteAbandonedExampleClassrooms({ now, clock });

      // The first chunk is purged, then deleted, before anything else is purged.
      expect(order.slice(0, 6)).toEqual([
        'purge:s1',
        'purge:s2',
        'purge:s3',
        'purge:s4',
        'purge:s5',
        'delete:s1,s2,s3,s4,s5',
      ]);
      // Every sandbox purged in this run was deleted in it.
      const purgedIds = order.filter(o => o.startsWith('purge:')).map(o => o.slice(6));
      const deletedIds = order
        .filter(o => o.startsWith('delete:'))
        .flatMap(o => o.slice(7).split(','));
      expect(deletedIds).toEqual(purgedIds);
      expect(report.deleted).toBe(deletedIds.length);
      expect(report.deleted).toBeGreaterThanOrEqual(5);
      purgeStoredFiles.mockReset();
      purgeStoredFiles.mockResolvedValue({ deleted: 0 });
    });

    it('purges no hand-in files once less than a minute is left', async () => {
      bucket.configured = true;
      classroomFindMany.mockResolvedValue([sandbox('plain')]);

      const report = await deleteAbandonedExampleClassrooms({ now, clock, budgetMs: 30_000 });

      expect(report).toEqual({ candidates: 1, deleted: 0, kept: 1 });
      expect(purgeStoredFiles).not.toHaveBeenCalled();
    });
  });

  it('writes no record when the delete found nothing left to delete', async () => {
    classroomFindMany.mockResolvedValue([sandbox('a')]);
    classroomDeleteMany.mockResolvedValue({ count: 0 });

    expect(await deleteAbandonedExampleClassrooms({ now })).toEqual({
      candidates: 1,
      deleted: 0,
      kept: 1,
    });
    expect(platformAuditCreate).not.toHaveBeenCalled();
  });
});

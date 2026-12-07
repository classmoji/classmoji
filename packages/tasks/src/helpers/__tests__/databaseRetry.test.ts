import { describe, expect, it, vi } from 'vitest';
import {
  isTransientDatabaseError,
  retryOnDatabaseBlip,
  withDatabaseRetry,
} from '../databaseRetry.ts';

// Shaped like Prisma's own errors without importing the client.
const initError = (message: string) =>
  Object.assign(new Error(message), {
    name: 'PrismaClientInitializationError',
    errorCode: 'P1001',
  });

describe('isTransientDatabaseError', () => {
  it('counts the Neon "Can\'t reach database server" initialization error', () => {
    expect(
      isTransientDatabaseError(
        initError("Can't reach database server at `ep-ancient-cell.neon.tech:5432`")
      )
    ).toBe(true);
  });

  it('counts connection-level request codes and pool timeouts', () => {
    for (const code of ['P1001', 'P1002', 'P1008', 'P1017', 'P2024']) {
      expect(isTransientDatabaseError(Object.assign(new Error('x'), { code }))).toBe(true);
    }
  });

  it('follows a wrapped cause', () => {
    expect(isTransientDatabaseError(new Error('wrapped', { cause: initError('down') }))).toBe(true);
  });

  /**
   * Prisma 7.10.1's P2028 errors as the generated client threw them against
   * a local Postgres (every own property; no stack): a transaction that could
   * not start within `maxWait` (one pooled connection, held by another
   * transaction), and one that ran past its `timeout` (a query, then the
   * commit, after `pg_sleep`).
   */
  const p2028 = (message: string, meta: Record<string, unknown> = {}) => ({
    name: 'PrismaClientKnownRequestError',
    message,
    code: 'P2028',
    meta,
    clientVersion: '7.10.1',
  });
  const START_TIMEOUT = p2028(
    'Transaction API error: Unable to start a transaction in the given time.'
  );
  const EXPIRED_QUERY = p2028(
    '\nInvalid `prisma.$queryRaw()` invocation:\n\n\nTransaction API error: A query cannot be ' +
      'executed on an expired transaction. The timeout for this transaction was 100 ms, however ' +
      '505 ms passed since the start of the transaction. Consider increasing the interactive ' +
      'transaction timeout or doing less work in the transaction.',
    { operation: 'query', timeout: 100, timeTaken: 505 }
  );
  const EXPIRED_COMMIT = p2028(
    'Transaction API error: A commit cannot be executed on an expired transaction. The timeout ' +
      'for this transaction was 100 ms, however 502 ms passed since the start of the ' +
      'transaction. Consider increasing the interactive transaction timeout or doing less work ' +
      'in the transaction.',
    { operation: 'commit', timeout: 100, timeTaken: 502 }
  );

  it('counts a transaction that could not start in time (nothing in it ran)', () => {
    expect(isTransientDatabaseError(START_TIMEOUT)).toBe(true);
    expect(isTransientDatabaseError(new Error('wrapped', { cause: START_TIMEOUT }))).toBe(true);
  });

  it('does not count a transaction that ran past its timeout, or any other P2028', () => {
    for (const error of [
      EXPIRED_QUERY,
      EXPIRED_COMMIT,
      p2028(
        'Transaction API error: Transaction already closed: A query cannot be executed on a ' +
          'committed transaction.'
      ),
      p2028(
        "Transaction API error: Transaction not found. Transaction ID is invalid, refers to an old closed transaction Prisma doesn't have information about anymore, or was obtained before disconnecting."
      ),
      // The start text under another code, or inside a longer message: not the start timeout.
      { ...START_TIMEOUT, code: 'P2010' },
      p2028(`${START_TIMEOUT.message} And then something else.`),
    ]) {
      expect(isTransientDatabaseError(error), error.message).toBe(false);
      expect(isTransientDatabaseError(new Error('wrapped', { cause: error }))).toBe(false);
    }
  });

  it('does not count what the database refused', () => {
    expect(
      isTransientDatabaseError(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      )
    ).toBe(false);
    expect(isTransientDatabaseError(new TypeError('x is undefined'))).toBe(false);
    expect(isTransientDatabaseError(undefined)).toBe(false);
  });
});

describe('retryOnDatabaseBlip', () => {
  it('retries more than once, unlike the project default', () => {
    expect(retryOnDatabaseBlip.retry.maxAttempts).toBeGreaterThan(1);
  });

  it('lets a database blip retry and stops anything else at the first attempt', async () => {
    await expect(
      retryOnDatabaseBlip.catchError({ error: initError("Can't reach database server") })
    ).resolves.toBeUndefined();
    await expect(
      retryOnDatabaseBlip.catchError({ error: new Error('assignment not found') })
    ).resolves.toEqual({ skipRetrying: true });
  });

  it('retries a transaction that could not start, never one that timed out running', async () => {
    const error = (message: string) =>
      Object.assign(new Error(message), {
        name: 'PrismaClientKnownRequestError',
        code: 'P2028',
        meta: {},
      });
    await expect(
      retryOnDatabaseBlip.catchError({
        error: error('Transaction API error: Unable to start a transaction in the given time.'),
      })
    ).resolves.toBeUndefined();
    await expect(
      retryOnDatabaseBlip.catchError({
        error: error(
          'Transaction API error: A commit cannot be executed on an expired transaction.'
        ),
      })
    ).resolves.toEqual({ skipRetrying: true });
  });
});

describe('withDatabaseRetry', () => {
  const quick = { maxAttempts: 4, factor: 2, minTimeoutInMs: 1, maxTimeoutInMs: 2 };
  const blip = Object.assign(new Error("Can't reach database server"), { code: 'P1001' });

  it('retries a write through a database blip', async () => {
    const write = vi.fn().mockRejectedValueOnce(blip).mockResolvedValue('row');

    await expect(withDatabaseRetry(write, quick)).resolves.toBe('row');
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('throws any other error at once', async () => {
    const write = vi.fn().mockRejectedValue(new Error('Unique constraint failed'));

    await expect(withDatabaseRetry(write, quick)).rejects.toThrow('Unique constraint failed');
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('gives up after the last attempt', async () => {
    const write = vi.fn().mockRejectedValue(blip);

    await expect(withDatabaseRetry(write, quick)).rejects.toBe(blip);
    expect(write).toHaveBeenCalledTimes(4);
  });
});

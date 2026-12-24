/**
 * `ClassmojiService.inboundEvent` against a real Postgres: the deliveries the
 * web app accepts (a school Gitlab's webhook, a student repo's autograding
 * report) before Trigger.dev runs anything. A delivery is stored once per
 * sender and sender's id; the budget counts one sender's stored deliveries;
 * a `strict` budget is never passed by parallel posts (a post that arrives
 * while another of the same sender is being stored is limited, not kept
 * waiting), a plain one takes no lock; the dispatcher finds rows whose run was
 * never started, oldest first; and old rows are dropped, with a count of the
 * ones whose run was never started.
 *
 * Every row here belongs to a scope made for this run (a fresh uuid), and the
 * lists the dispatcher reads are filtered to those scopes, so rows another
 * suite or a developer left in the table change nothing. Skipped unless
 * DATABASE_URL names a local database.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import getPrisma from '@classmoji/database';
import {
  accept as acceptWithBudget,
  type AcceptInput,
  type Budget,
  findById,
  findUndispatched,
  markDispatched,
  prune,
} from '../inboundEvent.service.ts';
import { RUN_DB_SUITES } from './helpers/twoClassrooms.ts';

describe.skipIf(!RUN_DB_SUITES)('inbound events (integration)', () => {
  const prisma = getPrisma();
  const tag = randomUUID();
  /** A sender of this run: a Gitlab instance id, or a git repo id. */
  const scope = (name: string) => `${tag}:${name}`;
  const ours = { scope_id: { startsWith: `${tag}:` } };
  const PUSH = { object_kind: 'push', ref: 'refs/heads/main', project: { id: 77 } };

  /** Move a row's arrival back, as if it had been stored `ms` ago. */
  const age = (id: string, ms: number) =>
    prisma.inboundEvent.update({
      where: { id },
      data: { received_at: new Date(Date.now() - ms) },
    });
  const HOUR = 60 * 60 * 1000;
  /** A budget no test here reaches. */
  const ROOMY: Budget = { max: 1_000_000, since: new Date(0) };
  /** Store a delivery that is not limited (the tests of the budget call the service itself). */
  const accept = async (input: AcceptInput, budget: Budget = ROOMY) => {
    const answer = await acceptWithBudget(input, budget);
    if (answer.limited) throw new Error('unexpectedly limited');
    return { id: answer.id, duplicate: answer.duplicate };
  };
  /** Before every row another suite could have stored in this run's lifetime. */
  const LONG_AGO = 400 * 24 * HOUR;

  afterAll(async () => {
    await prisma.inboundEvent.deleteMany({ where: ours });
  });

  describe('accept', () => {
    it('stores a delivery, undispatched, with what the sender sent', async () => {
      const before = Date.now();
      const { id, duplicate } = await accept({
        source: 'gitlab',
        scopeId: scope('accept'),
        dedupKey: 'delivery-1',
        event: 'Push Hook',
        payload: PUSH,
      });

      expect(duplicate).toBe(false);
      const row = await findById(id);
      expect(row).toMatchObject({
        id,
        source: 'gitlab',
        scope_id: scope('accept'),
        dedup_key: 'delivery-1',
        event: 'Push Hook',
        payload: PUSH,
        dispatched_at: null,
      });
      // Timed by the database when it was stored.
      expect(row?.received_at.getTime()).toBeGreaterThanOrEqual(before - 5_000);
      expect(row?.received_at.getTime()).toBeLessThanOrEqual(Date.now() + 5_000);
    });

    it('stores no event name for a delivery that has none (an autograding report)', async () => {
      const { id } = await accept({
        source: 'autograde',
        scopeId: scope('accept'),
        dedupKey: 'abc1234:900:1',
        payload: { sha: 'abc1234', run_id: '900', run_attempt: '1', results: {} },
      });

      await expect(findById(id)).resolves.toMatchObject({ source: 'autograde', event: null });
    });

    it('answers a redelivery with the first row’s id, as a duplicate, and keeps the first payload', async () => {
      const input = {
        source: 'gitlab' as const,
        scopeId: scope('redelivery'),
        dedupKey: 'delivery-1',
        event: 'Push Hook',
        payload: PUSH,
      };
      const first = await accept(input);

      const second = await accept({ ...input, payload: { object_kind: 'push', forged: true } });

      expect(second).toEqual({ id: first.id, duplicate: true });
      await expect(
        prisma.inboundEvent.count({ where: { scope_id: scope('redelivery') } })
      ).resolves.toBe(1);
      await expect(findById(first.id)).resolves.toMatchObject({ payload: PUSH });
    });

    it('stores one row when the same delivery arrives several times at once', async () => {
      const input = {
        source: 'gitlab' as const,
        scopeId: scope('race'),
        dedupKey: 'delivery-1',
        event: 'Push Hook',
        payload: PUSH,
      };

      const answers = await Promise.all(Array.from({ length: 6 }, () => accept(input)));

      expect(new Set(answers.map(answer => answer.id)).size).toBe(1);
      expect(answers.filter(answer => !answer.duplicate)).toHaveLength(1);
      await expect(prisma.inboundEvent.count({ where: { scope_id: scope('race') } })).resolves.toBe(
        1
      );
    });

    it('keeps the same delivery id from another sender, or of another source, as its own row', async () => {
      const base = { dedupKey: 'shared-id', event: 'Push Hook', payload: PUSH };
      const a = await accept({ ...base, source: 'gitlab', scopeId: scope('sender-a') });
      const b = await accept({ ...base, source: 'gitlab', scopeId: scope('sender-b') });
      const c = await accept({ ...base, source: 'autograde', scopeId: scope('sender-a') });

      expect([a.duplicate, b.duplicate, c.duplicate]).toEqual([false, false, false]);
      expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    });

    it('stores another delivery of the same sender as a new row', async () => {
      const base = { source: 'gitlab' as const, scopeId: scope('two'), payload: PUSH };
      const a = await accept({ ...base, dedupKey: 'delivery-1' });
      const b = await accept({ ...base, dedupKey: 'delivery-2' });

      expect(b).toEqual({ id: expect.any(String), duplicate: false });
      expect(b.id).not.toBe(a.id);
    });
  });

  describe('findById', () => {
    it('is null for an id with no row', async () => {
      await expect(findById(randomUUID())).resolves.toBeNull();
      await expect(findById('')).resolves.toBeNull();
    });
  });

  describe('accept: the budget', () => {
    const minuteAgo = () => new Date(Date.now() - 60_000);

    afterEach(() => {
      vi.restoreAllMocks();
    });

    /**
     * Hold the lock a strict post of this sender takes, as another post of the
     * same sender does while it is being stored, for as long as `during` runs.
     */
    const whileStoring = (
      source: AcceptInput['source'],
      scopeId: string,
      during: () => Promise<void>
    ) =>
      prisma.$transaction(
        async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`inbound:${source}:${scopeId}`}, 0))`;
          await during();
        },
        { timeout: 30_000 }
      );
    const stored = (name: string) =>
      prisma.inboundEvent.count({ where: { scope_id: scope(name) } });

    it.each([
      ['a plain budget', 'budget', {}],
      ['a strict budget', 'budget-strict', { strict: true }],
    ])(
      'stores up to `max` deliveries of a sender since the given time, then stores nothing (%s)',
      async (_label, sender, strict) => {
        const mine = { source: 'autograde' as const, scopeId: scope(sender), payload: {} };
        const budget = { max: 2, since: minuteAgo(), ...strict };

        await expect(acceptWithBudget({ ...mine, dedupKey: 'a' }, budget)).resolves.toEqual({
          id: expect.any(String),
          duplicate: false,
        });
        await expect(acceptWithBudget({ ...mine, dedupKey: 'b' }, budget)).resolves.toEqual({
          id: expect.any(String),
          duplicate: false,
        });
        await expect(acceptWithBudget({ ...mine, dedupKey: 'c' }, budget)).resolves.toEqual({
          limited: true,
        });

        await expect(
          prisma.inboundEvent.findMany({
            where: { scope_id: scope(sender) },
            select: { dedup_key: true },
            orderBy: { dedup_key: 'asc' },
          })
        ).resolves.toEqual([{ dedup_key: 'a' }, { dedup_key: 'b' }]);
      }
    );

    it('counts only this sender’s deliveries of this source, stored after `since`', async () => {
      const mine = { source: 'autograde' as const, scopeId: scope('budget-2'), payload: {} };
      const old = await accept({ ...mine, dedupKey: 'old' });
      await age(old.id, 2 * 60_000);
      // Another repo's reports, and this scope's deliveries of another source.
      await accept({ ...mine, scopeId: scope('budget-2-other'), dedupKey: 'x' });
      await accept({ ...mine, source: 'gitlab', dedupKey: 'y' });
      const budget = { max: 1, since: minuteAgo() };

      await expect(
        acceptWithBudget({ ...mine, dedupKey: 'recent' }, budget)
      ).resolves.toMatchObject({ duplicate: false });
      await expect(acceptWithBudget({ ...mine, dedupKey: 'next' }, budget)).resolves.toEqual({
        limited: true,
      });
      // The old one counts again once `since` reaches back past it.
      await expect(
        acceptWithBudget({ ...mine, dedupKey: 'next' }, { max: 2, since: new Date(0) })
      ).resolves.toEqual({ limited: true });
    });

    it('counts a delivery whether or not its run was started', async () => {
      const mine = { source: 'autograde' as const, scopeId: scope('budget-3'), payload: {} };
      const { id } = await accept({ ...mine, dedupKey: 'a' });
      await markDispatched(id);

      await expect(
        acceptWithBudget({ ...mine, dedupKey: 'b' }, { max: 1, since: minuteAgo() })
      ).resolves.toEqual({ limited: true });
    });

    it('does not count a delivery stored exactly at `since`', async () => {
      const mine = { source: 'autograde' as const, scopeId: scope('budget-4'), payload: {} };
      const { id } = await accept({ ...mine, dedupKey: 'a' });
      const at = (await findById(id))?.received_at as Date;

      await expect(
        acceptWithBudget({ ...mine, dedupKey: 'b' }, { max: 1, since: at })
      ).resolves.toMatchObject({ duplicate: false });
    });

    it.each([
      ['a plain budget', 'budget-5', {}],
      ['a strict budget', 'budget-5-strict', { strict: true }],
    ])(
      'answers a redelivery as a duplicate even when the budget is spent (%s)',
      async (_label, sender, strict) => {
        const mine = { source: 'autograde' as const, scopeId: scope(sender), payload: {} };
        const budget = { max: 1, since: minuteAgo(), ...strict };
        const first = await accept({ ...mine, dedupKey: 'a' }, budget);

        await expect(acceptWithBudget({ ...mine, dedupKey: 'a' }, budget)).resolves.toEqual({
          id: first.id,
          duplicate: true,
        });
        await expect(acceptWithBudget({ ...mine, dedupKey: 'b' }, budget)).resolves.toEqual({
          limited: true,
        });
      }
    );

    describe('strict', () => {
      it('never stores more than `max` of a burst of parallel deliveries, and stores at least one', async () => {
        const mine = { source: 'autograde' as const, scopeId: scope('burst'), payload: {} };
        const budget = { max: 5, since: minuteAgo(), strict: true };

        const answers = await Promise.all(
          Array.from({ length: 40 }, (_, index) =>
            acceptWithBudget({ ...mine, dedupKey: `delivery-${index}` }, budget)
          )
        );

        // Every post is answered: stored, or told to try again. None waits its
        // turn, so how many of the 40 got in depends on how they overlapped.
        const kept = answers.filter(answer => !answer.limited);
        expect(kept.length).toBeGreaterThanOrEqual(1);
        expect(kept.length).toBeLessThanOrEqual(5);
        expect(kept.every(answer => !answer.limited && !answer.duplicate)).toBe(true);
        expect(answers.filter(answer => answer.limited)).toHaveLength(40 - kept.length);
        await expect(stored('burst')).resolves.toBe(kept.length);

        // The posts that try again, one after another, fill the budget exactly.
        for (let index = 0; index < 40; index += 1) {
          await acceptWithBudget({ ...mine, dedupKey: `delivery-${index}` }, budget);
        }
        await expect(stored('burst')).resolves.toBe(5);
      });

      it('does not let one sender’s burst spend another’s budget', async () => {
        const budget = { max: 3, since: minuteAgo(), strict: true };
        const post = (sender: string, index: number) =>
          acceptWithBudget(
            { source: 'gitlab', scopeId: scope(sender), dedupKey: `d-${index}`, payload: PUSH },
            budget
          );

        await Promise.all(
          Array.from({ length: 24 }, (_, index) => post(index % 2 ? 'burst-a' : 'burst-b', index))
        );

        for (const sender of ['burst-a', 'burst-b']) {
          const count = await stored(sender);
          expect(count).toBeGreaterThanOrEqual(1);
          expect(count).toBeLessThanOrEqual(3);
        }
      });

      it('stores one row when the same delivery arrives several times at once', async () => {
        const input = {
          source: 'autograde' as const,
          scopeId: scope('race-strict'),
          dedupKey: 'abc1234:900:1',
          payload: {},
        };
        const budget = { max: 10, since: minuteAgo(), strict: true };

        const answers = await Promise.all(
          Array.from({ length: 8 }, () => acceptWithBudget(input, budget))
        );

        // One stored it; the rest saw it stored, or were told to try again.
        const ids = answers.flatMap(answer => (answer.limited ? [] : [answer.id]));
        expect(new Set(ids).size).toBe(1);
        expect(answers.filter(answer => !answer.limited && !answer.duplicate)).toHaveLength(1);
        await expect(stored('race-strict')).resolves.toBe(1);
        await expect(acceptWithBudget(input, budget)).resolves.toEqual({
          id: ids[0],
          duplicate: true,
        });
      });

      it('answers `limited` at once, storing nothing, while another post of the sender is being stored', async () => {
        const mine = { source: 'autograde' as const, scopeId: scope('held'), payload: {} };
        const budget = { max: 10, since: minuteAgo(), strict: true };
        const first = await accept({ ...mine, dedupKey: 'first' }, budget);
        let waited = Number.POSITIVE_INFINITY;

        await whileStoring('autograde', scope('held'), async () => {
          const started = Date.now();
          await expect(acceptWithBudget({ ...mine, dedupKey: 'second' }, budget)).resolves.toEqual({
            limited: true,
          });
          waited = Date.now() - started;
          await expect(stored('held')).resolves.toBe(1);

          // A repeat is answered without the lock.
          await expect(acceptWithBudget({ ...mine, dedupKey: 'first' }, budget)).resolves.toEqual({
            id: first.id,
            duplicate: true,
          });
          // Another sender, and this sender's deliveries of another source, are not held up.
          await expect(
            acceptWithBudget({ ...mine, scopeId: scope('held-other'), dedupKey: 'x' }, budget)
          ).resolves.toMatchObject({ duplicate: false });
          await expect(
            acceptWithBudget({ ...mine, source: 'gitlab', dedupKey: 'y' }, budget)
          ).resolves.toMatchObject({ duplicate: false });
        });

        // It did not wait for the lock, nor for a connection (2s): it was refused.
        expect(waited).toBeLessThan(1_500);
        // The sender tries again once the other post is stored.
        await expect(
          acceptWithBudget({ ...mine, dedupKey: 'second' }, budget)
        ).resolves.toMatchObject({ duplicate: false });
        await expect(stored('held')).resolves.toBe(3);
      });

      it('answers `limited` when no connection is to be had in time (P2028), storing nothing', async () => {
        const mine = { source: 'autograde' as const, scopeId: scope('busy'), payload: {} };
        const budget = { max: 10, since: minuteAgo(), strict: true };
        const transaction = vi
          .spyOn(prisma, '$transaction')
          .mockRejectedValueOnce(Object.assign(new Error('pool timeout'), { code: 'P2028' }));

        await expect(acceptWithBudget({ ...mine, dedupKey: 'a' }, budget)).resolves.toEqual({
          limited: true,
        });

        expect(transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
          maxWait: 2_000,
          timeout: 5_000,
        });
        await expect(stored('busy')).resolves.toBe(0);
      });

      it.each([
        ['a database that cannot be reached', Object.assign(new Error('down'), { code: 'P1001' })],
        ['an error with no code', new Error('boom')],
      ])('throws on %s: only a missing connection means "try again"', async (_label, error) => {
        const mine = { source: 'autograde' as const, scopeId: scope('broken'), payload: {} };
        vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(error);

        await expect(
          acceptWithBudget(
            { ...mine, dedupKey: 'a' },
            { max: 10, since: minuteAgo(), strict: true }
          )
        ).rejects.toBe(error);
      });
    });

    describe('plain (not strict)', () => {
      it('takes no lock and opens no transaction: a post is stored while another of the sender is being stored', async () => {
        const mine = { source: 'gitlab' as const, scopeId: scope('plain-held'), payload: PUSH };
        const budget = { max: 10, since: minuteAgo() };

        await whileStoring('gitlab', scope('plain-held'), async () => {
          const transaction = vi.spyOn(prisma, '$transaction');
          await expect(acceptWithBudget({ ...mine, dedupKey: 'a' }, budget)).resolves.toEqual({
            id: expect.any(String),
            duplicate: false,
          });
          // The same post with `strict` is refused right now.
          await expect(
            acceptWithBudget({ ...mine, dedupKey: 'b' }, { ...budget, strict: true })
          ).resolves.toEqual({ limited: true });
          expect(transaction).toHaveBeenCalledTimes(1);
        });

        await expect(stored('plain-held')).resolves.toBe(1);
      });

      it('answers every post of a parallel burst, which may pass `max`; the posts after it are limited', async () => {
        const mine = { source: 'gitlab' as const, scopeId: scope('plain-burst'), payload: PUSH };
        const budget = { max: 5, since: minuteAgo() };

        const answers = await Promise.all(
          Array.from({ length: 20 }, (_, index) =>
            acceptWithBudget({ ...mine, dedupKey: `delivery-${index}` }, budget)
          )
        );

        const kept = answers.filter(answer => !answer.limited);
        // The count is read before the insert, so the burst is not held to 5.
        expect(kept.length).toBeGreaterThanOrEqual(5);
        await expect(stored('plain-burst')).resolves.toBe(kept.length);
        await expect(acceptWithBudget({ ...mine, dedupKey: 'after' }, budget)).resolves.toEqual({
          limited: true,
        });
      });

      it('answers a repeat that loses the race to the unique index as a duplicate (P2002)', async () => {
        const input = {
          source: 'gitlab' as const,
          scopeId: scope('plain-race'),
          dedupKey: 'delivery-1',
          payload: PUSH,
        };
        const first = await accept(input);
        // This post's own look for a repeat ran before the first was stored.
        vi.spyOn(prisma.inboundEvent, 'findUnique').mockResolvedValueOnce(null);

        await expect(acceptWithBudget(input, { max: 10, since: minuteAgo() })).resolves.toEqual({
          id: first.id,
          duplicate: true,
        });
        await expect(stored('plain-race')).resolves.toBe(1);
      });
    });
  });

  describe('markDispatched', () => {
    it('records when the run was started, once: a second mark keeps the first time', async () => {
      const { id } = await accept({
        source: 'gitlab',
        scopeId: scope('mark'),
        dedupKey: 'a',
        payload: PUSH,
      });

      await markDispatched(id);
      const first = (await findById(id))?.dispatched_at;
      expect(first).toBeInstanceOf(Date);

      await new Promise(resolve => setTimeout(resolve, 15));
      await markDispatched(id);
      expect((await findById(id))?.dispatched_at).toEqual(first);
    });

    it('does nothing, without throwing, for an id with no row', async () => {
      await expect(markDispatched(randomUUID())).resolves.toBeUndefined();
    });
  });

  describe('findUndispatched', () => {
    /** The dispatcher's list, cut to the rows of one sender of this run. */
    const undispatched = async (before: Date, sender: string) => {
      const rows = await findUndispatched(before, 10_000);
      const mine = new Set(
        (
          await prisma.inboundEvent.findMany({
            where: { scope_id: scope(sender) },
            select: { id: true },
          })
        ).map(r => r.id)
      );
      return rows.filter(row => mine.has(row.id));
    };

    it('lists rows stored before the given time whose run was never started, with their source', async () => {
      const base = { scopeId: scope('dispatch'), payload: PUSH };
      const waiting = await accept({ ...base, source: 'gitlab', dedupKey: 'waiting' });
      const report = await accept({ ...base, source: 'autograde', dedupKey: 'report' });
      const started = await accept({ ...base, source: 'gitlab', dedupKey: 'started' });
      const fresh = await accept({ ...base, source: 'gitlab', dedupKey: 'fresh' });
      await age(waiting.id, 5 * 60_000);
      await age(report.id, 4 * 60_000);
      await age(started.id, 6 * 60_000);
      await markDispatched(started.id);

      const rows = await undispatched(new Date(Date.now() - 60_000), 'dispatch');

      // Oldest first; only what the dispatcher needs to start the run.
      expect(rows).toEqual([
        { id: waiting.id, source: 'gitlab' },
        { id: report.id, source: 'autograde' },
      ]);
      // The web app is still starting the fresh one itself.
      expect(rows.map(row => row.id)).not.toContain(fresh.id);
    });

    it('no longer lists a row once it is marked', async () => {
      const { id } = await accept({
        source: 'gitlab',
        scopeId: scope('dispatch-2'),
        dedupKey: 'a',
        payload: PUSH,
      });
      await age(id, 5 * 60_000);
      const cutoff = new Date(Date.now() - 60_000);
      expect((await undispatched(cutoff, 'dispatch-2')).map(row => row.id)).toContain(id);

      await markDispatched(id);

      expect((await undispatched(cutoff, 'dispatch-2')).map(row => row.id)).not.toContain(id);
    });

    it('returns the oldest rows first, and no more than the limit', async () => {
      const base = { source: 'gitlab' as const, scopeId: scope('dispatch-3'), payload: PUSH };
      const ids: string[] = [];
      for (const [index, key] of ['oldest', 'older', 'old'].entries()) {
        const { id } = await accept({ ...base, dedupKey: key });
        // Older than anything else in the table, so the limit cuts within these.
        await age(id, LONG_AGO - index * HOUR);
        ids.push(id);
      }

      const rows = await findUndispatched(new Date(Date.now() - 60_000), 2);

      expect(rows.map(row => row.id)).toEqual(ids.slice(0, 2));
    });
  });

  describe('prune', () => {
    it('drops every row stored before the given time, started or not, and counts the ones never started', async () => {
      const base = { source: 'gitlab' as const, scopeId: scope('prune'), payload: PUSH };
      const oldDone = await accept({ ...base, dedupKey: 'old-done' });
      const oldWaiting = await accept({ ...base, dedupKey: 'old-waiting' });
      const recentDone = await accept({ ...base, dedupKey: 'recent-done' });
      const recentWaiting = await accept({ ...base, dedupKey: 'recent-waiting' });
      await markDispatched(oldDone.id);
      await markDispatched(recentDone.id);
      // Stored before any row another suite could hold, then pruned up to a
      // cutoff that still excludes everything else in the table.
      await age(oldDone.id, LONG_AGO);
      await age(oldWaiting.id, LONG_AGO);

      const dropped = await prune(new Date(Date.now() - LONG_AGO + HOUR));

      expect(dropped.count).toBeGreaterThanOrEqual(2);
      expect(dropped.undispatched).toBeGreaterThanOrEqual(1);
      expect(dropped.undispatched).toBeLessThan(dropped.count);
      await expect(findById(oldDone.id)).resolves.toBeNull();
      // Its run was never started: dropped all the same, and counted.
      await expect(findById(oldWaiting.id)).resolves.toBeNull();
      await expect(findById(recentDone.id)).resolves.not.toBeNull();
      await expect(findById(recentWaiting.id)).resolves.not.toBeNull();
    });

    it('reports nothing never started when every old row was handed over', async () => {
      const { id } = await accept({
        source: 'gitlab',
        scopeId: scope('prune-3'),
        dedupKey: 'a',
        payload: PUSH,
      });
      await markDispatched(id);
      await age(id, LONG_AGO);

      await expect(prune(new Date(Date.now() - LONG_AGO + HOUR))).resolves.toEqual({
        count: expect.any(Number),
        undispatched: 0,
      });
      await expect(findById(id)).resolves.toBeNull();
    });

    it('lets a pruned delivery’s id be stored again', async () => {
      const input = {
        source: 'gitlab' as const,
        scopeId: scope('prune-2'),
        dedupKey: 'a',
        payload: PUSH,
      };
      const first = await accept(input);
      await markDispatched(first.id);
      await age(first.id, LONG_AGO);
      await prune(new Date(Date.now() - LONG_AGO + HOUR));

      const again = await accept(input);

      expect(again.duplicate).toBe(false);
      expect(again.id).not.toBe(first.id);
    });
  });
});

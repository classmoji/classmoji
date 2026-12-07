/**
 * The duplicate guard of `classroom_create` on its own: the per-user lock
 * runs one user's creates one at a time (and lets other users' through), and
 * the same-name lookup reads only the caller's own recent classrooms in one
 * organization, where they are still an accepted owner, comparing names
 * trimmed. Against Postgres: classroomCreate.db.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

const { setPrismaRows, resetPrismaStub, prismaCallsFor } =
  await import('../../__tests__/prismaSchemaStub.ts');
const {
  withCreateLock,
  recentSameNameClassroom,
  resetCreateLocks,
  SAME_NAME_WINDOW_MS,
  CREATE_LOCK_WAIT_MS,
  CreateLockBusyError,
} = await import('../classroomCreateGuard.ts');

const tick = () => new Promise(resolve => setTimeout(resolve, 5));

beforeEach(() => {
  resetCreateLocks();
  resetPrismaStub();
});

describe('withCreateLock', () => {
  it("runs one user's creates one after another, in order", async () => {
    const events: string[] = [];
    const run = (label: string) =>
      withCreateLock('user-A', async () => {
        events.push(`start ${label}`);
        await tick();
        events.push(`end ${label}`);
        return label;
      });
    expect(await Promise.all([run('1'), run('2'), run('3')])).toEqual(['1', '2', '3']);
    expect(events).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
  });

  it('does not hold one user behind another', async () => {
    const events: string[] = [];
    let releaseA!: () => void;
    const a = withCreateLock('user-A', async () => {
      events.push('A start');
      await new Promise<void>(resolve => {
        releaseA = resolve;
      });
      events.push('A end');
    });
    await tick();
    await withCreateLock('user-B', async () => {
      events.push('B');
    });
    releaseA();
    await a;
    expect(events).toEqual(['A start', 'B', 'A end']);
  });

  it('lets the next create run after one that throws', async () => {
    await expect(
      withCreateLock('user-A', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(await withCreateLock('user-A', async () => 'next')).toBe('next');
  });
});

describe('withCreateLock: the wait limit', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives up after the wait limit while a create still runs, and runs nothing', async () => {
    vi.useFakeTimers();
    let releaseHolder!: () => void;
    const holder = withCreateLock(
      'user-A',
      () =>
        new Promise<string>(resolve => {
          releaseHolder = () => resolve('first');
        })
    );
    const waiterRan = vi.fn();
    const waiter = withCreateLock('user-A', async () => waiterRan());
    const settled = waiter.catch(error => error);

    await vi.advanceTimersByTimeAsync(CREATE_LOCK_WAIT_MS - 1);
    expect(waiterRan).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled).toBeInstanceOf(CreateLockBusyError);
    expect(waiterRan).not.toHaveBeenCalled();

    // A create queued after the one that gave up still waits for the holder.
    const next = vi.fn(async () => 'next');
    const third = withCreateLock('user-A', next);
    await vi.advanceTimersByTimeAsync(10);
    expect(next).not.toHaveBeenCalled();
    releaseHolder();
    expect(await holder).toBe('first');
    expect(await third).toBe('next');
  });

  it('releases the lock when the holder throws, for the next create', async () => {
    vi.useFakeTimers();
    const first = withCreateLock('user-A', async () => {
      throw new Error('boom');
    });
    await expect(first).rejects.toThrow('boom');
    await expect(withCreateLock('user-A', async () => 'ran')).resolves.toBe('ran');
  });
});

describe('recentSameNameClassroom', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');

  it("reads only the caller's recent classrooms in that organization, as an accepted owner", async () => {
    setPrismaRows({ classroom: { findMany: [] } });
    await recentSameNameClassroom({ userId: 'user-A', gitOrgId: 'org-1', name: 'Intro', now });
    const [query] = prismaCallsFor('classroom', 'findMany');
    expect(query.args).toMatchObject({
      where: {
        created_by: 'user-A',
        git_org_id: 'org-1',
        created_at: { gte: new Date(now - SAME_NAME_WINDOW_MS) },
        memberships: { some: { user_id: 'user-A', role: 'OWNER', has_accepted_invite: true } },
      },
    });
    expect(SAME_NAME_WINDOW_MS).toBe(15 * 60 * 1000);
  });

  it('matches names trimmed, the newest first, and nothing else', async () => {
    setPrismaRows({
      classroom: {
        findMany: [
          { id: 'c2', name: 'Other', slug: 'other', status: 'ACTIVE', created_at: new Date(now) },
          {
            id: 'c1',
            name: '  Intro  ',
            slug: 'intro',
            status: 'ACTIVE',
            created_at: new Date(now),
          },
        ],
      },
    });
    expect(
      (await recentSameNameClassroom({ userId: 'user-A', gitOrgId: 'org-1', name: 'Intro ', now }))
        ?.id
    ).toBe('c1');
    expect(
      await recentSameNameClassroom({ userId: 'user-A', gitOrgId: 'org-1', name: 'intro', now })
    ).toBeNull();
  });
});

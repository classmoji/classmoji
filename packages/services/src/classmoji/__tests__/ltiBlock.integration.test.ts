/**
 * The removal block (ltiBlock.service.ts) on a real database:
 *   - a removal writes one row for the user and one per LMS user key the user
 *     pairs with in that classroom, each written for the user; a second
 *     removal writes nothing more;
 *   - `isBlocked` reads it by user and by key, in that classroom only;
 *   - a launch-style transaction that takes the same locks and re-checks the
 *     block cannot enrol while a removal is writing, and a removal that waits
 *     on a launch blocks the key that launch paired;
 *   - lifting deletes only the rows written for that user in that classroom
 *     (classroom X against Y), recorded once; a lift with nothing to delete
 *     records nothing;
 *   - adding the student back lifts it: the roster add, a roster invite's
 *     claim (by address and by token);
 *   - an account an LTI launch made is refused by the roster add, both invite
 *     claims and the staff add, with nothing written.
 *
 * The git provider is faked (nothing reaches Github). Fixtures are namespaced
 * and torn down in afterAll (deleting the git organization cascades the
 * classrooms, their memberships, blocks, identities, invites and audit rows).
 * Runs only against a local database that is not the shared dev one.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  ensureClassroomTeam: vi.fn(async () => {
    throw new Error('no Github write expected');
  }),
  getGitProvider: () => ({
    getUserByLogin: vi.fn(async () => {
      throw new Error('no Github call expected');
    }),
  }),
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('removal block (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const block = await import('../ltiBlock.service.ts');
  const { lockClassroomUser, lockClassroomUserKey } = await import('../ltiLocks.ts');
  const { LaunchOnlyRefusal } = await import('../launchOnly.ts');
  const roster = await import('../roster.service.ts');
  const invites = await import('../classroomInvite.service.ts');
  const staff = await import('../staff.service.ts');
  const db = getPrisma();
  const suite = `blk${Date.now().toString(36)}`;
  const ids = {
    owner: '',
    s1: '',
    s2: '',
    s3: '',
    s4: '',
    s5: '',
    launchOnly: '',
    org: '',
    classX: '',
    classY: '',
  };
  const email = (tag: string) => `${tag}-${suite}@example.test`;
  const ownerActor = (tool: string) => ({ userId: ids.owner, role: 'OWNER' as const, tool });

  const blockRows = (classroomId: string) =>
    db.ltiLaunchBlock.findMany({
      where: { classroom_id: classroomId },
      select: { user_id: true, user_key: true, written_for: true, written_by: true },
      orderBy: [{ user_key: 'asc' }],
    });
  const liftRows = (classroomId: string, userId: string) =>
    db.auditLog.findMany({
      where: {
        classroom_id: classroomId,
        resource_id: userId,
        resource_type: 'STUDENT_ROSTER',
        action: 'DELETE',
      },
      select: { user_id: true, role: true, data: true },
    });
  const membership = (classroomId: string, userId: string) =>
    db.classroomMembership.findFirst({
      where: { classroom_id: classroomId, user_id: userId, role: 'STUDENT' },
    });

  beforeAll(async () => {
    const user = async (tag: string, extra: Record<string, unknown> = {}) =>
      (
        await db.user.create({
          data: { name: tag, email: email(tag), emailVerified: true, ...extra },
        })
      ).id;
    ids.owner = await user('owner');
    ids.s1 = await user('s1');
    ids.s2 = await user('s2');
    ids.s3 = await user('s3');
    ids.s4 = await user('s4');
    ids.s5 = await user('s5');
    ids.launchOnly = await user('lo', {
      lti_created_at: new Date(),
      accounts: {
        create: { provider_id: 'github', account_id: `gh-${suite}`, username: `lo-${suite}` },
      },
    });
    ids.org = (
      await db.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: suite, login: `org-${suite}` },
      })
    ).id;
    const classroom = async (tag: string) =>
      (
        await db.classroom.create({
          data: {
            slug: `${tag}-${suite}`,
            git_org_id: ids.org,
            name: tag,
            content_namespace: `${tag}-${suite}`,
            content_repo: `content-${tag}-${suite}`,
          },
        })
      ).id;
    ids.classX = await classroom('x');
    ids.classY = await classroom('y');
    for (const classroomId of [ids.classX, ids.classY]) {
      await db.classroomMembership.create({
        data: { classroom_id: classroomId, user_id: ids.owner, role: 'OWNER' },
      });
    }
    // s1 launched into both classes, under a key of each.
    await db.ltiClassroomIdentity.createMany({
      data: [
        { classroom_id: ids.classX, user_id: ids.s1, user_key: `kx-${suite}` },
        { classroom_id: ids.classY, user_id: ids.s1, user_key: `ky-${suite}` },
      ],
    });
  });

  afterAll(async () => {
    await db.gitOrganization.delete({ where: { id: ids.org } }).catch(() => {});
    await db.user.deleteMany({ where: { email: { endsWith: `-${suite}@example.test` } } });
  });

  describe('writing the block', () => {
    it('writes a row for the user and one per paired key, each written for the user', async () => {
      await expect(
        block.writeBlockForRemoval(db, {
          classroomId: ids.classX,
          userId: ids.s1,
          writtenBy: ids.owner,
        })
      ).resolves.toEqual({ written: 2, keys: 1 });
      expect(await blockRows(ids.classX)).toEqual([
        { user_id: null, user_key: `kx-${suite}`, written_for: ids.s1, written_by: ids.owner },
        { user_id: ids.s1, user_key: null, written_for: ids.s1, written_by: ids.owner },
      ]);
    });

    it('writes nothing more for a second removal', async () => {
      await expect(
        block.writeBlockForRemoval(db, {
          classroomId: ids.classX,
          userId: ids.s1,
          writtenBy: ids.owner,
        })
      ).resolves.toEqual({ written: 0, keys: 1 });
      expect(await blockRows(ids.classX)).toHaveLength(2);
    });

    it('writes only a user row for a student who never launched', async () => {
      await block.writeBlockForRemoval(db, {
        classroomId: ids.classY,
        userId: ids.s5,
        writtenBy: ids.owner,
      });
      expect((await blockRows(ids.classY)).filter(row => row.written_for === ids.s5)).toEqual([
        { user_id: ids.s5, user_key: null, written_for: ids.s5, written_by: ids.owner },
      ]);
    });

    it('reads the block by user and by key, in that classroom only', async () => {
      expect(await block.isBlocked(db, { classroomId: ids.classX, userId: ids.s1 })).toBe(true);
      expect(await block.isBlocked(db, { classroomId: ids.classX, userKey: `kx-${suite}` })).toBe(
        true
      );
      expect(await block.isBlocked(db, { classroomId: ids.classX, userKey: `ky-${suite}` })).toBe(
        false
      );
      expect(await block.isBlocked(db, { classroomId: ids.classY, userId: ids.s1 })).toBe(false);
      expect(await block.isBlocked(db, { classroomId: ids.classX, userId: ids.s2 })).toBe(false);
      expect(await block.isBlocked(db, { classroomId: ids.classX })).toBe(false);
    });
  });

  describe('a launch and a removal at once', () => {
    /** Advisory locks some transaction is waiting for. */
    const waitingAdvisoryLocks = async () => {
      const rows = await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      return Number(rows[0].n);
    };
    const until = async (check: () => Promise<boolean>) => {
      for (let i = 0; i < 100; i++) {
        if (await check()) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('condition not met');
    };
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(r => (resolve = r));
      return { promise, resolve };
    };

    it('a launch waiting on a removal sees its block and enrols no one', async () => {
      const key = `k2-${suite}`;
      const written = deferred();
      const release = deferred();
      const removal = db.$transaction(
        async tx => {
          await block.writeBlockForRemoval(tx, {
            classroomId: ids.classX,
            userId: ids.s2,
            writtenBy: ids.owner,
          });
          written.resolve();
          await release.promise;
        },
        { timeout: 10_000 }
      );
      await written.promise;

      const launch = db.$transaction(
        async tx => {
          await lockClassroomUser(tx, ids.classX, ids.s2);
          await lockClassroomUserKey(tx, ids.classX, key);
          const blocked = await block.isBlocked(tx, {
            classroomId: ids.classX,
            userId: ids.s2,
            userKey: key,
          });
          if (!blocked) {
            await tx.classroomMembership.create({
              data: { classroom_id: ids.classX, user_id: ids.s2, role: 'STUDENT' },
            });
          }
          return blocked;
        },
        { timeout: 10_000 }
      );
      // The launch is held at the user's lock while the removal is open.
      await until(async () => (await waitingAdvisoryLocks()) > 0);
      release.resolve();
      await removal;
      await expect(launch).resolves.toBe(true);
      expect(await membership(ids.classX, ids.s2)).toBeNull();
    });

    it('a removal waiting on a launch also blocks the key that launch paired', async () => {
      const key = `k3-${suite}`;
      const paired = deferred();
      const release = deferred();
      const launch = db.$transaction(
        async tx => {
          await lockClassroomUser(tx, ids.classX, ids.s3);
          await lockClassroomUserKey(tx, ids.classX, key);
          await tx.ltiClassroomIdentity.create({
            data: { classroom_id: ids.classX, user_id: ids.s3, user_key: key },
          });
          paired.resolve();
          await release.promise;
        },
        { timeout: 10_000 }
      );
      await paired.promise;
      const removal = block.writeBlockForRemoval(db, {
        classroomId: ids.classX,
        userId: ids.s3,
        writtenBy: ids.owner,
      });
      await until(async () => (await waitingAdvisoryLocks()) > 0);
      release.resolve();
      await launch;
      await expect(removal).resolves.toEqual({ written: 2, keys: 1 });
      expect(await block.isBlocked(db, { classroomId: ids.classX, userKey: key })).toBe(true);
    });

    it('given the base client, holds the user lock until its rows are written', async () => {
      const key = `k4-${suite}`;
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: ids.classY, user_id: ids.s4, user_key: key },
      });
      const keyHeld = deferred();
      const release = deferred();
      const holder = db.$transaction(
        async tx => {
          await lockClassroomUserKey(tx, ids.classY, key);
          keyHeld.resolve();
          await release.promise;
        },
        { timeout: 10_000 }
      );
      await keyHeld.promise;
      const removal = block.writeBlockForRemoval(db, {
        classroomId: ids.classY,
        userId: ids.s4,
        writtenBy: ids.owner,
      });
      // The removal has the user's lock and waits on the key.
      await until(async () => (await waitingAdvisoryLocks()) > 0);
      const userLock = `lti-classroom-user:${ids.classY}:${ids.s4}`;
      const free = await db.$transaction(async tx => {
        const rows = await tx.$queryRaw<Array<{ ok: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtext(${userLock})) AS ok`;
        return rows[0].ok;
      });
      expect(free).toBe(false);
      release.resolve();
      await holder;
      await expect(removal).resolves.toEqual({ written: 2, keys: 1 });
      await db.$transaction(tx => block.liftBlockInTx(tx, ids.classY, ids.s4));
    });
  });

  describe('lifting', () => {
    it('deletes only the rows written for that user in that classroom, recorded once', async () => {
      await block.writeBlockForRemoval(db, {
        classroomId: ids.classY,
        userId: ids.s1,
        writtenBy: ids.owner,
      });
      const before = (await blockRows(ids.classX)).filter(row => row.written_for !== ids.s1);

      await expect(
        block.liftBlock({
          classroomId: ids.classX,
          userId: ids.s1,
          actor: ownerActor('web:students.lift_block'),
        })
      ).resolves.toEqual({ lifted: 2, audit: { written: 1, missed: 0 } });

      // Classroom X: s1's rows gone, everyone else's kept.
      expect(await blockRows(ids.classX)).toEqual(before);
      expect(await block.isBlocked(db, { classroomId: ids.classX, userId: ids.s1 })).toBe(false);
      expect(await block.isBlocked(db, { classroomId: ids.classX, userKey: `kx-${suite}` })).toBe(
        false
      );
      // Classroom Y: s1's block untouched.
      expect(await block.isBlocked(db, { classroomId: ids.classY, userId: ids.s1 })).toBe(true);
      expect(await block.isBlocked(db, { classroomId: ids.classY, userKey: `ky-${suite}` })).toBe(
        true
      );

      expect(await liftRows(ids.classX, ids.s1)).toEqual([
        {
          user_id: ids.owner,
          role: 'OWNER',
          data: {
            tool: 'web:students.lift_block',
            user_id: ids.s1,
            launch_block: 'lifted',
            rows: 2,
          },
        },
      ]);
      expect(await liftRows(ids.classY, ids.s1)).toEqual([]);
    });

    it("records a removal's block for the remover, and nothing when no row was written", async () => {
      await expect(
        block.recordBlockWrite(ownerActor('web:students.remove'), {
          classroomId: ids.classY,
          userId: ids.s3,
          rows: 2,
        })
      ).resolves.toEqual({ written: 1, missed: 0 });
      await expect(
        block.recordBlockWrite(ownerActor('web:students.remove'), {
          classroomId: ids.classY,
          userId: ids.s3,
          rows: 0,
        })
      ).resolves.toEqual({ written: 0, missed: 0 });
      const rows = await db.auditLog.findMany({
        where: { classroom_id: ids.classY, resource_id: ids.s3, action: 'UPDATE' },
        select: { user_id: true, role: true, resource_type: true, data: true },
      });
      expect(rows).toEqual([
        {
          user_id: ids.owner,
          role: 'OWNER',
          resource_type: 'STUDENT_ROSTER',
          data: {
            tool: 'web:students.remove',
            user_id: ids.s3,
            launch_block: 'written',
            rows: 2,
          },
        },
      ]);
    });

    it('lifts and records nothing for a user with no block here', async () => {
      await expect(
        block.liftBlock({
          classroomId: ids.classX,
          userId: ids.s1,
          actor: ownerActor('roster_block_lift'),
        })
      ).resolves.toEqual({ lifted: 0, audit: { written: 0, missed: 0 } });
      expect(await liftRows(ids.classX, ids.s1)).toHaveLength(1);
    });

    it("lists the classroom's blocked students, with whether they are still enrolled", async () => {
      await db.classroomMembership.create({
        data: { classroom_id: ids.classY, user_id: ids.s5, role: 'STUDENT' },
      });
      // A staff role is not a student membership left behind by the removal.
      await db.classroomMembership.create({
        data: { classroom_id: ids.classY, user_id: ids.s1, role: 'ASSISTANT' },
      });
      const listed = await block.listBlockedForOwner(ids.classY);
      expect(listed.map(r => [r.userId, r.name, r.hasMembership])).toEqual([
        [ids.s5, 's5', true],
        [ids.s1, 's1', false],
      ]);
      expect(listed.every(r => r.removedAt instanceof Date)).toBe(true);
      // Classroom X lists nobody of Y's.
      expect((await block.listBlockedForOwner(ids.classX)).map(r => r.userId)).not.toContain(
        ids.s5
      );
    });
  });

  describe('adding the student back lifts the block', () => {
    it('the roster add, recorded for the adding owner; another classroom keeps its block', async () => {
      const result = await roster.addStudents({
        classroomId: ids.classY,
        students: [{ email: email('s1') }],
        signInvite: () => 'token',
        actor: ownerActor('web:students.add'),
      });
      expect(result.addedExistingUsers).toBe(1);
      // The roster row and the lift's.
      expect(result.audit).toEqual({ written: 2, missed: 0 });
      expect(await block.isBlocked(db, { classroomId: ids.classY, userId: ids.s1 })).toBe(false);
      expect(await block.isBlocked(db, { classroomId: ids.classY, userKey: `ky-${suite}` })).toBe(
        false
      );
      expect(await membership(ids.classY, ids.s1)).not.toBeNull();
      expect(await liftRows(ids.classY, ids.s1)).toEqual([
        expect.objectContaining({
          user_id: ids.owner,
          role: 'OWNER',
          data: expect.objectContaining({ tool: 'web:students.add', launch_block: 'lifted' }),
        }),
      ]);
      // s2's block in X is not touched by an add in Y.
      expect(await block.isBlocked(db, { classroomId: ids.classX, userId: ids.s2 })).toBe(true);
    });

    it("a roster invite's claim by address, recorded for the student", async () => {
      await db.classroomInvite.create({
        data: { classroom_id: ids.classX, school_email: email('s2'), student_name: 's2' },
      });
      const result = await invites.claimPendingInvites(ids.s2, { tool: 'web:roster.invite_email' });
      expect(result.classroomIds).toEqual([ids.classX]);
      expect(await block.isBlocked(db, { classroomId: ids.classX, userId: ids.s2 })).toBe(false);
      expect(await membership(ids.classX, ids.s2)).not.toBeNull();
      expect(await liftRows(ids.classX, ids.s2)).toEqual([
        expect.objectContaining({
          user_id: ids.s2,
          role: 'STUDENT',
          data: expect.objectContaining({ tool: 'web:roster.invite_email', rows: 1 }),
        }),
      ]);
    });

    it("a roster invite's claim by token reports the rows it lifted", async () => {
      await block.writeBlockForRemoval(db, {
        classroomId: ids.classX,
        userId: ids.s4,
        writtenBy: ids.owner,
      });
      await db.classroomInvite.create({
        data: {
          classroom_id: ids.classX,
          school_email: `other-s4-${suite}@example.test`,
          student_name: 's4',
        },
      });
      await expect(
        invites.claimInviteByToken(ids.s4, {
          email: `other-s4-${suite}@example.test`,
          classroomId: ids.classX,
        })
      ).resolves.toMatchObject({ claimed: true, blocksLifted: 1 });
      expect(await block.isBlocked(db, { classroomId: ids.classX, userId: ids.s4 })).toBe(false);
    });
  });

  describe('an invite sent before the removal', () => {
    const other = `other-s5-${suite}@example.test`;
    const invitesFor = (address: string) =>
      db.classroomInvite.findMany({
        where: { classroom_id: ids.classX, school_email: address },
        select: { id: true },
      });

    beforeAll(async () => {
      await db.classroomInvite.createMany({
        data: [
          { classroom_id: ids.classX, school_email: email('s5'), student_name: 's5' },
          { classroom_id: ids.classX, school_email: other, student_name: 's5' },
        ],
      });
      await new Promise(resolve => setTimeout(resolve, 5));
      await block.writeBlockForRemoval(db, {
        classroomId: ids.classX,
        userId: ids.s5,
        writtenBy: ids.owner,
      });
    });

    it('is not claimed by address: no membership, the block and the invite stay', async () => {
      const result = await invites.claimPendingInvites(ids.s5, { tool: 'web:roster.invite_email' });
      expect(result).toMatchObject({ claimed: 0, classroomIds: [] });
      expect(await block.isBlocked(db, { classroomId: ids.classX, userId: ids.s5 })).toBe(true);
      expect(await membership(ids.classX, ids.s5)).toBeNull();
      expect(await invitesFor(email('s5'))).toHaveLength(1);
      expect(await liftRows(ids.classX, ids.s5)).toEqual([]);
    });

    it('is not claimed by token, and stays', async () => {
      await expect(
        invites.claimInviteByToken(ids.s5, { email: other, classroomId: ids.classX })
      ).resolves.toEqual({ claimed: false });
      expect(await block.isBlocked(db, { classroomId: ids.classX, userId: ids.s5 })).toBe(true);
      expect(await membership(ids.classX, ids.s5)).toBeNull();
      expect(await invitesFor(other)).toHaveLength(1);
    });

    it('sent again by a roster add after the removal, is claimed and lifts the block', async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      await roster.addStudents({
        classroomId: ids.classX,
        // The same address, typed in capitals: the existing row is sent again.
        students: [{ email: other.toUpperCase() }],
        signInvite: () => 'token',
        actor: ownerActor('web:students.add'),
      });
      expect(await invitesFor(other)).toHaveLength(1);
      await expect(
        invites.claimInviteByToken(ids.s5, { email: other, classroomId: ids.classX })
      ).resolves.toMatchObject({ claimed: true, blocksLifted: 1 });
      expect(await block.isBlocked(db, { classroomId: ids.classX, userId: ids.s5 })).toBe(false);
      expect(await membership(ids.classX, ids.s5)).not.toBeNull();
    });
  });

  describe('accounts an LTI launch made', () => {
    it('are refused by the roster add, with nothing written', async () => {
      await expect(
        roster.addStudents({
          classroomId: ids.classX,
          students: [{ email: email('lo') }, { email: `new-${suite}@example.test` }],
          signInvite: () => 'token',
          actor: ownerActor('roster_add_student'),
        })
      ).rejects.toBeInstanceOf(LaunchOnlyRefusal);
      expect(await membership(ids.classX, ids.launchOnly)).toBeNull();
      expect(
        await db.classroomInvite.count({ where: { school_email: `new-${suite}@example.test` } })
      ).toBe(0);
    });

    it('are refused by both invite claims, and the invite stays', async () => {
      const invite = await db.classroomInvite.create({
        data: { classroom_id: ids.classX, school_email: email('lo'), student_name: 'lo' },
      });
      await expect(
        invites.claimPendingInvites(ids.launchOnly, { tool: 'web:roster.invite_email' })
      ).rejects.toBeInstanceOf(LaunchOnlyRefusal);
      await expect(
        invites.claimInviteByToken(ids.launchOnly, {
          email: email('lo'),
          classroomId: ids.classX,
        })
      ).rejects.toBeInstanceOf(LaunchOnlyRefusal);
      expect(await db.classroomInvite.findUnique({ where: { id: invite.id } })).not.toBeNull();
      expect(await membership(ids.classX, ids.launchOnly)).toBeNull();
    });

    it('are refused by the staff add, before any Github call', async () => {
      await expect(
        staff.addStaff({
          classroomId: ids.classX,
          login: `lo-${suite}`,
          role: 'ASSISTANT',
          actor: ownerActor('staff_add'),
        })
      ).rejects.toBeInstanceOf(LaunchOnlyRefusal);
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: ids.classX, user_id: ids.launchOnly },
        })
      ).toBe(0);
    });
  });
});

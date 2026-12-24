/**
 * The removal block (ltiBlock.service.ts) on a real database:
 *   - a removal writes one row for the user and one per LMS user key the user
 *     pairs with in that classroom, each written for the user; a second
 *     removal writes nothing more;
 *   - a key staff matched to the student on an LMS course's roster is blocked
 *     too: a confirmed match in that classroom only, never a proposed, a set
 *     aside or another student's one; lifting frees it;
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
 *     claims and the staff add, with nothing written;
 *   - a member of the teaching team removed as a student: the block is
 *     written, has no effect while they hold a staff row there (a pending
 *     invite included), and stops the class invite link once the last one
 *     goes, whichever order the two removals came in.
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
  const staffInvite = await import('../staffInvite.service.ts');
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
      ).resolves.toEqual({ written: 2, keys: 1, staff: false });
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
      ).resolves.toEqual({ written: 0, keys: 1, staff: false });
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

    it('blocks the LMS logins staff matched to the student here, and a lift frees them', async () => {
      const platform = await db.ltiPlatform.create({
        data: {
          name: `P ${suite}`,
          issuer: `https://lms-${suite}.example`,
          auth_url: `https://lms-${suite}.example/auth`,
          keys_url: `https://lms-${suite}.example/jwks`,
          api_origin: `https://lms-${suite}.example`,
          token_url: `https://lms-${suite}.example/token`,
          kind: 'canvas',
        },
      });
      try {
        const install = await db.ltiInstall.create({
          data: {
            platform_id: platform.id,
            client_id: 'c',
            deployment_id: 'd',
            registered_by: ids.owner,
          },
        });
        const courseLink = (classroomId: string, course_key: string) =>
          db.ltiCourseLink.create({
            data: {
              install_id: install.id,
              platform_id: platform.id,
              tenant: '',
              course_key,
              classroom_id: classroomId,
              bound_by: ids.owner,
              learner_accounts: 'classmoji',
            },
          });
        const here = await courseLink(ids.classX, 'x');
        const here2 = await courseLink(ids.classX, 'x2');
        const elsewhere = await courseLink(ids.classY, 'y');
        const key = (tag: string) => `rk-${tag}-${suite}`;
        const row = (
          course_link_id: string,
          tag: string,
          data: Partial<Parameters<typeof db.ltiRosterMember.create>[0]['data']>
        ) =>
          db.ltiRosterMember.create({
            data: { course_link_id, user_key: key(tag), lms_user_id: tag, ...data } as never,
          });
        const confirmed = { match: 'confirmed' as const, confirmed_at: new Date() };
        await row(here.id, 'yes', { ...confirmed, matched_user_id: ids.s2 });
        // Matched, and since paired with someone else's account here: theirs.
        await row(here2.id, 'taken', { ...confirmed, matched_user_id: ids.s2 });
        await db.ltiClassroomIdentity.create({
          data: { classroom_id: ids.classX, user_id: ids.s4, user_key: key('taken') },
        });
        await row(here.id, 'proposed', { match: 'proposed', proposed_user_id: ids.s2 });
        await row(here.id, 'conflict', {
          match: 'conflict',
          candidate_user_ids: [ids.s2, ids.s3],
        });
        await row(here.id, 'none', {});
        await row(here.id, 'other', { ...confirmed, matched_user_id: ids.s3 });
        await row(elsewhere.id, 'classY', { ...confirmed, matched_user_id: ids.s2 });

        await expect(
          block.writeBlockForRemoval(db, {
            classroomId: ids.classX,
            userId: ids.s2,
            writtenBy: ids.owner,
          })
        ).resolves.toEqual({ written: 2, keys: 1, staff: false });
        const blocked = async () => {
          const tags = ['yes', 'taken', 'proposed', 'conflict', 'none', 'other', 'classY'];
          const found: string[] = [];
          for (const tag of tags) {
            if (await block.isBlocked(db, { classroomId: ids.classX, userKey: key(tag) })) {
              found.push(tag);
            }
          }
          return found;
        };
        expect(await blocked()).toEqual(['yes']);
        expect(
          (await blockRows(ids.classX)).filter(r => r.written_for === ids.s2).map(r => r.user_key)
        ).toEqual([key('yes'), null]);

        await block.liftBlock({
          classroomId: ids.classX,
          userId: ids.s2,
          actor: ownerActor('test'),
        });
        expect(await blocked()).toEqual([]);
        expect(await block.isBlocked(db, { classroomId: ids.classX, userId: ids.s2 })).toBe(false);
      } finally {
        await db.auditLog.deleteMany({
          where: { classroom_id: ids.classX, resource_id: ids.s2 },
        });
        await db.ltiClassroomIdentity.deleteMany({ where: { user_id: ids.s4 } });
        await db.ltiCourseLink.deleteMany({ where: { platform_id: platform.id } });
        await db.ltiInstall.deleteMany({ where: { platform_id: platform.id } });
        await db.ltiPlatform.delete({ where: { id: platform.id } });
      }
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
      await expect(removal).resolves.toEqual({ written: 2, keys: 1, staff: false });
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
      await expect(removal).resolves.toEqual({ written: 2, keys: 1, staff: false });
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
      expect(listed.map(r => [r.userId, r.name, r.hasMembership, r.staff])).toEqual([
        [ids.s5, 's5', true, false],
        [ids.s1, 's1', false, true],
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

  /** An open staff invitation to `tag`'s address, last sent `ago` ms ago, and its link. */
  async function staffInvitation(classroomId: string, tag: string, { ago = 0, sent = true } = {}) {
    const sentAt = new Date(Date.now() - ago);
    const { id, expires_at } = await db.staffInvite.create({
      data: {
        classroom_id: classroomId,
        email: email(tag),
        role: 'ASSISTANT',
        invited_by_id: ids.owner,
        sent_at: sent ? sentAt : null,
        expires_at: new Date(+sentAt + staffInvite.STAFF_INVITE_TTL_MS),
      },
    });
    return { inviteId: id, classroomId, expiresAt: expires_at };
  }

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

    it('see no staff invitation, and take none by its link, which stays open', async () => {
      const link = await staffInvitation(ids.classX, 'lo');
      expect(await staffInvite.findForAddress(ids.launchOnly)).toEqual([]);
      await expect(
        staffInvite.acceptInvite(ids.launchOnly, link, 'web:staff.accept_invite')
      ).rejects.toBeInstanceOf(LaunchOnlyRefusal);
      expect(await staffInvite.findByLink(link)).not.toBeNull();
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: ids.classX, user_id: ids.launchOnly },
        })
      ).toBe(0);
    });
  });
  describe('who a student removal may name', () => {
    it('the owner’s student view is refused with nothing written; a staff user (a pending invite included) gets the block', async () => {
      const classZ = (
        await db.classroom.create({
          data: {
            slug: `z-${suite}`,
            git_org_id: ids.org,
            name: 'z',
            content_namespace: `z-${suite}`,
            content_repo: `content-z-${suite}`,
          },
        })
      ).id;
      const user = async (tag: string) =>
        (await db.user.create({ data: { name: tag, email: email(tag), emailVerified: true } })).id;
      const row = (userId: string, role: string, over: Record<string, unknown> = {}) =>
        db.classroomMembership.create({
          data: {
            classroom_id: classZ,
            user_id: userId,
            role: role as 'STUDENT',
            has_accepted_invite: true,
            ...over,
          },
        });
      // The OWNER and their student view (as a class creator holds them).
      await row(ids.owner, 'OWNER');
      await row(ids.owner, 'STUDENT', { is_test_student: true });
      // A TA who is also enrolled, and a student with a TEACHER invite not accepted.
      const ta = await user('rz-ta');
      await row(ta, 'ASSISTANT');
      await row(ta, 'STUDENT');
      const invited = await user('rz-invited');
      await row(invited, 'TEACHER', { has_accepted_invite: false });
      await row(invited, 'STUDENT');
      // A student view row left without its owner row.
      const view = await user('rz-view');
      await row(view, 'STUDENT', { is_test_student: true });
      const plain = await user('rz-plain');
      await row(plain, 'STUDENT');

      expect(await block.studentRemovalKind(db, classZ, ids.owner)).toBe('test_student');
      expect(await block.studentRemovalKind(db, classZ, view)).toBe('test_student');
      expect(await block.studentRemovalKind(db, classZ, ta)).toBe('staff_member');
      expect(await block.studentRemovalKind(db, classZ, invited)).toBe('staff_member');
      expect(await block.studentRemovalKind(db, classZ, plain)).toBe('student');

      for (const userId of [ids.owner, view]) {
        await expect(
          block.writeBlockForRemoval(db, { classroomId: classZ, userId, writtenBy: ids.owner })
        ).rejects.toBeInstanceOf(block.StudentRemovalRefusal);
      }
      expect(await blockRows(classZ)).toEqual([]);
      for (const userId of [ta, invited]) {
        await expect(
          block.writeBlockForRemoval(db, { classroomId: classZ, userId, writtenBy: ids.owner })
        ).resolves.toEqual({ written: 1, keys: 0, staff: true });
      }
      await expect(
        block.writeBlockForRemoval(db, { classroomId: classZ, userId: plain, writtenBy: ids.owner })
      ).resolves.toEqual({ written: 1, keys: 0, staff: false });
    });
  });

  describe('a member of the teaching team removed as a student', () => {
    const joinLink = () => import('../joinLink.service.ts');
    /** A fresh ACTIVE class with its invite link on; answers its id and code. */
    const openClass = async (tag: string) => {
      const code = (await joinLink()).generateJoinCode();
      const id = (
        await db.classroom.create({
          data: {
            slug: `${tag}-${suite}`,
            git_org_id: ids.org,
            name: tag,
            content_namespace: `${tag}-${suite}`,
            content_repo: `content-${tag}-${suite}`,
            status: 'ACTIVE',
            join_code: code,
            join_link_enabled: true,
          },
        })
      ).id;
      await db.classroomMembership.create({
        data: { classroom_id: id, user_id: ids.owner, role: 'OWNER' },
      });
      return { id, code };
    };
    /** Sam: a TEACHER (or a pending one) who is also a student, paired with a key. */
    const sam = async (classroomId: string, tag: string, accepted = true) => {
      const userId = (
        await db.user.create({ data: { name: tag, email: email(tag), emailVerified: true } })
      ).id;
      await db.classroomMembership.createMany({
        data: [
          {
            classroom_id: classroomId,
            user_id: userId,
            role: 'TEACHER',
            has_accepted_invite: accepted,
          },
          {
            classroom_id: classroomId,
            user_id: userId,
            role: 'STUDENT',
            has_accepted_invite: true,
          },
        ],
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroomId, user_id: userId, user_key: `k-${tag}-${suite}` },
      });
      return userId;
    };
    const dropRole = (classroomId: string, userId: string, role: 'TEACHER' | 'STUDENT') =>
      db.classroomMembership.deleteMany({
        where: { classroom_id: classroomId, user_id: userId, role },
      });
    const blockedBoth = async (classroomId: string, userId: string, tag: string) => [
      await block.isBlocked(db, { classroomId, userId }),
      await block.isBlocked(db, { classroomId, userKey: `k-${tag}-${suite}` }),
    ];
    const join = async (code: string, userId: string) =>
      (await (await joinLink()).joinByCode({ userId, code, inviteClaim: null })).status;

    it('removed as a student first: blocked once the staff role goes, and the invite link refuses them', async () => {
      const { id, code } = await openClass('samA');
      const userId = await sam(id, 'samA');
      await expect(
        block.writeBlockForRemoval(db, { classroomId: id, userId, writtenBy: ids.owner })
      ).resolves.toEqual({ written: 2, keys: 1, staff: true });
      await dropRole(id, userId, 'STUDENT');
      // Listed for the owner, as on the teaching team.
      expect((await block.listBlockedForOwner(id)).map(r => [r.userId, r.staff])).toEqual([
        [userId, true],
      ]);
      // While they hold the staff row the block has no effect.
      expect(await blockedBoth(id, userId, 'samA')).toEqual([false, false]);
      await dropRole(id, userId, 'TEACHER');
      expect(await blockedBoth(id, userId, 'samA')).toEqual([true, true]);
      expect(await join(code, userId)).toBe('inactive');
      expect(
        await db.classroomMembership.count({ where: { classroom_id: id, user_id: userId } })
      ).toBe(0);
    });

    it('removed as a student, their launch sessions in the class end at once, staff role or not', async () => {
      const { id } = await openClass('samS');
      const userId = await sam(id, 'samS');
      const session = await db.session.create({
        data: {
          user_id: userId,
          token: `tok-samS-${suite}`,
          expires_at: new Date(Date.now() + 3_600_000),
          lti_classroom_id: id,
        },
      });
      const { session_epoch: before } = await db.user.findUniqueOrThrow({
        where: { id: userId },
        select: { session_epoch: true },
      });
      await block.writeBlockForRemoval(db, { classroomId: id, userId, writtenBy: ids.owner });
      expect(await db.session.findUnique({ where: { id: session.id } })).toBeNull();
      expect(
        (
          await db.user.findUniqueOrThrow({
            where: { id: userId },
            select: { session_epoch: true },
          })
        ).session_epoch
      ).toBeGreaterThan(before);
    });

    it('the staff role removed first, then the student: the same end', async () => {
      const { id, code } = await openClass('samB');
      const userId = await sam(id, 'samB');
      await dropRole(id, userId, 'TEACHER');
      await expect(
        block.writeBlockForRemoval(db, { classroomId: id, userId, writtenBy: ids.owner })
      ).resolves.toEqual({ written: 2, keys: 1, staff: false });
      await dropRole(id, userId, 'STUDENT');
      expect(await blockedBoth(id, userId, 'samB')).toEqual([true, true]);
      expect(await join(code, userId)).toBe('inactive');
    });

    /** An enrolled student with an LMS login, then removed. */
    const removedStudent = async (classroomId: string, tag: string) => {
      const userId = await sam(classroomId, tag);
      await dropRole(classroomId, userId, 'TEACHER');
      return {
        userId,
        remove: async () => {
          const written = await block.writeBlockForRemoval(db, {
            classroomId,
            userId,
            writtenBy: ids.owner,
          });
          await dropRole(classroomId, userId, 'STUDENT');
          return written;
        },
      };
    };
    const accept = (userId: string, link: Awaited<ReturnType<typeof staffInvitation>>) =>
      staffInvite.acceptInvite(userId, link, 'web:staff.accept_invite');

    it.each([
      ['sent', true],
      ['whose email never left', false],
    ])(
      'a staff invitation %s before the removal does not count; sent after it, it does, and holds the block off',
      async (_label, sent) => {
        const tag = sent ? 'samI' : 'samN';
        const { id } = await openClass(tag);
        const { userId, remove } = await removedStudent(id, tag);
        const before = await staffInvitation(id, tag, { ago: 60_000, sent });
        await remove();
        expect(await accept(userId, before)).toBeNull();
        expect(await staffInvite.findByLink(before)).not.toBeNull();
        expect(await blockedBoth(id, userId, tag)).toEqual([true, true]);

        await db.staffInvite.delete({ where: { id: before.inviteId } });
        const after = await staffInvitation(id, tag, { ago: -1_000, sent });
        expect(await accept(userId, after)).toMatchObject({ role: 'ASSISTANT' });
        expect(await blockedBoth(id, userId, tag)).toEqual([false, false]);
        await db.classroomMembership.deleteMany({
          where: { classroom_id: id, user_id: userId, role: 'ASSISTANT' },
        });
        expect(await blockedBoth(id, userId, tag)).toEqual([true, true]);
      }
    );

    it('a second removal renews the date: an invitation sent between the two does not count', async () => {
      const { id } = await openClass('samD');
      const { userId, remove } = await removedStudent(id, 'samD');
      await remove();
      await db.ltiLaunchBlock.updateMany({
        where: { classroom_id: id },
        data: { created_at: new Date(Date.now() - 120_000) },
      });
      const between = await staffInvitation(id, 'samD', { ago: 60_000 });
      const [first] = await block.listBlockedForOwner(id);
      expect(await remove()).toMatchObject({ written: 0 });
      expect(await accept(userId, between)).toBeNull();
      const [second] = await block.listBlockedForOwner(id);
      expect(+new Date(second!.removedAt)).toBeGreaterThan(+new Date(first!.removedAt));
      expect(await db.ltiLaunchBlock.count({ where: { classroom_id: id } })).toBe(2);
    });

    it('an accept and the person’s removal at once: the removal sees the role, or the accept is refused', async () => {
      for (let round = 0; round < 8; round += 1) {
        const tag = `samC${round}`;
        const { id } = await openClass(tag);
        const { userId, remove } = await removedStudent(id, tag);
        const link = await staffInvitation(id, tag, { ago: 1_000 });
        const [accepted, removed] = await Promise.all([accept(userId, link), remove()]);
        const held = accepted !== null;
        expect(removed.staff).toBe(held);
        expect(await blockedBoth(id, userId, tag)).toEqual([!held, !held]);
        expect((await staffInvite.findByLink(link)) === null).toBe(held);
      }
    });

    it('a staff row whose git step is not done holds the block off until it is removed', async () => {
      const { id, code } = await openClass('samP');
      const userId = await sam(id, 'samP', false);
      await expect(
        block.writeBlockForRemoval(db, { classroomId: id, userId, writtenBy: ids.owner })
      ).resolves.toMatchObject({ staff: true });
      await dropRole(id, userId, 'STUDENT');
      expect(await blockedBoth(id, userId, 'samP')).toEqual([false, false]);
      await dropRole(id, userId, 'TEACHER');
      expect(await blockedBoth(id, userId, 'samP')).toEqual([true, true]);
      expect(await join(code, userId)).toBe('inactive');
    });

    it('says a staff role’s removal makes the block apply only when no other staff row holds it off', async () => {
      const { id } = await openClass('samR');
      const userId = await sam(id, 'samR');
      const applies = (role: 'TEACHER' | 'ASSISTANT', classroomId = id) =>
        block.staffRemovalAppliesBlock({ classroomId, userId, role });
      // No block row yet: nothing to apply.
      expect(await applies('TEACHER')).toBeNull();
      await block.writeBlockForRemoval(db, { classroomId: id, userId, writtenBy: ids.owner });
      // Their only staff row: its removal makes the block apply. Their STUDENT
      // row holds nothing off, and says the student removal never finished.
      expect(await applies('TEACHER')).toBe('applies_enrolled');
      await dropRole(id, userId, 'STUDENT');
      expect(await applies('TEACHER')).toBe('applies');
      // A second staff row, a pending invite included, still holds it off.
      await db.classroomMembership.create({
        data: { classroom_id: id, user_id: userId, role: 'ASSISTANT', has_accepted_invite: false },
      });
      expect(await applies('TEACHER')).toBeNull();
      expect(await applies('ASSISTANT')).toBeNull();
      // Another classroom's rows say nothing here.
      expect(await applies('TEACHER', ids.classY)).toBeNull();
    });

    // MUTATION: count the companion ASSISTANT row as another staff row → null here; this fails.
    it('an OWNER role’s removal makes the block apply when only its companion rows are left', async () => {
      const { id } = await openClass('samO');
      const userId = await sam(id, 'samO');
      // A co-owner: OWNER with its companion ASSISTANT row, beside a real STUDENT row.
      await dropRole(id, userId, 'TEACHER');
      await db.classroomMembership.createMany({
        data: [
          { classroom_id: id, user_id: userId, role: 'OWNER', has_accepted_invite: true },
          { classroom_id: id, user_id: userId, role: 'ASSISTANT', has_accepted_invite: true },
        ],
      });
      await expect(
        block.writeBlockForRemoval(db, { classroomId: id, userId, writtenBy: ids.owner })
      ).resolves.toMatchObject({ staff: true });
      const owner = () =>
        block.staffRemovalAppliesBlock({ classroomId: id, userId, role: 'OWNER' });
      expect(await owner()).toBe('applies_enrolled');
      await dropRole(id, userId, 'STUDENT');
      // The same answer before and after the run deletes the OWNER and ASSISTANT rows.
      expect(await owner()).toBe('applies');
      await db.classroomMembership.deleteMany({
        where: { classroom_id: id, user_id: userId, role: { in: ['OWNER', 'ASSISTANT'] } },
      });
      expect(await owner()).toBe('applies');
      expect(await blockedBoth(id, userId, 'samO')).toEqual([true, true]);
      // Removing the ASSISTANT role alone leaves OWNER holding it off.
      await db.classroomMembership.createMany({
        data: [
          { classroom_id: id, user_id: userId, role: 'OWNER', has_accepted_invite: true },
          { classroom_id: id, user_id: userId, role: 'ASSISTANT', has_accepted_invite: true },
        ],
      });
      expect(
        await block.staffRemovalAppliesBlock({ classroomId: id, userId, role: 'ASSISTANT' })
      ).toBeNull();
    });

    it('a staff row in another classroom does not hold the block off here', async () => {
      const { id } = await openClass('samX');
      const userId = await sam(id, 'samX');
      await block.writeBlockForRemoval(db, { classroomId: id, userId, writtenBy: ids.owner });
      await dropRole(id, userId, 'STUDENT');
      await dropRole(id, userId, 'TEACHER');
      await db.classroomMembership.create({
        data: { classroom_id: ids.classY, user_id: userId, role: 'TEACHER' },
      });
      expect(await blockedBoth(id, userId, 'samX')).toEqual([true, true]);
    });
  });
});

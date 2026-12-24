/**
 * Ending a Classmoji-accounts pairing (ltiPairing.service.ts) on a real
 * database:
 *   - the OWNER's undo in X clears X's pairing (user cleared, `undone_at`
 *     set), deletes that key's and user's course identities and grade targets
 *     on X, ends X's confined sessions (session epoch bumped), keeps the key's
 *     `lti-linked` Account, and leaves Y's rows, sessions
 *     and the membership as they were; recorded once, with counts and no key;
 *   - refused: a launch-only account's pairing, a user with no pairing (an
 *     unknown id and a launch-only account not paired there alike), a
 *     classroom that does not link LMS learners to Classmoji accounts;
 *   - "Undo and remove" writes the removal block with no key row and starts
 *     the removal run, answering `timed_out` when the trigger does not answer
 *     in time;
 *   - no undo and no report lifts a removal's block on the student: a
 *     removed student's report leaves every block row; the OWNER's undo of a
 *     former student and an admin's undo leave the student's own row and
 *     delete the key's row written for them (recorded as
 *     `key_blocks_cleared`), so the key is no longer blocked;
 *   - a platform admin's undo covers every classroom, deletes the Account,
 *     and writes its platform row in the same transaction;
 *   - the learner's report unlinks that classroom only, deletes the Account
 *     only when it names that user, sends one bell notice per OWNER, and is
 *     recorded with the learner as their own actor; refused without the
 *     session and for a launch-only account;
 *   - the account page's report covers every classroom the key pairs in.
 *
 * Trigger.dev is faked (the removal run is not started for real). Runs only
 * against a local database that is not the shared dev one.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const trigger = vi.hoisted(() => vi.fn(async () => ({ id: 'run-1' })));
vi.mock('@trigger.dev/sdk', async importOriginal => ({
  ...(await importOriginal<typeof import('@trigger.dev/sdk')>()),
  tasks: { trigger },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('ending a pairing (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const pairing = await import('../ltiPairing.service.ts');
  const ltiBlock = await import('../ltiBlock.service.ts');
  const db = getPrisma();
  const suite = `pair${Date.now().toString(36)}`;
  const ids = {
    owner: '',
    owner2: '',
    org: '',
    platform: '',
    classX: '',
    classY: '',
    classZ: '',
    linkX: '',
    linkY: '',
    linkZ: '',
    pageX: '',
    pageY: '',
  };
  const email = (tag: string) => `${tag}-${suite}@example.test`;
  const ownerActor = { userId: '', role: 'OWNER' as const, tool: 'lti_pairing_undo' };
  let seq = 0;

  beforeAll(async () => {
    const user = async (tag: string) =>
      (await db.user.create({ data: { name: tag, email: email(tag), emailVerified: true } })).id;
    ids.owner = await user('owner');
    ids.owner2 = await user('owner2');
    ownerActor.userId = ids.owner;
    ids.org = (
      await db.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: suite, login: `org-${suite}` },
      })
    ).id;
    const classroom = async (tag: string, mode: 'classmoji' | 'lms_only') =>
      (
        await db.classroom.create({
          data: {
            slug: `${tag}-${suite}`,
            git_org_id: ids.org,
            name: tag,
            content_namespace: `${tag}-${suite}`,
            content_repo: `content-${tag}-${suite}`,
            lti_learner_accounts: mode,
          },
        })
      ).id;
    ids.classX = await classroom('x', 'classmoji');
    ids.classY = await classroom('y', 'classmoji');
    ids.classZ = await classroom('z', 'lms_only');
    for (const classroomId of [ids.classX, ids.classY, ids.classZ]) {
      await db.classroomMembership.create({
        data: {
          classroom_id: classroomId,
          user_id: ids.owner,
          role: 'OWNER',
          has_accepted_invite: true,
        },
      });
    }
    await db.classroomMembership.create({
      data: {
        classroom_id: ids.classX,
        user_id: ids.owner2,
        role: 'OWNER',
        has_accepted_invite: true,
      },
    });
    const issuer = `https://lms-${suite}.example.test`;
    const platform = await db.ltiPlatform.create({
      data: {
        name: `Canvas ${suite}`,
        issuer,
        auth_url: `${issuer}/auth`,
        keys_url: `${issuer}/jwks`,
        api_origin: issuer,
        token_url: `${issuer}/token`,
        kind: 'canvas',
      },
    });
    ids.platform = platform.id;
    const install = await db.ltiInstall.create({
      data: {
        platform_id: platform.id,
        client_id: `client-${suite}`,
        deployment_id: `dep-${suite}`,
        proven_at: new Date(),
        approved_at: new Date(),
      },
    });
    const link = async (classroomId: string, mode: 'classmoji' | 'lms_only') =>
      (
        await db.ltiCourseLink.create({
          data: {
            install_id: install.id,
            platform_id: platform.id,
            course_key: `course-${classroomId}`,
            classroom_id: classroomId,
            approved_at: new Date(),
            learner_accounts: mode,
          },
        })
      ).id;
    ids.linkX = await link(ids.classX, 'classmoji');
    ids.linkY = await link(ids.classY, 'classmoji');
    ids.linkZ = await link(ids.classZ, 'lms_only');
    const page = async (classroomId: string) =>
      (
        await db.page.create({
          data: {
            classroom_id: classroomId,
            title: `Page ${classroomId}`,
            slug: `page-${classroomId}`,
            content_path: `pages/${classroomId}`,
            created_by: ids.owner,
          },
        })
      ).id;
    ids.pageX = await page(ids.classX);
    ids.pageY = await page(ids.classY);
  });

  afterAll(async () => {
    await db.gitOrganization.delete({ where: { id: ids.org } }).catch(() => {});
    await db.ltiInstall.deleteMany({ where: { platform_id: ids.platform } }).catch(() => {});
    await db.ltiPlatform.delete({ where: { id: ids.platform } }).catch(() => {});
    await db.user.deleteMany({ where: { email: { endsWith: `-${suite}@example.test` } } });
  });

  beforeEach(() => {
    trigger.mockClear();
  });

  /**
   * A regular account U whose key K pairs with it in X and Y: course
   * identities, grade targets, a block row on the key, a confined session in
   * each, the STUDENT memberships and the key's `lti-linked` Account.
   */
  async function seedLinked() {
    const tag = `u${++seq}`;
    const userId = (
      await db.user.create({ data: { name: tag, email: email(tag), emailVerified: true } })
    ).id;
    const key = `${ids.platform}|sub-${tag}`;
    await db.account.create({
      data: { user_id: userId, provider_id: 'lti-linked', account_id: key },
    });
    for (const [classroomId, linkId, pageId] of [
      [ids.classX, ids.linkX, ids.pageX],
      [ids.classY, ids.linkY, ids.pageY],
    ] as const) {
      await db.classroomMembership.create({
        data: {
          classroom_id: classroomId,
          user_id: userId,
          role: 'STUDENT',
          has_accepted_invite: true,
        },
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroomId, user_id: userId, user_key: key },
      });
      await db.ltiCourseIdentity.create({
        data: { course_link_id: linkId, user_id: userId, user_key: key },
      });
      await db.ltiGradeTarget.create({
        data: {
          user_id: userId,
          user_key: key,
          lms_user_id: `sub-${tag}`,
          course_link_id: linkId,
          resource_link_id: `rl-${tag}-${classroomId}`,
          lineitem_url: `https://lms-${suite}.example.test/li/${tag}`,
          page_id: pageId,
        },
      });
      await db.ltiLaunchBlock.create({
        data: { classroom_id: classroomId, user_key: key, written_for: userId },
      });
      await db.session.create({
        data: {
          id: `s-${tag}-${classroomId}`,
          user_id: userId,
          token: `t-${tag}-${classroomId}`,
          expires_at: new Date(Date.now() + 3_600_000),
          lti_classroom_id: classroomId,
          lti_course_link_id: linkId,
          lti_user_key: key,
        },
      });
    }
    return { userId, key, sessionX: `s-${tag}-${ids.classX}` };
  }

  /** What the pairing rows of user U and key K look like in a classroom. */
  async function rowsIn(classroomId: string, userId: string, key: string) {
    const linkId = classroomId === ids.classX ? ids.linkX : ids.linkY;
    const [identity, courseIdentities, gradeTargets, blocks, sessions, membership] =
      await Promise.all([
        db.ltiClassroomIdentity.findUnique({
          where: { classroom_id_user_key: { classroom_id: classroomId, user_key: key } },
          select: { user_id: true, undone_at: true },
        }),
        db.ltiCourseIdentity.count({ where: { course_link_id: linkId, user_key: key } }),
        db.ltiGradeTarget.count({ where: { course_link_id: linkId, user_key: key } }),
        db.ltiLaunchBlock.count({ where: { classroom_id: classroomId, user_key: key } }),
        db.session.count({ where: { lti_classroom_id: classroomId, user_id: userId } }),
        db.classroomMembership.count({
          where: { classroom_id: classroomId, user_id: userId, role: 'STUDENT' },
        }),
      ]);
    return {
      paired: identity?.user_id === userId,
      undone: Boolean(identity?.undone_at),
      courseIdentities,
      gradeTargets,
      blocks,
      sessions,
      membership,
    };
  }
  const intact = {
    paired: true,
    undone: false,
    courseIdentities: 1,
    gradeTargets: 1,
    blocks: 1,
    sessions: 1,
    membership: 1,
  };
  // A learner's report keeps the key's block row: only the OWNER's lift paths end a block.
  const cleared = {
    paired: false,
    undone: true,
    courseIdentities: 0,
    gradeTargets: 0,
    blocks: 1,
    sessions: 0,
    membership: 1,
  };
  // An undo also clears the key's block rows written for the user it unlinks.
  const undone = { ...cleared, blocks: 0 };
  const epoch = async (userId: string) =>
    (await db.user.findUniqueOrThrow({ where: { id: userId }, select: { session_epoch: true } }))
      .session_epoch;
  const linkedAccount = (key: string) =>
    db.account.findFirst({
      where: { provider_id: 'lti-linked', account_id: key },
      select: { user_id: true },
    });
  const pairingRows = (classroomId: string, userId: string) =>
    db.auditLog.findMany({
      where: { classroom_id: classroomId, resource_id: userId, resource_type: 'LTI_CONNECTION' },
      select: { user_id: true, role: true, action: true, data: true },
    });

  describe("the OWNER's undo", () => {
    it('clears X and leaves Y, keeping the linked Account', async () => {
      const { userId, key } = await seedLinked();
      const before = await epoch(userId);
      const result = await pairing.undoPairing({
        classroomId: ids.classX,
        userId,
        actor: ownerActor,
      });
      expect(result).toMatchObject({ keys: 1, endedSessions: 1, removal: null });
      expect(await rowsIn(ids.classX, userId, key)).toEqual(undone);
      expect(await rowsIn(ids.classY, userId, key)).toEqual(intact);
      expect(await epoch(userId)).toBe(before + 1);
      expect(await linkedAccount(key)).toEqual({ user_id: userId });

      const rows = await pairingRows(ids.classX, userId);
      expect(rows).toEqual([
        {
          user_id: ids.owner,
          role: 'OWNER',
          action: 'DELETE',
          data: expect.objectContaining({
            tool: 'lti_pairing_undo',
            kind: 'pairing',
            user_id: userId,
            keys: 1,
            course_identities: 1,
            grade_targets: 1,
            ended_sessions: 1,
            removed: false,
            key_blocks_cleared: 1,
          }),
        },
      ]);
      expect(rows[0]!.data).not.toHaveProperty('blocks');
      expect(JSON.stringify(rows)).not.toContain(key);
      expect(await pairingRows(ids.classY, userId)).toEqual([]);
    });

    it('refuses a user with no pairing there, writing nothing', async () => {
      const { userId } = await seedLinked();
      await pairing.undoPairing({ classroomId: ids.classX, userId, actor: ownerActor });
      await expect(
        pairing.undoPairing({ classroomId: ids.classX, userId, actor: ownerActor })
      ).rejects.toMatchObject({ code: 'not_paired' });
      expect(await pairingRows(ids.classX, userId)).toHaveLength(1);
    });

    it('answers an unknown id and a launch-only account not paired here the same', async () => {
      const unknown = '00000000-0000-4000-8000-000000000000';
      const launchOnly = (
        await db.user.create({
          data: { name: 'lo', email: email(`lo${++seq}`), lti_created_at: new Date() },
        })
      ).id;
      // Paired in Y only: in X it is as unknown as an id naming no account.
      await db.ltiClassroomIdentity.create({
        data: {
          classroom_id: ids.classY,
          user_id: launchOnly,
          user_key: `${ids.platform}|sub-lo-${seq}`,
        },
      });
      const answers = await Promise.all(
        [unknown, launchOnly].flatMap(userId =>
          [false, true].map(remove =>
            pairing
              .undoPairing({ classroomId: ids.classX, userId, actor: ownerActor, remove })
              .then(
                () => 'resolved',
                (error: { code?: string; message?: string }) => `${error.code}: ${error.message}`
              )
          )
        )
      );
      expect(new Set(answers)).toEqual(
        new Set([`not_paired: ${new pairing.LtiPairingRefusal('not_paired').message}`])
      );
    });

    it("refuses a launch-only account's pairing and a classroom in LMS-only mode", async () => {
      const launchOnly = (
        await db.user.create({
          data: { name: 'lo', email: email(`lo${++seq}`), lti_created_at: new Date() },
        })
      ).id;
      const key = `${ids.platform}|sub-lo-${seq}`;
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: ids.classX, user_id: launchOnly, user_key: key },
      });
      await expect(
        pairing.undoPairing({ classroomId: ids.classX, userId: launchOnly, actor: ownerActor })
      ).rejects.toMatchObject({ code: 'launch_only' });
      expect(
        await db.ltiClassroomIdentity.count({
          where: { classroom_id: ids.classX, user_id: launchOnly },
        })
      ).toBe(1);
      await expect(
        pairing.undoPairingEverywhere({ userId: launchOnly, adminId: ids.owner })
      ).rejects.toMatchObject({ code: 'launch_only' });

      const { userId } = await seedLinked();
      await expect(
        pairing.undoPairing({ classroomId: ids.classZ, userId, actor: ownerActor })
      ).rejects.toMatchObject({ code: 'not_classmoji_mode' });
    });

    it('undo and remove writes a block naming the user and no key, and starts the run', async () => {
      const { userId, key } = await seedLinked();
      const result = await pairing.undoPairing({
        classroomId: ids.classX,
        userId,
        actor: ownerActor,
        remove: true,
      });
      expect(result.removal).toEqual({ runId: 'run-1' });
      expect(result.blocked).toBe(true);
      // The removal's row names the user and no key; the key's earlier row went with the pairing.
      expect(
        await db.ltiLaunchBlock.findMany({
          where: { classroom_id: ids.classX, written_for: userId },
          select: { user_id: true, user_key: true },
          orderBy: { created_at: 'asc' },
        })
      ).toEqual([{ user_id: userId, user_key: null }]);
      expect(await ltiBlock.isBlocked(db, { classroomId: ids.classX, userKey: key })).toBe(false);
      expect(trigger).toHaveBeenCalledTimes(1);
      const [taskId, body, options] = trigger.mock.calls[0] as unknown as [
        string,
        { payload: { user: { id: string }; classroom: { id: string }; role: string } },
        { idempotencyKey: string },
      ];
      expect(taskId).toBe('remove_user_from_organization');
      expect(body.payload).toMatchObject({
        user: { id: userId },
        classroom: { id: ids.classX },
        role: 'STUDENT',
      });
      expect(options.idempotencyKey).toMatch(`roster-remove-student:${ids.classX}:`);
      const rows = await db.auditLog.findMany({
        where: { classroom_id: ids.classX, resource_id: userId },
        select: { resource_type: true, data: true },
      });
      expect(rows.map(r => r.resource_type).sort()).toEqual(['LTI_CONNECTION', 'STUDENT_ROSTER']);
      // Y is untouched.
      expect(await rowsIn(ids.classY, userId, key)).toEqual(intact);
    });

    it('refuses undo and remove for someone who is not a student there, changing nothing', async () => {
      const { userId, key } = await seedLinked();
      await db.classroomMembership.deleteMany({
        where: { classroom_id: ids.classX, user_id: userId },
      });
      await expect(
        pairing.undoPairing({ classroomId: ids.classX, userId, actor: ownerActor, remove: true })
      ).rejects.toMatchObject({ code: 'not_a_student' });
      expect((await rowsIn(ids.classX, userId, key)).paired).toBe(true);
      expect(trigger).not.toHaveBeenCalled();
    });

    it('undo and remove takes only the STUDENT row of someone also on the teaching team; the block waits on their role', async () => {
      const { userId, key } = await seedLinked();
      await db.classroomMembership.create({
        data: {
          classroom_id: ids.classX,
          user_id: userId,
          role: 'ASSISTANT',
          has_accepted_invite: true,
        },
      });
      const result = await pairing.undoPairing({
        classroomId: ids.classX,
        userId,
        actor: ownerActor,
        remove: true,
      });
      expect(result).toMatchObject({ removal: { runId: 'run-1' }, blocked: true, staff: true });
      expect((await rowsIn(ids.classX, userId, key)).paired).toBe(false);
      // Written, with no effect while the staff row stays.
      expect(
        await db.ltiLaunchBlock.count({ where: { classroom_id: ids.classX, user_id: userId } })
      ).toBe(1);
      expect(await ltiBlock.isBlocked(db, { classroomId: ids.classX, userId })).toBe(false);
      // The run removes the STUDENT row only.
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(trigger.mock.calls[0])).toContain('"role":"STUDENT"');
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: ids.classX, user_id: userId, role: 'ASSISTANT' },
        })
      ).toBe(1);
    });

    it('refuses undo and remove for the owner’s student view, changing nothing', async () => {
      const { userId, key } = await seedLinked();
      await db.classroomMembership.updateMany({
        where: { classroom_id: ids.classX, user_id: userId, role: 'STUDENT' },
        data: { is_test_student: true },
      });
      await expect(
        pairing.undoPairing({ classroomId: ids.classX, userId, actor: ownerActor, remove: true })
      ).rejects.toMatchObject({
        code: 'not_removable',
        message: expect.stringMatching(/student view/),
      });
      expect((await rowsIn(ids.classX, userId, key)).paired).toBe(true);
      expect(await ltiBlock.isBlocked(db, { classroomId: ids.classX, userId })).toBe(false);
      expect(trigger).not.toHaveBeenCalled();
    });

    it('undo and remove answers timed_out when the trigger does not answer in time', async () => {
      const { userId } = await seedLinked();
      trigger.mockImplementationOnce(() => new Promise(() => {}));
      const result = await pairing.undoPairing({
        classroomId: ids.classX,
        userId,
        actor: ownerActor,
        remove: true,
      });
      expect(result.removal).toEqual({ error: 'timed_out' });
      expect(trigger).toHaveBeenCalledTimes(1);
      // One attempt only.
      expect(trigger.mock.calls[0]).toContainEqual({ retry: { maxAttempts: 1 } });
      expect(await ltiBlock.isBlocked(db, { classroomId: ids.classX, userId })).toBe(true);
    }, 15_000);

    it('lists the undoable students of a Classmoji-accounts classroom only', async () => {
      const { userId } = await seedLinked();
      expect((await pairing.undoableUserIds(ids.classX)).has(userId)).toBe(true);
      expect((await pairing.undoableUserIds(ids.classZ)).size).toBe(0);
    });

    it('with userIds, reads those users only, still in the classroom named', async () => {
      const { userId } = await seedLinked();
      const other = randomUUID();
      expect(
        (await pairing.undoableUserIds(ids.classX, { userIds: [userId, other] })).has(userId)
      ).toBe(true);
      expect((await pairing.undoableUserIds(ids.classX, { userIds: [other] })).size).toBe(0);
      expect((await pairing.undoableUserIds(ids.classX, { userIds: [] })).size).toBe(0);
      expect((await pairing.undoableUserIds(ids.classZ, { userIds: [userId] })).size).toBe(0);
    });

    it('lists only members: a paired user with no membership there is left out', async () => {
      const { userId } = await seedLinked();
      await db.classroomMembership.deleteMany({
        where: { classroom_id: ids.classX, user_id: userId },
      });
      expect((await pairing.undoableUserIds(ids.classX)).has(userId)).toBe(false);
      expect((await pairing.undoableUserIds(ids.classY)).has(userId)).toBe(true);
    });
  });

  describe("a removal's block outlives every undo and report; an undo frees the key", () => {
    /** U removed from X: the removal's block (user and key rows), the membership gone. */
    async function seedRemoved() {
      const seeded = await seedLinked();
      await db.ltiLaunchBlock.deleteMany({
        where: { classroom_id: ids.classX, written_for: seeded.userId },
      });
      await ltiBlock.writeBlockForRemoval(db, {
        classroomId: ids.classX,
        userId: seeded.userId,
        writtenBy: ids.owner,
      });
      await db.classroomMembership.deleteMany({
        where: { classroom_id: ids.classX, user_id: seeded.userId },
      });
      return seeded;
    }
    const blockRows = (userId: string) =>
      db.ltiLaunchBlock.count({ where: { classroom_id: ids.classX, written_for: userId } });
    const stillBlocked = async (userId: string, key: string) => {
      expect(await blockRows(userId)).toBe(2);
      expect(await ltiBlock.isBlocked(db, { classroomId: ids.classX, userId })).toBe(true);
      expect(await ltiBlock.isBlocked(db, { classroomId: ids.classX, userKey: key })).toBe(true);
    };

    it("a removed student's report from the account page leaves the block", async () => {
      const { userId, key } = await seedRemoved();
      await pairing.reportEverywhere({ userId, userKey: key });
      expect((await rowsIn(ids.classX, userId, key)).paired).toBe(false);
      await stillBlocked(userId, key);
    });

    it("a removed student's report from a launch session leaves the block", async () => {
      const { userId, key } = await seedRemoved();
      await db.session.create({
        data: {
          id: `s-removed-${userId}`,
          user_id: userId,
          token: `t-removed-${userId}`,
          expires_at: new Date(Date.now() + 3_600_000),
          lti_classroom_id: ids.classX,
          lti_course_link_id: ids.linkX,
          lti_user_key: key,
        },
      });
      await pairing.reportPairing({
        classroomId: ids.classX,
        userId,
        userKey: key,
        sessionId: `s-removed-${userId}`,
      });
      expect((await rowsIn(ids.classX, userId, key)).paired).toBe(false);
      await stillBlocked(userId, key);
    });

    /** The student's own row stays; the key's row written for them went with the pairing. */
    const userBlockedKeyFreed = async (userId: string, key: string) => {
      expect(await blockRows(userId)).toBe(1);
      expect(await ltiBlock.isBlocked(db, { classroomId: ids.classX, userId })).toBe(true);
      expect(await ltiBlock.isBlocked(db, { classroomId: ids.classX, userKey: key })).toBe(false);
    };

    // MUTATION: drop `clearKeyBlocks` from the OWNER's undo → the key stays blocked; this fails.
    it("the OWNER's undo of a former student ends the pairing, keeps the student's block and frees the key", async () => {
      const { userId, key } = await seedRemoved();
      const result = await pairing.undoPairing({
        classroomId: ids.classX,
        userId,
        actor: ownerActor,
      });
      expect(result.keys).toBe(1);
      expect((await rowsIn(ids.classX, userId, key)).paired).toBe(false);
      await userBlockedKeyFreed(userId, key);
      expect((await pairingRows(ids.classX, userId))[0]!.data).toMatchObject({
        key_blocks_cleared: 1,
      });
    });

    // MUTATION: free the paired key alone → the matched login stays blocked; this fails.
    it('the undo also frees a login the removal blocked for a roster match it clears', async () => {
      const { userId, key } = await seedRemoved();
      const matched = `matched-${key}`;
      const row = await db.ltiRosterMember.create({
        data: {
          course_link_id: ids.linkX,
          user_key: matched,
          lms_user_id: matched,
          // As the course sync leaves staff's match of someone no longer a student.
          match: 'conflict',
          confirmed_at: new Date(),
          candidate_user_ids: [userId],
        },
      });
      await db.ltiLaunchBlock.create({
        data: { classroom_id: ids.classX, user_key: matched, written_for: userId },
      });
      await pairing.undoPairing({ classroomId: ids.classX, userId, actor: ownerActor });
      await userBlockedKeyFreed(userId, key);
      expect(await ltiBlock.isBlocked(db, { classroomId: ids.classX, userKey: matched })).toBe(
        false
      );
      expect((await pairingRows(ids.classX, userId))[0]!.data).toMatchObject({
        key_blocks_cleared: 2,
      });
      await db.ltiRosterMember.delete({ where: { id: row.id } });
    });

    // MUTATION: drop `written_for` from the undo's key-row delete → the other row goes; this fails.
    it("the undo leaves a key row written for someone else, and says it cleared only the user's", async () => {
      const { userId, key } = await seedRemoved();
      const other = await db.user.create({
        data: { name: 'other', email: email(`other-${userId}`), emailVerified: true },
      });
      const otherRow = await db.ltiLaunchBlock.create({
        data: { classroom_id: ids.classX, user_key: key, written_for: other.id },
      });
      await pairing.undoPairing({ classroomId: ids.classX, userId, actor: ownerActor });
      expect(await db.ltiLaunchBlock.findUnique({ where: { id: otherRow.id } })).not.toBeNull();
      expect(
        await db.ltiLaunchBlock.count({
          where: { classroom_id: ids.classX, user_key: key, written_for: userId },
        })
      ).toBe(0);
      // The other user holds no staff row here, so their row keeps the key blocked.
      expect(await ltiBlock.isBlocked(db, { classroomId: ids.classX, userKey: key })).toBe(true);
      expect((await pairingRows(ids.classX, userId))[0]!.data).toMatchObject({
        key_blocks_cleared: 1,
      });
    });

    // MUTATION: pass `false` for the admin's `clearKeyBlocks` → the key stays blocked; this fails.
    it("a platform admin's undo keeps the student's block and frees the key, on its platform row", async () => {
      const { userId, key } = await seedRemoved();
      await pairing.undoPairingEverywhere({ userId, adminId: ids.owner });
      await userBlockedKeyFreed(userId, key);
      // Y's key row (written for the user when they were seeded) goes too: one in each classroom.
      expect(await db.ltiLaunchBlock.count({ where: { user_key: key } })).toBe(0);
      const [row] = await db.platformAuditLog.findMany({
        where: { target_id: userId, action: 'lti.pairing.undo' },
        select: { data: true },
      });
      expect(row!.data).toMatchObject({ key_blocks_cleared: 2 });
    });
  });

  describe("a platform admin's undo", () => {
    it('clears every classroom, deletes the Account, and writes its platform row', async () => {
      const { userId, key } = await seedLinked();
      const listed = await pairing.pairingsForAdmin(userId);
      expect(listed.pairings.map(p => p.classroomId).sort()).toEqual(
        [ids.classX, ids.classY].sort()
      );
      expect(listed.pairings[0]!.platformName).toBe(`Canvas ${suite}`);
      expect(JSON.stringify(listed)).not.toContain(key);

      const result = await pairing.undoPairingEverywhere({ userId, adminId: ids.owner });
      expect(result).toEqual({ classrooms: 2, endedSessions: 2, linkedAccounts: 1 });
      expect(await rowsIn(ids.classX, userId, key)).toEqual(undone);
      expect(await rowsIn(ids.classY, userId, key)).toEqual(undone);
      expect(await linkedAccount(key)).toBeNull();
      const rows = await db.platformAuditLog.findMany({
        where: { target_id: userId, action: 'lti.pairing.undo' },
        select: { actor_id: true, data: true },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.actor_id).toBe(ids.owner);
      expect(JSON.stringify(rows)).not.toContain(key);
      await expect(
        pairing.undoPairingEverywhere({ userId, adminId: ids.owner })
      ).rejects.toMatchObject({ code: 'not_paired' });
    });
  });

  describe("the learner's report", () => {
    it('unlinks that classroom only, deletes the Account, tells each OWNER once', async () => {
      const { userId, key, sessionX } = await seedLinked();
      const before = await epoch(userId);
      const result = await pairing.reportPairing({
        classroomId: ids.classX,
        userId,
        userKey: key,
        sessionId: sessionX,
      });
      expect(result).toMatchObject({ endedSessions: 1, linkedAccount: true });
      expect(await rowsIn(ids.classX, userId, key)).toEqual(cleared);
      expect(await rowsIn(ids.classY, userId, key)).toEqual(intact);
      expect(await epoch(userId)).toBe(before + 1);
      expect(await linkedAccount(key)).toBeNull();

      const notices = await db.notification.findMany({
        where: { classroom_id: ids.classX, type: 'LTI_PAIRING_REPORTED', resource_id: userId },
        select: { user_id: true, title: true },
      });
      expect(notices.map(n => n.user_id).sort()).toEqual([ids.owner, ids.owner2].sort());
      expect(notices.every(n => n.title === pairing.REPORT_NOTICE_TITLE)).toBe(true);
      expect(
        await db.notification.count({ where: { classroom_id: ids.classY, resource_id: userId } })
      ).toBe(0);

      expect(await pairingRows(ids.classX, userId)).toEqual([
        {
          user_id: userId,
          role: 'STUDENT',
          action: 'DELETE',
          data: expect.objectContaining({
            tool: 'lti:report',
            reported: true,
            linked_account: 'deleted',
          }),
        },
      ]);
    });

    it('never deletes a linked Account that names another user', async () => {
      const { userId, key, sessionX } = await seedLinked();
      const other = (
        await db.user.create({ data: { name: 'other', email: email(`other${++seq}`) } })
      ).id;
      await db.account.updateMany({
        where: { provider_id: 'lti-linked', account_id: key },
        data: { user_id: other },
      });
      const result = await pairing.reportPairing({
        classroomId: ids.classX,
        userId,
        userKey: key,
        sessionId: sessionX,
      });
      expect(result.linkedAccount).toBe(false);
      expect(await linkedAccount(key)).toEqual({ user_id: other });
    });

    it('refuses without its session, for another key, and for a launch-only account', async () => {
      const { userId, key, sessionX } = await seedLinked();
      await expect(
        pairing.reportPairing({
          classroomId: ids.classY,
          userId,
          userKey: key,
          sessionId: sessionX,
        })
      ).rejects.toMatchObject({ code: 'no_session' });
      await expect(
        pairing.reportPairing({
          classroomId: ids.classX,
          userId,
          userKey: `${key}-other`,
          sessionId: sessionX,
        })
      ).rejects.toMatchObject({ code: 'no_session' });
      expect(await rowsIn(ids.classX, userId, key)).toEqual(intact);

      const launchOnly = (
        await db.user.create({
          data: { name: 'lo', email: email(`lo${++seq}`), lti_created_at: new Date() },
        })
      ).id;
      const loKey = `${ids.platform}|sub-lo-${seq}`;
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: ids.classX, user_id: launchOnly, user_key: loKey },
      });
      await db.session.create({
        data: {
          id: `s-lo-${seq}`,
          user_id: launchOnly,
          token: `t-lo-${seq}`,
          expires_at: new Date(Date.now() + 3_600_000),
          lti_classroom_id: ids.classX,
          lti_course_link_id: ids.linkX,
          lti_user_key: loKey,
        },
      });
      await expect(
        pairing.reportPairing({
          classroomId: ids.classX,
          userId: launchOnly,
          userKey: loKey,
          sessionId: `s-lo-${seq}`,
        })
      ).rejects.toMatchObject({ code: 'launch_only' });
    });

    it("the account page's report covers every classroom the key pairs in", async () => {
      const { userId, key } = await seedLinked();
      const listed = await pairing.linkedIdentitiesForUser(userId);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.classrooms.sort()).toEqual(['x', 'y']);
      expect(JSON.stringify(listed)).not.toContain(key);
      expect(await pairing.linkedKeyOf(userId, listed[0]!.id)).toBe(key);
      expect(await pairing.linkedKeyOf(ids.owner, listed[0]!.id)).toBeNull();

      const result = await pairing.reportEverywhere({ userId, userKey: key });
      expect(result).toMatchObject({ classrooms: 2, linkedAccount: true });
      expect(await rowsIn(ids.classX, userId, key)).toEqual(cleared);
      expect(await rowsIn(ids.classY, userId, key)).toEqual(cleared);
      expect(await linkedAccount(key)).toBeNull();
      expect(
        await db.platformAuditLog.count({
          where: { target_id: userId, action: 'lti.linked_account.report' },
        })
      ).toBe(1);
      expect(
        await db.notification.count({
          where: { type: 'LTI_PAIRING_REPORTED', resource_id: userId },
        })
      ).toBe(3);
    });
  });

  describe('the launch chrome', () => {
    it('masks a regular account and marks a launch-only one', async () => {
      const regular = (await db.user.create({ data: { name: 'reg', email: email(`reg${++seq}`) } }))
        .id;
      const view = await pairing.launchAccountView(regular);
      expect(view.name).toBe('reg');
      expect(view.launchOnly).toBe(false);
      expect(view.masked).toBe(`re…@example.test`);
      await db.account.create({
        data: {
          user_id: regular,
          provider_id: 'github',
          account_id: `gh-${regular}`,
          username: 'ada-gh',
        },
      });
      expect((await pairing.launchAccountView(regular)).masked).toBe('ada-gh');

      const launchOnly = (
        await db.user.create({
          data: { name: 'lo', email: email(`lo${++seq}`), lti_created_at: new Date() },
        })
      ).id;
      expect(await pairing.launchAccountView(launchOnly)).toEqual({
        name: 'lo',
        launchOnly: true,
        masked: null,
      });
    });
  });
});

/**
 * Ending a Classmoji-accounts pairing (ltiPairing.service.ts) on a real
 * database:
 *   - the OWNER's undo in X clears X's pairing (user cleared, `undone_at`
 *     set), deletes that key's and user's course identities, grade targets
 *     and block rows on X, ends X's confined sessions (session epoch bumped),
 *     keeps the key's `lti-linked` Account, and leaves Y's rows, sessions and
 *     the membership as they were; recorded once, with counts and no key;
 *   - refused: a launch-only account's pairing, a user with no pairing, a
 *     classroom that does not link LMS learners to Classmoji accounts;
 *   - "Undo and remove" writes the removal block with no key row and starts
 *     the removal run;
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
  const cleared = {
    paired: false,
    undone: true,
    courseIdentities: 0,
    gradeTargets: 0,
    blocks: 0,
    sessions: 0,
    membership: 1,
  };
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
      expect(await rowsIn(ids.classX, userId, key)).toEqual(cleared);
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
            blocks: 1,
            ended_sessions: 1,
            removed: false,
          }),
        },
      ]);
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
      expect(
        await db.ltiLaunchBlock.findMany({
          where: { classroom_id: ids.classX, written_for: userId },
          select: { user_id: true, user_key: true },
        })
      ).toEqual([{ user_id: userId, user_key: null }]);
      expect(
        await db.ltiLaunchBlock.count({ where: { user_key: key, classroom_id: ids.classX } })
      ).toBe(0);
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

    it('lists the undoable students of a Classmoji-accounts classroom only', async () => {
      const { userId } = await seedLinked();
      expect((await pairing.undoableUserIds(ids.classX)).has(userId)).toBe(true);
      expect((await pairing.undoableUserIds(ids.classZ)).size).toBe(0);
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
      expect(await rowsIn(ids.classX, userId, key)).toEqual(cleared);
      expect(await rowsIn(ids.classY, userId, key)).toEqual(cleared);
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
        launchOnly: true,
        masked: null,
      });
    });
  });
});

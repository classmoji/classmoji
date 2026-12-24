/**
 * The account merge rule (../accountMerge.ts) against a REAL Postgres: the
 * proof is this session's, works once and expires; only an empty old account
 * is merged, and every refusal changes nothing; the merge moves the Github
 * account, deletes the old account and ends its sessions, in one transaction
 * that two requests at once cannot both run.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and deleted in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import getPrisma from '@classmoji/database';
import { Prisma } from '@classmoji/database/client';
import {
  MERGE_PROOF_TTL_MS,
  MERGE_STATE_TTL_MS,
  type MergeRules,
  SIGN_IN_LEFTOVERS,
  UNKEYED_USER_COLUMNS,
  accountContent,
  applyMerge,
  beginMergeProof,
  claimMergeState,
  previewMerge,
  storeMergeProof,
  userForeignKeys,
} from '../accountMerge.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const RUN =
  /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL) && !/\/classmoji(\?|$)/.test(DATABASE_URL);

describe.skipIf(!RUN)('account merge (integration)', () => {
  const prisma = RUN ? getPrisma() : (undefined as never);
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  const classroomIds: string[] = [];
  const orgIds: string[] = [];
  const extraTable = `merge_test_${suite}`;
  let githubSeq = 990_000_000 + Math.floor(Math.random() * 9_000_000);

  const rules: MergeRules = { adminIds: [], isAdminRole: role => role === 'admin' };

  afterAll(async () => {
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${extraTable}"`);
    await prisma.platformAuditLog.deleteMany({ where: { target_id: { in: userIds } } });
    await prisma.classroomInvite.deleteMany({
      where: { school_email: { endsWith: `${suite}@merge.test` } },
    });
    await prisma.staffInvite.deleteMany({ where: { email: { endsWith: `${suite}@merge.test` } } });
    await prisma.auditLog.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.collabDoc.deleteMany({ where: { classroom_id: { in: classroomIds } } });
    await prisma.classroom.deleteMany({ where: { id: { in: classroomIds } } });
    await prisma.gitOrganization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  /** A signed-in person: a user, a password, one session. */
  const person = async (label: string, data: Prisma.UserCreateInput = {}) => {
    const user = await prisma.user.create({
      data: {
        email: `${label}-${randomUUID().slice(0, 6)}-${suite}@merge.test`,
        emailVerified: true,
        name: label,
        ...data,
        accounts: {
          create: { provider_id: 'credential', account_id: randomUUID(), password: 'x' },
        },
        sessions: {
          create: { token: randomUUID(), expires_at: new Date(Date.now() + 3_600_000) },
        },
      },
      include: { sessions: true },
    });
    userIds.push(user.id);
    return { userId: user.id, sessionId: user.sessions[0]!.id, email: user.email! };
  };

  /** The old account: signed up with Github, signed in, nothing else. */
  const oldAccount = async (data: Prisma.UserCreateInput = {}) => {
    const old = await person('old', data);
    const githubAccountId = String(githubSeq++);
    const account = await prisma.account.create({
      data: {
        user_id: old.userId,
        provider_id: 'github',
        account_id: githubAccountId,
        username: `gh-${githubAccountId}`,
        image: `https://avatars.test/${githubAccountId}`,
        access_token: 'token',
      },
    });
    await prisma.userActivityDay.create({ data: { user_id: old.userId, day: new Date() } });
    await prisma.notificationPreference.create({ data: { user_id: old.userId } });
    return { ...old, githubAccountId, accountId: account.id };
  };

  /** A proof, the way the Github round trip leaves it. */
  const prove = async (
    who: { userId: string; sessionId: string },
    githubAccountId: string,
    now?: Date
  ) => {
    const state = await beginMergeProof(prisma, { ...who, returnTo: 'settings', now });
    const claimed = await claimMergeState(prisma, { state, ...who, now });
    await storeMergeProof(prisma, { id: claimed!.id, githubAccountId, now });
  };

  const classroom = async (ownerId?: string) => {
    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `merge-${randomUUID()}`,
        login: `merge-${randomUUID().slice(0, 8)}`,
      },
    });
    orgIds.push(org.id);
    const row = await prisma.classroom.create({
      data: {
        name: 'Merge test',
        slug: `merge-${randomUUID().slice(0, 8)}`,
        content_namespace: `merge-${randomUUID().slice(0, 8)}`,
        content_repo: 'content',
        git_org_id: org.id,
        ...(ownerId ? { created_by: ownerId } : {}),
      },
    });
    classroomIds.push(row.id);
    return row.id;
  };

  /** Asserts that nothing about either account changed. */
  const expectUntouched = async (old: { userId: string; accountId: string }, current: string) => {
    const account = await prisma.account.findUnique({ where: { id: old.accountId } });
    expect(account?.user_id).toBe(old.userId);
    expect(await prisma.user.count({ where: { id: { in: [old.userId, current] } } })).toBe(2);
    expect(await prisma.session.count({ where: { user_id: old.userId } })).toBeGreaterThan(0);
  };

  beforeAll(async () => {
    // A relation nobody listed: a new table with a foreign key to users.
    await prisma.$executeRawUnsafe(
      `CREATE TABLE "${extraTable}" ("user_id" TEXT REFERENCES "users"("id") ON DELETE CASCADE)`
    );
  });

  describe('the proof', () => {
    it('takes a state once, from the session that started it, before it expires', async () => {
      const me = await person('me');
      const other = await person('other');
      const now = new Date();

      const state = await beginMergeProof(prisma, { ...me, returnTo: 'picker', now });
      // Another person's session, and this person's other session, are refused.
      expect(await claimMergeState(prisma, { state, ...other, now })).toBeNull();
      expect(
        await claimMergeState(prisma, { state, sessionId: other.sessionId, userId: me.userId, now })
      ).toBeNull();
      expect(await claimMergeState(prisma, { state: `${state}x`, ...me, now })).toBeNull();

      const claimed = await claimMergeState(prisma, { state, ...me, now });
      expect(claimed?.returnTo).toBe('picker');
      expect(await claimMergeState(prisma, { state, ...me, now })).toBeNull();

      const late = await beginMergeProof(prisma, { ...me, returnTo: 'settings', now });
      const after = new Date(now.getTime() + MERGE_STATE_TTL_MS + 1);
      expect(await claimMergeState(prisma, { state: late, ...me, now: after })).toBeNull();
    });

    it('stores only the hash of the state', async () => {
      const me = await person('me');
      const state = await beginMergeProof(prisma, { ...me, returnTo: 'settings' });
      const row = await prisma.accountMergeProof.findUniqueOrThrow({
        where: { session_id: me.sessionId },
      });
      expect(row.state_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(row)).not.toContain(state);
    });

    it('is no proof until Github has named an account, and none once it expires', async () => {
      const me = await person('me');
      const old = await oldAccount();
      const now = new Date();

      const state = await beginMergeProof(prisma, { ...me, returnTo: 'settings', now });
      expect(await previewMerge(prisma, { ...me, now }, rules)).toEqual({
        status: 'refused',
        reason: 'no_proof',
      });
      const claimed = await claimMergeState(prisma, { state, ...me, now });
      expect((await applyMerge(prisma, { ...me, now }, rules)).merged).toBe(false);

      await storeMergeProof(prisma, { id: claimed!.id, githubAccountId: old.githubAccountId, now });
      const after = new Date(now.getTime() + MERGE_PROOF_TTL_MS + 1);
      expect(await previewMerge(prisma, { ...me, now: after }, rules)).toEqual({
        status: 'refused',
        reason: 'no_proof',
      });
      expect(await applyMerge(prisma, { ...me, now: after }, rules)).toEqual({
        merged: false,
        reason: 'no_proof',
      });
      await expectUntouched(old, me.userId);
    });

    it("is this session's only: another session of the same person, or another person, has none", async () => {
      const me = await person('me');
      const old = await oldAccount();
      const stranger = await person('stranger');
      await prove(me, old.githubAccountId);

      const second = await prisma.session.create({
        data: {
          user_id: me.userId,
          token: randomUUID(),
          expires_at: new Date(Date.now() + 60_000),
        },
      });
      const others = [
        stranger,
        { userId: me.userId, sessionId: second.id },
        { userId: stranger.userId, sessionId: me.sessionId },
      ];
      // The preview is the one read that shows the other account: none of them gets it.
      for (const who of others) {
        expect(await previewMerge(prisma, who, rules)).toEqual({
          status: 'refused',
          reason: 'no_proof',
        });
      }
      for (const who of [stranger, { userId: me.userId, sessionId: second.id }]) {
        expect(await applyMerge(prisma, who, rules)).toEqual({ merged: false, reason: 'no_proof' });
      }
      // Naming this person's session with another user's id finds nothing either.
      expect(
        await applyMerge(prisma, { userId: stranger.userId, sessionId: me.sessionId }, rules)
      ).toEqual({ merged: false, reason: 'no_proof' });
      await expectUntouched(old, me.userId);
    });

    it('goes with its session', async () => {
      const me = await person('me');
      const old = await oldAccount();
      await prove(me, old.githubAccountId);
      await prisma.session.delete({ where: { id: me.sessionId } });
      expect(await prisma.accountMergeProof.count({ where: { user_id: me.userId } })).toBe(0);
    });
  });

  describe('an empty old account', () => {
    it('is merged: Github moves, the old account and its sessions are gone, one row says so', async () => {
      const me = await person('me');
      const old = await oldAccount();
      const watched = await prisma.session.create({
        data: {
          user_id: old.userId,
          token: randomUUID(),
          expires_at: new Date(Date.now() + 60_000),
        },
      });
      await prove(me, old.githubAccountId);

      const preview = await previewMerge(prisma, me, rules);
      expect(preview).toMatchObject({
        status: 'ready',
        github: `gh-${old.githubAccountId}`,
        oldAccount: { email: old.email, name: 'old' },
      });
      // A preview changes nothing and leaves the proof.
      await expectUntouched(old, me.userId);

      const result = await applyMerge(prisma, { ...me, path: '/api/account-merge' }, rules);
      expect(result).toMatchObject({
        merged: true,
        oldUserId: old.userId,
        github: `gh-${old.githubAccountId}`,
      });

      const account = await prisma.account.findUniqueOrThrow({ where: { id: old.accountId } });
      expect(account.user_id).toBe(me.userId);
      expect(account.access_token).toBe('token');
      expect(await prisma.user.findUnique({ where: { id: old.userId } })).toBeNull();
      expect(await prisma.session.count({ where: { id: watched.id } })).toBe(0);
      expect(await prisma.account.count({ where: { user_id: old.userId } })).toBe(0);
      const mine = await prisma.user.findUniqueOrThrow({ where: { id: me.userId } });
      expect(mine.email).toBe(me.email);
      expect(mine.image).toBe(`https://avatars.test/${old.githubAccountId}`);
      expect(await prisma.session.count({ where: { id: me.sessionId } })).toBe(1);

      const rows = await prisma.platformAuditLog.findMany({ where: { target_id: me.userId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_id: me.userId,
        action: 'account.merge',
        target_type: 'user',
        data: {
          tool: 'web:account.merge',
          provider: 'github',
          path: '/api/account-merge',
          deleted_user_id: old.userId,
          provider_account_id: old.githubAccountId,
          sessions_ended: 2,
          sign_ins_removed: 1,
          survey_answers_moved: 0,
        },
      });
      // Ids and counts only: no address, no name.
      expect(JSON.stringify(rows[0]!.data)).not.toContain('merge.test');

      // Used once.
      expect(await applyMerge(prisma, me, rules)).toEqual({ merged: false, reason: 'no_proof' });
    });

    it('with only a skipped sign-up survey, is empty; an answer moves to the account that stays', async () => {
      const me = await person('me');
      const old = await oldAccount();
      const answer = (user_id: string, question_key: string, value: string) =>
        prisma.surveyResponse.create({
          data: { user_id, question_key, answer: value, context: 'unknown' },
        });
      await answer(old.userId, 'q-skipped', 'skipped');
      await answer(old.userId, 'q-answered', 'a-teacher');
      // The account that stays skipped this one, and answered that one itself.
      await answer(me.userId, 'q-answered', 'skipped');
      await answer(old.userId, 'q-both', 'theirs');
      await answer(me.userId, 'q-both', 'mine');
      await prove(me, old.githubAccountId);

      expect(await previewMerge(prisma, me, rules)).toMatchObject({ status: 'ready' });
      expect(await applyMerge(prisma, me, rules)).toMatchObject({ merged: true });
      const kept = await prisma.surveyResponse.findMany({
        where: { user_id: me.userId },
        orderBy: { question_key: 'asc' },
        select: { question_key: true, answer: true },
      });
      expect(kept).toEqual([
        { question_key: 'q-answered', answer: 'a-teacher' },
        { question_key: 'q-both', answer: 'mine' },
      ]);
      expect(await prisma.surveyResponse.count({ where: { user_id: old.userId } })).toBe(0);
      const row = await prisma.platformAuditLog.findFirstOrThrow({
        where: { target_id: me.userId, action: 'account.merge' },
      });
      expect(row.data).toMatchObject({ survey_answers_moved: 1 });
    });

    it('reports the "View as" sessions it ended', async () => {
      const me = await person('me');
      const admin = await person('admin');
      const old = await oldAccount();
      const viewAs = await prisma.session.create({
        data: {
          user_id: old.userId,
          token: randomUUID(),
          expires_at: new Date(Date.now() + 60_000),
          impersonatedBy: admin.userId,
        },
      });
      await prove(me, old.githubAccountId);
      const result = await applyMerge(prisma, me, rules);
      expect(result.merged && result.viewAs.map(session => session.id)).toEqual([viewAs.id]);
    });

    it('is merged once when two requests confirm at the same time', async () => {
      const me = await person('me');
      const old = await oldAccount();
      await prove(me, old.githubAccountId);

      const results = await Promise.all([
        applyMerge(prisma, me, rules),
        applyMerge(prisma, me, rules),
        applyMerge(prisma, me, rules),
      ]);
      expect(results.filter(result => result.merged)).toHaveLength(1);
      expect(results.filter(result => !result.merged)).toEqual([
        { merged: false, reason: 'no_proof' },
        { merged: false, reason: 'no_proof' },
      ]);
      expect(
        await prisma.platformAuditLog.count({
          where: { target_id: me.userId, action: 'account.merge' },
        })
      ).toBe(1);
    });

    it('goes to one of two accounts that prove the same Github account at once', async () => {
      const first = await person('first');
      const second = await person('second');
      const old = await oldAccount();
      await prove(first, old.githubAccountId);
      await prove(second, old.githubAccountId);

      const results = await Promise.all([
        applyMerge(prisma, first, rules),
        applyMerge(prisma, second, rules),
      ]);
      expect(results.filter(result => result.merged)).toHaveLength(1);
      const account = await prisma.account.findUniqueOrThrow({ where: { id: old.accountId } });
      const winner = results[0]!.merged ? first : second;
      expect(account.user_id).toBe(winner.userId);
      // The other finds the Github account on an account that is not empty,
      // or gone from the one it was on: never two owners.
      expect(
        await prisma.account.count({
          where: { provider_id: 'github', account_id: old.githubAccountId },
        })
      ).toBe(1);
    });
  });

  describe('an old account that holds something', () => {
    const blocking: [
      string,
      string,
      (old: { userId: string; email: string }) => Promise<unknown>,
    ][] = [
      [
        'an accepted class',
        'classroom_memberships.user_id',
        async old =>
          prisma.classroomMembership.create({
            data: {
              user_id: old.userId,
              classroom_id: await classroom(),
              role: 'STUDENT',
              has_accepted_invite: true,
            },
          }),
      ],
      [
        'a pending class',
        'classroom_memberships.user_id',
        async old =>
          prisma.classroomMembership.create({
            data: {
              user_id: old.userId,
              classroom_id: await classroom(),
              role: 'STUDENT',
              has_accepted_invite: false,
            },
          }),
      ],
      ['a classroom it made', 'classrooms.created_by', old => classroom(old.userId)],
      [
        'a class invitation waiting for its address',
        'classroom_invites',
        async old =>
          prisma.classroomInvite.create({
            data: {
              school_email: old.email.toUpperCase(),
              student_name: 'S',
              classroom_id: await classroom(),
            },
          }),
      ],
      [
        'a staff invitation waiting for its address',
        'staff_invites',
        async old =>
          prisma.staffInvite.create({
            data: {
              email: old.email,
              role: 'ASSISTANT',
              classroom_id: await classroom(),
              expires_at: new Date(Date.now() + 3_600_000),
            },
          }),
      ],
      [
        'a plan',
        'billing',
        old =>
          prisma.user.update({
            where: { id: old.userId },
            data: { stripe_customer_id: `cus_${randomUUID()}` },
          }),
      ],
      [
        'another sign-in connection',
        'accounts',
        old =>
          prisma.account.create({
            data: {
              user_id: old.userId,
              provider_id: 'gitlab',
              account_id: randomUUID(),
              username: `gl-${randomUUID()}`,
            },
          }),
      ],
      [
        'an audit row',
        'audit_logs.user_id',
        async old =>
          prisma.auditLog.create({
            data: {
              user_id: old.userId,
              classroom_id: await classroom(),
              role: 'STUDENT',
              action: 'VIEW',
              resource_type: 'CLASSROOM',
            },
          }),
      ],
      [
        'a notice',
        'notifications.user_id',
        async old =>
          prisma.notification.create({
            data: {
              user_id: old.userId,
              classroom_id: await classroom(),
              type: 'QUIZ_PUBLISHED',
              title: 't',
              resource_type: 'quiz',
              resource_id: 'q',
              expires_at: new Date(Date.now() + 60_000),
            },
          }),
      ],
      [
        'a platform row it is the actor of',
        'platform_audit_logs.actor_id',
        old =>
          prisma.platformAuditLog.create({
            data: {
              actor_id: old.userId,
              action: 'test',
              target_type: 'user',
              target_id: old.userId,
            },
          }),
      ],
      [
        'a "View as" session it started',
        'sessions.impersonated_by',
        async old => {
          const viewed = await person('viewed');
          return prisma.session.create({
            data: {
              user_id: viewed.userId,
              token: randomUUID(),
              expires_at: new Date(),
              impersonatedBy: old.userId,
            },
          });
        },
      ],
      [
        'a page or deck it edited',
        'collab_docs.editors',
        async old =>
          prisma.collabDoc.create({
            data: {
              kind: 'page',
              doc_id: randomUUID(),
              classroom_id: await classroom(),
              state: Buffer.from([]),
              schema_version: 1,
              editors: [
                { userId: randomUUID(), name: 'Someone else' },
                { userId: old.userId, name: 'old' },
              ],
            },
          }),
      ],
      [
        'a row in a table nobody listed',
        `${extraTable}.user_id`,
        old => prisma.$executeRawUnsafe(`INSERT INTO "${extraTable}" VALUES ($1)`, old.userId),
      ],
    ];

    it.each(blocking)(
      'with %s, changes nothing and says why in the row',
      async (_label, relation, add) => {
        const me = await person('me');
        const old = await oldAccount();
        await add(old);
        await prove(me, old.githubAccountId);

        expect(await previewMerge(prisma, me, rules)).toEqual({
          status: 'refused',
          reason: 'not_empty',
        });
        expect(await applyMerge(prisma, me, rules)).toEqual({ merged: false, reason: 'not_empty' });
        await expectUntouched(old, me.userId);
        expect(
          await prisma.account.count({ where: { user_id: me.userId, provider_id: 'github' } })
        ).toBe(0);

        const rows = await prisma.platformAuditLog.findMany({
          where: { target_id: me.userId, action: { startsWith: 'account.merge' } },
        });
        expect(rows.map(row => row.action)).toEqual(['account.merge.refused']);
        expect(rows[0]!.data).toMatchObject({
          reason: 'not_empty',
          content: expect.arrayContaining([relation]),
          // Which Github account, and whose account it is on.
          provider_account_id: old.githubAccountId,
          other_user_id: old.userId,
        });

        // The refusal used the proof.
        expect(await applyMerge(prisma, me, rules)).toEqual({ merged: false, reason: 'no_proof' });
      }
    );

    it('with an expired staff invitation only, is empty', async () => {
      const me = await person('me');
      const old = await oldAccount();
      await prisma.staffInvite.create({
        data: {
          email: old.email,
          role: 'ASSISTANT',
          classroom_id: await classroom(),
          expires_at: new Date(Date.now() - 1000),
        },
      });
      await prove(me, old.githubAccountId);
      expect((await applyMerge(prisma, me, rules)).merged).toBe(true);
    });
  });

  describe('other refusals', () => {
    it('when the current account already has a Github account', async () => {
      const me = await person('me');
      await prisma.account.create({
        data: {
          user_id: me.userId,
          provider_id: 'github',
          account_id: String(githubSeq++),
          username: `mine-${suite}-${githubSeq}`,
        },
      });
      const old = await oldAccount();
      await prove(me, old.githubAccountId);

      expect(await previewMerge(prisma, me, rules)).toEqual({
        status: 'refused',
        reason: 'current_has_github',
      });
      expect(await applyMerge(prisma, me, rules)).toEqual({
        merged: false,
        reason: 'current_has_github',
      });
      await expectUntouched(old, me.userId);
    });

    it('when the Github account is on no account, or on the current one', async () => {
      const me = await person('me');
      await prove(me, String(githubSeq++));
      expect(await applyMerge(prisma, me, rules)).toEqual({ merged: false, reason: 'not_linked' });

      const own = await oldAccount();
      await prove(own, own.githubAccountId);
      expect(await applyMerge(prisma, own, rules)).toEqual({
        merged: false,
        reason: 'same_account',
      });
      expect(await prisma.user.count({ where: { id: own.userId } })).toBe(1);
    });

    it.each([
      ['banned', { banned: true }, [] as string[]],
      ['an admin by role', { role: 'admin' }, []],
      ['a platform admin', {}, ['self']],
    ])('when the old account is %s', async (_label, data, adminIds) => {
      const me = await person('me');
      const old = await oldAccount(data);
      await prove(me, old.githubAccountId);
      const strict = { ...rules, adminIds: adminIds.map(() => old.userId) };

      expect(await previewMerge(prisma, me, strict)).toEqual({
        status: 'refused',
        reason: 'unavailable',
      });
      expect(await applyMerge(prisma, me, strict)).toEqual({
        merged: false,
        reason: 'unavailable',
      });
      await expectUntouched(old, me.userId);
    });

    it('shows nothing of the old account when it refuses', async () => {
      const me = await person('me');
      const old = await oldAccount({ stripe_customer_id: `cus_${randomUUID()}` });
      await prove(me, old.githubAccountId);
      const preview = await previewMerge(prisma, me, rules);
      expect(Object.keys(preview).sort()).toEqual(['reason', 'status']);
    });
  });

  describe('what counts as content', () => {
    it('reads every foreign key to users from the catalog', async () => {
      const keys = await userForeignKeys(prisma);
      const names = keys.map(key => `${key.table}.${key.column}`);
      expect(keys.length).toBeGreaterThanOrEqual(60);
      expect(keys.every(key => key.width === 1)).toBe(true);
      expect(names).toEqual(
        expect.arrayContaining([
          'classroom_memberships.user_id',
          'subscriptions.user_id',
          'classrooms.plan_owner_id',
          'sessions.impersonated_by',
          `${extraTable}.user_id`,
        ])
      );
      // A leftover that names no key would exempt nothing; one renamed would
      // start to refuse every merge. Either way, say so here.
      for (const leftover of SIGN_IN_LEFTOVERS) expect(names).toContain(leftover);
    });

    it('names columns that exist for the user ids kept without a key', async () => {
      for (const [table, column] of UNKEYED_USER_COLUMNS) {
        const found = await prisma.$queryRaw<unknown[]>`
          SELECT 1 FROM information_schema.columns
           WHERE table_name = ${table} AND column_name = ${column}`;
        expect(found, `${table}.${column}`).toHaveLength(1);
      }
    });

    it('finds nothing in an account that only signed in', async () => {
      const old = await oldAccount();
      expect(
        await prisma.$transaction(tx => accountContent(tx, old.userId, old.accountId))
      ).toEqual([]);
    });

    it('counts a row kept without a key', async () => {
      const old = await oldAccount();
      await prisma.mcpInternalToken.create({
        data: {
          token_hash: randomUUID(),
          client_id: 'classmoji-dev-mint',
          user_id: (await person('holder')).userId,
          scopes: [],
          expires_at: new Date(),
          impersonated_by: old.userId,
        },
      });
      expect(
        await prisma.$transaction(tx => accountContent(tx, old.userId, old.accountId))
      ).toEqual(['mcp_internal_tokens.impersonated_by']);
    });
  });
});

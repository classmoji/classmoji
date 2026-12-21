/**
 * The confined launch session ends on each event that should end it, through
 * the real code paths: its course link switched off or unbound, its install
 * or platform switched off (the registry's functions), the removal block, the
 * membership removed, a staff role, a sign-in on that browser, and a staff
 * launch after Student View. Each deletes the session's row and bumps its
 * user's session epoch. A launch racing a switch-off or an unbind either has
 * its session ended with the others or is refused: none survives.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiConfinedEnd.integration.test.ts
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  deferred,
  Jar,
  makeHarness,
  ROLE,
  RUN,
  TEST_USER,
  until,
  WEBAPP,
  type FakeInstall,
} from './ltiHarness.ts';

const keysByUrl = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async (url: string) => {
    const keys = keysByUrl.get(url);
    if (!keys) throw new Error('unreachable');
    return keys;
  }),
}));

describe.skipIf(!RUN)('the confined session’s end (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, server, launch: ltiLaunch, lti } = await h.m();
  const { lockClassroomUserKey } = await import('@classmoji/services/lti-locks');
  const ltiBlock = await import('@classmoji/services/lti-block');

  let owner: { id: string };
  beforeAll(async () => {
    owner = await h.createUser('End owner');
  });
  afterAll(() => h.cleanup());

  /** A fresh platform, install, classroom and link, with `sub` listed. */
  async function setup(sub = 'learner-1') {
    const p = await h.createPlatform();
    const key = await h.userKey(p, sub);
    const install = await h.createInstall(p, { registeredBy: owner.id, prerollout: [key] });
    const classroom = await h.createClassroom(owner.id);
    const link = await h.createLink(install, classroom.id, {
      courseKey: 'course-1',
      boundBy: owner.id,
    });
    return { p, install, classroom, link, key };
  }

  /** A learner launch in a new browser; answers the browser, the user and the session. */
  async function launched(install: FakeInstall, key: string, sub = 'learner-1') {
    const jar = new Jar();
    const done = await h.launch(jar, install, { sub });
    expect(done.status).toBe(302);
    const userId = (await h.userOfKey(key))!;
    const session = await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } });
    return { jar, userId, session };
  }

  const confinedRead = (jar: Jar) =>
    server.getAuthSession(
      new Request(`${WEBAPP}/student/x`, { headers: { cookie: jar.header() } }),
      {
        allowConfined: true,
      }
    );

  /** Expects the session gone, its user's epoch past `before`, and the browser signed out. */
  async function ended(jar: Jar, sessionId: string, userId: string, before: number) {
    expect(await db.session.findUnique({ where: { id: sessionId } })).toBeNull();
    expect(await h.epoch(userId)).toBeGreaterThan(before);
    expect(await confinedRead(jar)).toBeNull();
  }

  it('stands until an event ends it (the control)', async () => {
    const { install, key, classroom } = await setup();
    const { jar } = await launched(install, key);
    expect((await confinedRead(jar))?.confined?.classroomId).toBe(classroom.id);
  });

  it.each([
    ['a rename', 'stands', () => ({})],
    [
      'a token URL edit',
      'ends at its next read',
      (row: { token_url: string }) => ({ token_url: `${row.token_url}/2` }),
    ],
  ] as const)('after %s of its platform, a launch session %s', async (_label, outcome, change) => {
    const { p, install, key, classroom } = await setup();
    const { jar, userId, session } = await launched(install, key);
    const before = await h.epoch(userId);
    const row = await db.ltiPlatform.findUniqueOrThrow({ where: { id: p.id } });
    await lti.updatePlatform(
      row.id,
      {
        name: `${row.name} renamed`,
        issuer: row.issuer,
        auth_url: row.auth_url,
        keys_url: row.keys_url,
        token_url: row.token_url,
        api_origin: row.api_origin,
        multi_tenant: row.multi_tenant,
        kind: row.kind,
        ...change(row),
      },
      { probeKeys: async () => {} }
    );
    if (outcome === 'stands') {
      expect((await confinedRead(jar))?.confined?.classroomId).toBe(classroom.id);
      return;
    }
    // The edit deletes no session, but clears its install's approval, so
    // the session's next read finds it no longer standing and ends it.
    expect(await db.session.findUnique({ where: { id: session.id } })).not.toBeNull();
    expect(await confinedRead(jar)).toBeNull();
    await ended(jar, session.id, userId, before);
  });

  it('ends when its course link is switched off', async () => {
    const { install, key, link } = await setup();
    const { jar, userId, session } = await launched(install, key);
    const before = await h.epoch(userId);
    await lti.setCourseLinkDisabled(link.id, true);
    await ended(jar, session.id, userId, before);
  });

  it('ends when its install is switched off', async () => {
    const { install, key } = await setup();
    const { jar, userId, session } = await launched(install, key);
    const before = await h.epoch(userId);
    await lti.setInstallDisabled(install.id, true);
    await ended(jar, session.id, userId, before);
  });

  it('ends when its platform is switched off', async () => {
    const { p, install, key } = await setup();
    const { jar, userId, session } = await launched(install, key);
    const before = await h.epoch(userId);
    await lti.setPlatformDisabled(p.id, true);
    await ended(jar, session.id, userId, before);
  });

  it('ends when its course is unbound', async () => {
    const { install, key, link, classroom } = await setup();
    const { jar, userId, session } = await launched(install, key);
    const before = await h.epoch(userId);
    const result = await lti.unbindCourseLink({
      linkId: link.id,
      classroomId: classroom.id,
      actor: null,
    });
    expect(result.endedSessions).toBe(1);
    await ended(jar, session.id, userId, before);
  });

  it('ends when the student is removed (the removal block), in that classroom only', async () => {
    const { install, key, classroom } = await setup();
    const { jar, userId, session } = await launched(install, key);
    // The same user's session in another classroom stays.
    const elsewhere = await db.session.create({
      data: {
        id: crypto.randomUUID(),
        user_id: userId,
        token: randomBytes(24).toString('base64url'),
        expires_at: new Date(Date.now() + 3600_000),
        lti_classroom_id: (await h.createClassroom(owner.id)).id,
      },
    });
    const before = await h.epoch(userId);
    await ltiBlock.writeBlockForRemoval(db, {
      classroomId: classroom.id,
      userId,
      writtenBy: owner.id,
    });
    await ended(jar, session.id, userId, before);
    expect(await db.session.findUnique({ where: { id: elsewhere.id } })).not.toBeNull();
  });

  it('ends when its membership is removed', async () => {
    const { install, key, classroom } = await setup();
    const { jar, userId, session } = await launched(install, key);
    const before = await h.epoch(userId);
    // As the removal run deletes it.
    await db.classroomMembership.deleteMany({
      where: { classroom_id: classroom.id, user_id: userId },
    });
    expect(await confinedRead(jar)).toBeNull();
    await ended(jar, session.id, userId, before);
  });

  it('ends when its user holds a staff role anywhere; the staff add itself refuses the account', async () => {
    const { install, key } = await setup();
    const { jar, userId, session } = await launched(install, key);
    const { refuseLaunchOnly, LaunchOnlyRefusal } = await import('@classmoji/services/launch-only');
    await expect(refuseLaunchOnly(userId)).rejects.toBeInstanceOf(LaunchOnlyRefusal);
    expect(await confinedRead(jar)).not.toBeNull();
    // A staff row written by any other path ends it at the next read.
    const before = await h.epoch(userId);
    const other = await h.createClassroom(owner.id);
    await db.classroomMembership.create({
      data: {
        classroom_id: other.id,
        user_id: userId,
        role: 'ASSISTANT',
        has_accepted_invite: false,
      },
    });
    expect(await confinedRead(jar)).toBeNull();
    await ended(jar, session.id, userId, before);
  });

  it('ends on a sign-in from that browser', async () => {
    const { install, key } = await setup();
    const { jar, userId, session } = await launched(install, key);
    const before = await h.epoch(userId);
    await h.postJson(jar, '/sign-in/email', {
      email: 'nobody@example.test',
      password: 'wrong-password-123',
    });
    await ended(jar, session.id, userId, before);
  });

  it('stands through a provider callback another site links to, which refuses it', async () => {
    const { install, key } = await setup();
    const { jar, session } = await launched(install, key);
    const res = await server.auth.handler(
      new Request(`${WEBAPP}/api/auth/callback/github?code=x&state=y`, {
        headers: { cookie: jar.header() },
      })
    );
    expect(res.status).toBe(403);
    expect(await db.session.findUnique({ where: { id: session.id } })).not.toBeNull();
    expect(await confinedRead(jar)).not.toBeNull();
  });

  it('is refused by another classroom’s gate, which records the day’s non-member row', async () => {
    const { install, key } = await setup();
    const { jar, userId } = await launched(install, key);
    // A classroom the learner's account is a STUDENT of all the same.
    const other = await h.createClassroom(owner.id);
    await db.classroomMembership.create({
      data: { classroom_id: other.id, user_id: userId, role: 'STUDENT', has_accepted_invite: true },
    });
    let refusal: unknown = null;
    try {
      await server.assertClassroomAccess({
        request: new Request(`${WEBAPP}/student/${other.slug}`, {
          headers: { cookie: jar.header() },
        }),
        classroomSlug: other.slug,
        allowedRoles: ['STUDENT'],
      });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(Response);
    expect((refusal as Response).status).toBe(403);
    const rows = await db.auditLog.findMany({
      where: { classroom_id: other.id, user_id: userId, action: 'ACCESS_DENIED' },
    });
    expect(rows).toHaveLength(1);
  });

  describe('the classroom’s status, by the app’s entry rule', () => {
    /** Lists a second learner's key on the install, so only the class status refuses it. */
    async function listed(install: FakeInstall, sub: string) {
      const key = await h.userKey(install.platform, sub);
      await db.ltiInstall.update({
        where: { id: install.id },
        data: { prerollout_user_keys: { push: key } },
      });
      return key;
    }

    // MUTATION: refuse a LOCKED class to its members at launch, or end their sessions → this fails.
    it('a LOCKED class opens to a member, read-only: the gate admits the session and the mutation rule refuses its writes', async () => {
      const { install, key, classroom } = await setup();
      // Enrolled while the class was active.
      await launched(install, key);
      await db.classroom.update({ where: { id: classroom.id }, data: { status: 'LOCKED' } });
      const { jar } = await launched(install, key);
      expect((await confinedRead(jar))?.confined?.classroomId).toBe(classroom.id);
      const access = await server.assertClassroomAccess({
        request: new Request(`${WEBAPP}/student/${classroom.slug}`, {
          headers: { cookie: jar.header() },
        }),
        classroomSlug: classroom.slug,
        allowedRoles: ['STUDENT'],
      });
      expect(access.membership?.role).toBe('STUDENT');
      let refusal: unknown = null;
      try {
        server.assertClassroomMutationAllowed({
          status: access.classroom.status as 'LOCKED',
          role: 'STUDENT',
        });
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(Response);
      expect(await (refusal as Response).json()).toMatchObject({ error: 'CLASSROOM_LOCKED' });
    });

    it('an archived class opens to a member', async () => {
      const { install, key, classroom } = await setup();
      await launched(install, key);
      await db.classroom.update({ where: { id: classroom.id }, data: { is_archived: true } });
      const { jar } = await launched(install, key);
      expect((await confinedRead(jar))?.confined?.classroomId).toBe(classroom.id);
    });

    // MUTATION: drop the newcomer check from decideLaunch or enrolOnce → a user is made.
    it.each([
      ['LOCKED', { status: 'LOCKED' as const }],
      ['archived', { is_archived: true }],
    ])(
      'a class that is %s enrols no newcomer, and a member’s open session stands',
      async (_l, change) => {
        const { install, key, classroom, link } = await setup();
        const member = await launched(install, key);
        const before = await h.epoch(member.userId);
        const newKey = await listed(install, 'newcomer');
        await db.classroom.update({ where: { id: classroom.id }, data: change });

        const refused = await h.launch(new Jar(), install, { sub: 'newcomer' });
        expect(refused.headers.get('location')).toBe('/lti/notice?reason=class_not_open');
        // The Student View's test student is not made either.
        const view = await h.launch(new Jar(), install, {
          sub: 'test-sub',
          roles: [ROLE('Learner'), TEST_USER],
        });
        expect(view.headers.get('location')).toBe('/lti/notice?reason=class_not_open');
        // The enrolment refuses on its own too (a class closed after the decision).
        const open = async (sub: string, test: boolean) =>
          ltiLaunch.openLaunch(
            await h.claimsFor(install, {
              sub,
              roles: test ? [ROLE('Learner'), TEST_USER] : [ROLE('Learner')],
            }),
            {
              linkId: link.id,
              test,
              token: randomBytes(16).toString('hex'),
              ip: null,
              userAgent: null,
            }
          );
        expect(await open('newcomer', false)).toEqual({ refused: 'class_not_open' });
        expect(await open('test-sub', true)).toEqual({ refused: 'class_not_open' });
        expect(await h.userOfKey(newKey)).toBeNull();
        expect(
          await db.ltiClassroomIdentity.count({
            where: { classroom_id: classroom.id, user_key: newKey },
          })
        ).toBe(0);
        expect(
          (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } })).test_student_id
        ).toBeNull();

        // The refusal ends nothing.
        expect(await db.session.findUnique({ where: { id: member.session.id } })).not.toBeNull();
        expect(await h.epoch(member.userId)).toBe(before);
        expect((await confinedRead(member.jar))?.confined?.classroomId).toBe(classroom.id);
      }
    );

    it('a LOCKED class accepts a member’s pending invite, as an active one does', async () => {
      const { install, classroom } = await setup();
      const key = await listed(install, 'invited');
      const invited = await db.user.create({
        data: { name: 'Invited learner', lti_created_at: new Date() },
      });
      await db.account.create({
        data: { user_id: invited.id, provider_id: 'lti', account_id: key },
      });
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: invited.id,
          role: 'STUDENT',
          has_accepted_invite: false,
        },
      });
      await db.classroom.update({ where: { id: classroom.id }, data: { status: 'LOCKED' } });
      const { jar, userId } = await launched(install, key, 'invited');
      expect(userId).toBe(invited.id);
      expect((await confinedRead(jar))?.confined?.classroomId).toBe(classroom.id);
      const row = await db.classroomMembership.findFirstOrThrow({
        where: { classroom_id: classroom.id, user_id: invited.id, role: 'STUDENT' },
      });
      expect(row.has_accepted_invite).toBe(true);
    });

    // MUTATION: drop the continue step's refusal row → no row is found.
    it('a signed-in browser refused by the class’s status gets one class_not_open row for its own launch; a signed-out one none', async () => {
      const { install, classroom } = await setup();
      const teacher = await h.createUser('Status-refused teacher');
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: teacher.id,
          role: 'TEACHER',
          has_accepted_invite: true,
        },
      });
      const refusals = () =>
        db.auditLog.findMany({
          where: { classroom_id: classroom.id, action: 'ACCESS_DENIED' },
          orderBy: { timestamp: 'asc' },
        });
      const jar = new Jar();
      await h.signIn(jar, teacher.id);

      // A staff launch into an UNPUBLISHED class, twice: one row, counted twice.
      await db.classroom.update({ where: { id: classroom.id }, data: { status: 'UNPUBLISHED' } });
      for (let i = 0; i < 2; i++) {
        const staff = await h.launch(jar, install, {
          sub: 'staff-sub',
          roles: [ROLE('Instructor')],
        });
        expect(staff.headers.get('location')).toBe('/lti/notice?reason=class_not_open');
      }
      // Signed out: nobody to record.
      const anonymous = await h.launch(new Jar(), install, { sub: 'learner-1' });
      expect(anonymous.headers.get('location')).toBe('/lti/notice?reason=class_not_open');

      const rows = await refusals();
      expect(rows.map(r => [r.user_id, r.role, r.resource_type, r.count])).toEqual([
        [teacher.id, 'TEACHER', 'CLASSROOM', 2],
      ]);
      expect(rows[0]!.data).toMatchObject({ tool: 'lti:launch', reason: 'class_not_open' });
    });

    // MUTATION: record the class_not_open row for whoever is signed in → this fails.
    it('a learner launch refused by the class’s status records only its own user’s refusal', async () => {
      const { install, classroom, key } = await setup();
      const refusals = () =>
        db.auditLog.findMany({
          where: { classroom_id: classroom.id, action: 'ACCESS_DENIED' },
          orderBy: { timestamp: 'asc' },
        });
      // Bob: a member whose LMS key is paired with his own account.
      const bob = await h.createUser('Status-refused learner');
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: bob.id,
          role: 'STUDENT',
          has_accepted_invite: true,
        },
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: bob.id, user_key: key },
      });
      const alice = await h.createUser('Status-refused bystander');
      await db.classroom.update({ where: { id: classroom.id }, data: { status: 'UNPUBLISHED' } });

      // Alice's browser with Bob's launch: refused, nothing recorded for Alice.
      const aliceJar = new Jar();
      await h.signIn(aliceJar, alice.id);
      const theirs = await h.launch(aliceJar, install, { sub: 'learner-1' });
      expect(theirs.headers.get('location')).toBe('/lti/notice?reason=class_not_open');
      // The owner's Student View: their own staff landing, as the staff entry
      // rule takes an UNPUBLISHED class's owners, and nothing recorded.
      const ownerJar = new Jar();
      await h.signIn(ownerJar, owner.id);
      const view = await h.launch(ownerJar, install, {
        sub: 'test-sub',
        roles: [ROLE('Learner'), TEST_USER],
      });
      expect(view.headers.get('location')).toBe(`/admin/${classroom.slug}/dashboard`);
      expect(await refusals()).toEqual([]);

      // Bob's own launch, signed in as Bob: his one row, as a STUDENT.
      const bobJar = new Jar();
      await h.signIn(bobJar, bob.id);
      const own = await h.launch(bobJar, install, { sub: 'learner-1' });
      expect(own.headers.get('location')).toBe('/lti/notice?reason=class_not_open');
      const rows = await refusals();
      expect(rows.map(r => [r.user_id, r.role, r.count])).toEqual([[bob.id, 'STUDENT', 1]]);
      expect(rows[0]!.data).toMatchObject({ tool: 'lti:launch', reason: 'class_not_open' });
    });

    // MUTATION: name no classroom on the closed class's notice → no row is found.
    it('a paired user with no STUDENT row, signed in as themselves, refused by a LOCKED class gets the non-member row', async () => {
      const { install, classroom, key } = await setup();
      const carol = await h.createUser('Locked-out learner');
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: carol.id, user_key: key },
      });
      await db.classroom.update({ where: { id: classroom.id }, data: { status: 'LOCKED' } });
      const jar = new Jar();
      await h.signIn(jar, carol.id);
      const own = await h.launch(jar, install, { sub: 'learner-1' });
      expect(own.headers.get('location')).toBe('/lti/notice?reason=class_not_open');
      const rows = await db.auditLog.findMany({
        where: { classroom_id: classroom.id, action: 'ACCESS_DENIED' },
      });
      // No role there: the classroom's per-day non-member row.
      expect(rows.map(r => [r.user_id, r.role, r.count])).toEqual([[carol.id, null, 1]]);
    });

    // MUTATION: record the class_not_open row for whoever is signed in → this fails.
    it('an owner’s Student View into an archived class lands as the owner and records nothing', async () => {
      const { install, classroom } = await setup();
      await db.classroom.update({ where: { id: classroom.id }, data: { is_archived: true } });
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      const view = await h.launch(jar, install, {
        sub: 'test-sub',
        roles: [ROLE('Learner'), TEST_USER],
      });
      expect(view.headers.get('location')).toBe(`/admin/${classroom.slug}/dashboard`);
      // A learner launch of someone else in the owner's browser: refused, and
      // nothing recorded.
      const other = await h.launch(jar, install, { sub: 'learner-1' });
      expect(other.headers.get('location')).toBe('/lti/notice?reason=class_not_open');
      expect(
        await db.auditLog.count({ where: { classroom_id: classroom.id, action: 'ACCESS_DENIED' } })
      ).toBe(0);
    });

    // MUTATION: open an UNPUBLISHED class to any staff launch, or refuse its OWNER's → this fails.
    it('an UNPUBLISHED class opens to its accepted OWNER’s staff launch only', async () => {
      const { install, classroom } = await setup();
      await db.classroom.update({ where: { id: classroom.id }, data: { status: 'UNPUBLISHED' } });
      const claims = await h.claimsFor(install, { sub: 'staff-sub', roles: [ROLE('Instructor')] });
      const as = (userId: string | null) =>
        ltiLaunch.decideLaunch(claims, { userId, confined: false, viewingAs: false });
      expect(await as(owner.id)).toMatchObject({ kind: 'staff', classroomId: classroom.id });

      const teacher = await h.createUser('Unpublished teacher');
      const invitedOwner = await h.createUser('Unpublished second owner');
      await db.classroomMembership.createMany({
        data: [
          {
            classroom_id: classroom.id,
            user_id: teacher.id,
            role: 'TEACHER',
            has_accepted_invite: true,
          },
          {
            classroom_id: classroom.id,
            user_id: invitedOwner.id,
            role: 'OWNER',
            has_accepted_invite: false,
          },
        ],
      });
      // The notice names the classroom (so the refusal is recorded) only for
      // the signed-in browser's own refusal. An owner's own session enters,
      // so a frame shows it in a new tab (`bySession`).
      const closed = {
        kind: 'notice',
        reason: 'class_not_open',
        classroomId: classroom.id,
        bySession: true,
      };
      const closedUnrecorded = { kind: 'notice', reason: 'class_not_open', bySession: true };
      expect(await as(teacher.id)).toEqual(closed);
      expect(await as(invitedOwner.id)).toEqual(closed);
      expect(await as(null)).toEqual(closedUnrecorded);
      // The owner inside a confined session is no owner launch.
      expect(
        await ltiLaunch.decideLaunch(claims, { userId: owner.id, confined: true, viewingAs: false })
      ).toEqual(closedUnrecorded);
    });

    // MUTATION: drop the UNPUBLISHED check from liveConfinedSession → the session stands.
    it('an UNPUBLISHED class refuses the launch and ends a session already open', async () => {
      const { install, key, classroom } = await setup();
      const { jar, userId, session } = await launched(install, key);
      const before = await h.epoch(userId);
      await db.classroom.update({ where: { id: classroom.id }, data: { status: 'UNPUBLISHED' } });
      expect(await confinedRead(jar)).toBeNull();
      await ended(jar, session.id, userId, before);
      const again = await h.launch(new Jar(), install, { sub: 'learner-1' });
      expect(again.headers.get('location')).toBe('/lti/notice?reason=class_not_open');
    });
  });

  it('a staff launch after Student View ends the test student’s session', async () => {
    const { install, link } = await setup();
    const jar = new Jar();
    const view = await h.launch(jar, install, {
      sub: 'test-sub',
      roles: [ROLE('Learner'), TEST_USER],
    });
    expect(view.status).toBe(302);
    const testStudent = (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } }))
      .test_student_id!;
    const session = await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } });
    expect(session.user_id).toBe(testStudent);
    const before = await h.epoch(testStudent);
    const staff = await h.launch(jar, install, { sub: 'staff-sub', roles: [ROLE('Instructor')] });
    expect(staff.headers.get('location')).toMatch(/^\/\?redirect=/);
    await ended(jar, session.id, testStudent, before);
  });

  // MUTATION: refresh a session past its expiry, or one of another link; or
  // keep its token, address or agent → this fails.
  it("a relaunch refreshes only the same learner's live launch session of the same course link", async () => {
    const ctx = await setup('refresher');
    const claims = await h.claimsFor(ctx.install, { sub: 'refresher' });
    const open = async (
      refresh: { id: string; token: string } | null,
      linkId = ctx.link.id,
      from: { ip: string | null; userAgent: string | null } = { ip: null, userAgent: null }
    ) => {
      const opened = await ltiLaunch.openLaunch(claims, {
        linkId,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ...from,
        refreshSessions: refresh ? [refresh] : [],
      });
      if ('refused' in opened) throw new Error(opened.refused);
      return opened;
    };
    const first = await open(null);
    expect(first.refreshed).toBeUndefined();
    const again = await open({ id: first.sessionId!, token: first.token! }, ctx.link.id, {
      ip: '203.0.113.9',
      userAgent: 'Relaunch agent',
    });
    expect(again).toMatchObject({ sessionId: first.sessionId, refreshed: true });
    // The same row under the new token, from the relaunch's address and agent.
    expect(again.token).not.toBe(first.token);
    const row = await db.session.findUniqueOrThrow({ where: { id: first.sessionId! } });
    expect(row).toMatchObject({
      token: again.token,
      ip_address: '203.0.113.9',
      user_agent: 'Relaunch agent',
    });
    expect(await db.session.count({ where: { token: first.token! } })).toBe(0);

    // Named under the token it had before the refresh: not this one; a new
    // session opens and the refreshed one stands.
    // MUTATION: drop the token from the refresh's match → it is refreshed again; this fails.
    const stale = await open({ id: first.sessionId!, token: first.token! });
    expect(stale.refreshed).toBeUndefined();
    expect(stale.sessionId).not.toBe(first.sessionId);
    expect((await db.session.findUniqueOrThrow({ where: { id: first.sessionId! } })).token).toBe(
      again.token
    );

    // Past its expiry: not revived; a new session opens.
    const past = new Date(Date.now() - 1000);
    await db.session.update({ where: { id: first.sessionId! }, data: { expires_at: past } });
    const later = await open({ id: first.sessionId!, token: again.token! });
    expect(later.refreshed).toBeUndefined();
    expect(later.sessionId).not.toBe(first.sessionId);
    expect(
      (await db.session.findUniqueOrThrow({ where: { id: first.sessionId! } })).expires_at
    ).toEqual(past);

    // A session of another course link of the class is not refreshed by this one's launch.
    const otherLink = await h.createLink(ctx.install, ctx.classroom.id, {
      courseKey: 'course-2',
      boundBy: owner.id,
    });
    const otherClaims = await h.claimsFor(ctx.install, { sub: 'refresher', contextId: 'course-2' });
    const elsewhere = await ltiLaunch.openLaunch(otherClaims, {
      linkId: otherLink.id,
      test: false,
      token: randomBytes(24).toString('base64url'),
      ip: null,
      userAgent: null,
      refreshSessions: [{ id: later.sessionId!, token: later.token! }],
    });
    expect(elsewhere).not.toHaveProperty('refreshed');
    expect((elsewhere as { sessionId: string }).sessionId).not.toBe(later.sessionId);
  });

  // MUTATION: mark every launch session, or none, as the whole class's; or
  // keep the mark through a relaunch that names an item, or copy it to a
  // frame copy → this fails.
  it('a launch that names no item opens the whole class; one that names an item, its frame copy and a relaunch naming one do not', async () => {
    const ctx = await setup('wholeclass');
    const open = async (
      custom: Record<string, string>,
      refresh: { id: string; token: string } | null = null
    ) => {
      const claims = await h.claimsFor(ctx.install, { sub: 'wholeclass', custom });
      const opened = await ltiLaunch.openLaunch(claims, {
        linkId: ctx.link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
        refreshSessions: refresh ? [refresh] : [],
      });
      if ('refused' in opened) throw new Error(opened.refused);
      return opened;
    };
    const wholeClass = async (sessionId: string) =>
      (await ltiLaunch.liveConfinedSession(sessionId))?.wholeClass;

    const course = await open({});
    expect(await wholeClass(course.sessionId!)).toBe(true);
    // Each item field names an item, found or not.
    const items: Record<string, string>[] = [
      { page: 'intro' },
      { page_id: randomUUID() },
      { deck: 'week-1' },
      { assignment: 'hw-1' },
      { quiz_id: randomUUID() },
    ];
    for (const custom of items) {
      const item = await open(custom);
      expect(await wholeClass(item.sessionId!)).toBe(false);
    }

    // A relaunch sets the mark again, from what it names.
    const single = await open({ page: 'intro' }, { id: course.sessionId!, token: course.token! });
    expect(single).toMatchObject({ sessionId: course.sessionId, refreshed: true });
    expect(await wholeClass(course.sessionId!)).toBe(false);
    const whole = await open({}, { id: course.sessionId!, token: single.token! });
    expect(whole).toMatchObject({ sessionId: course.sessionId, refreshed: true });
    expect(await wholeClass(course.sessionId!)).toBe(true);

    // A frame copy (a plugin item's frame) is a single item's.
    const copyToken = await ltiLaunch.frameCopyOf(course.sessionId!);
    const copy = await db.session.findUniqueOrThrow({ where: { token: copyToken! } });
    expect(copy.lti_whole_class).toBe(false);
    expect(await wholeClass(copy.id)).toBe(false);

    // A copy left with an older expiry than its source's (made while a
    // relaunch moved the source's) takes the source's again on the next load.
    // MUTATION: hand back the copy as found → its old expiry stands; this fails.
    const stale = new Date(Date.now() + 60_000);
    await db.session.update({ where: { id: copy.id }, data: { expires_at: stale } });
    expect(await ltiLaunch.frameCopyOf(course.sessionId!)).toBe(copyToken);
    const source = await db.session.findUniqueOrThrow({ where: { id: course.sessionId! } });
    const healed = await db.session.findUniqueOrThrow({ where: { id: copy.id } });
    expect(healed.expires_at.getTime()).toBe(source.expires_at.getTime());
    // The frame cookie reads the copy only while its source has not expired.
    // MUTATION: check the copy's own expiry only → this fails.
    const { liveLaunchSession } = await import('../lti/confinedHooks.ts');
    expect(await liveLaunchSession(copyToken)).toMatchObject({ id: copy.id });
    await db.session.update({
      where: { id: source.id },
      data: { expires_at: new Date(Date.now() - 1_000) },
    });
    expect(await liveLaunchSession(copyToken)).toBeNull();
    await db.session.update({ where: { id: source.id }, data: { expires_at: source.expires_at } });

    // A Student View launch (a new test session each time) is marked as any launch is.
    // MUTATION: leave the mark out of a new session's row → this fails.
    const viewAs = async (custom: Record<string, string>) => {
      const claims = await h.claimsFor(ctx.install, {
        sub: 'wholeclass-test',
        roles: [ROLE('Learner'), TEST_USER],
        custom,
      });
      const opened = await ltiLaunch.openLaunch(claims, {
        linkId: ctx.link.id,
        test: true,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
      });
      if ('refused' in opened) throw new Error(opened.refused);
      return opened.sessionId!;
    };
    expect(await wholeClass(await viewAs({}))).toBe(true);
    expect(await wholeClass(await viewAs({ page: 'intro' }))).toBe(false);
  });

  // MUTATION: drop any one of the refresh's exclusions (a frame copy, a link
  // session, an act-as session, one viewed as, a test launch) → its case is
  // refreshed; this fails.
  it('a relaunch never refreshes a frame copy, a link session, an act-as session, one viewed as, or a test launch', async () => {
    const ctx = await setup('excluded');
    const claims = await h.claimsFor(ctx.install, { sub: 'excluded' });
    const open = async (id: string, launch = claims, test = false) => {
      const { token } = await db.session.findUniqueOrThrow({ where: { id } });
      const opened = await ltiLaunch.openLaunch(launch, {
        linkId: ctx.link.id,
        test,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
        refreshSessions: [{ id, token }],
      });
      if ('refused' in opened) throw new Error(opened.refused);
      return opened;
    };
    /** A live launch session of this learner and link, as the launch makes it. */
    const fresh = async () => {
      const opened = await ltiLaunch.openLaunch(claims, {
        linkId: ctx.link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
      });
      if ('refused' in opened) throw new Error(opened.refused);
      return db.session.findUniqueOrThrow({ where: { id: opened.sessionId! } });
    };
    const expectNotRefreshed = async (id: string, launch = claims, test = false) => {
      const opened = await open(id, launch, test);
      expect(opened.refreshed).toBeUndefined();
      expect(opened.sessionId).not.toBe(id);
    };

    // A frame copy: the same learner, class, link and key, copied from a source.
    const source = await fresh();
    const { id: _id, token: _token, ...fields } = source;
    const copy = await db.session.create({
      data: {
        ...fields,
        id: randomBytes(12).toString('hex'),
        token: randomBytes(24).toString('base64url'),
        lti_source_session_id: source.id,
      },
    });
    await expectNotRefreshed(copy.id);

    // A link session, an act-as session and one viewed as.
    for (const data of [
      { lti_link_nonce: 'nonce' },
      { lti_acting_id: 'acting' },
      { impersonatedBy: owner.id },
    ]) {
      const session = await fresh();
      await db.session.update({ where: { id: session.id }, data });
      await expectNotRefreshed(session.id);
    }

    // A test launch: the Student View's session is new each time.
    const testClaims = await h.claimsFor(ctx.install, {
      sub: 'excluded-test',
      roles: [ROLE('Learner'), TEST_USER],
    });
    const viewed = await ltiLaunch.openLaunch(testClaims, {
      linkId: ctx.link.id,
      test: true,
      token: randomBytes(24).toString('base64url'),
      ip: null,
      userAgent: null,
    });
    if ('refused' in viewed) throw new Error(viewed.refused);
    await expectNotRefreshed(viewed.sessionId!, testClaims, true);
    // A test session holds no user key, so the refresh's match on it refuses
    // one already. Given the key, and no acting id, a test launch still opens
    // a new one: test launches are never refreshed.
    // MUTATION: refresh on a test launch → this one is refreshed; this fails.
    const unnamed = await ltiLaunch.openLaunch(testClaims, {
      linkId: ctx.link.id,
      test: true,
      token: randomBytes(24).toString('base64url'),
      ip: null,
      userAgent: null,
    });
    if ('refused' in unnamed) throw new Error(unnamed.refused);
    await db.session.update({
      where: { id: unnamed.sessionId! },
      data: { lti_acting_id: null, lti_user_key: await h.userKey(ctx.p, 'excluded-test') },
    });
    await expectNotRefreshed(unnamed.sessionId!, testClaims, true);
  });

  // MUTATION: drop the token from the refresh's match → both relaunches refresh it; this fails.
  it('of two relaunches at once naming the same session and token, exactly one refreshes it', async () => {
    const ctx = await setup('racer');
    const claims = await h.claimsFor(ctx.install, { sub: 'racer' });
    const relaunch = (refreshSessions: { id: string; token: string }[]) =>
      ltiLaunch.openLaunch(claims, {
        linkId: ctx.link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
        refreshSessions,
      });
    const first = await relaunch([]);
    if ('refused' in first) throw new Error(first.refused);
    const named = [{ id: first.sessionId!, token: first.token! }];
    const both = await Promise.all([relaunch(named), relaunch(named)]);
    const opened = both.map(o => {
      if ('refused' in o) throw new Error(o.refused);
      return o;
    });
    expect(opened.filter(o => o.refreshed)).toHaveLength(1);
    const fresh = opened.find(o => !o.refreshed)!;
    expect(fresh.sessionId).not.toBe(first.sessionId);
    const row = await db.session.findUniqueOrThrow({ where: { id: first.sessionId! } });
    expect(row.token).toBe(opened.find(o => o.refreshed)!.token);
  });

  // MUTATION: refresh only the first session named → the learner's own, named second, is not; this fails.
  it("a relaunch refreshes the learner's own session among those the jar names, wherever it sits", async () => {
    const ctx = await setup('chooser');
    const claims = await h.claimsFor(ctx.install, { sub: 'chooser' });
    const otherClaims = await h.claimsFor(ctx.install, { sub: 'chooser-other' });
    const launch = async (
      as: typeof claims,
      refreshSessions: { id: string; token: string }[] = []
    ) => {
      const opened = await ltiLaunch.openLaunch(as, {
        linkId: ctx.link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
        refreshSessions,
      });
      if ('refused' in opened) throw new Error(opened.refused);
      return opened;
    };
    await db.ltiInstall.update({
      where: { id: ctx.install.id },
      data: { prerollout_user_keys: { push: await h.userKey(ctx.p, 'chooser-other') } },
    });
    const theirs = await launch(otherClaims);
    const mine = await launch(claims);
    const again = await launch(claims, [
      { id: theirs.sessionId!, token: theirs.token! },
      { id: mine.sessionId!, token: mine.token! },
    ]);
    expect(again).toMatchObject({ sessionId: mine.sessionId, refreshed: true });
  });

  describe('a launch racing a switch-off', () => {
    /** Advisory lock waits on one key's lock, and row lock waits of statements like `pattern`. */
    const waitingOnKey = async (classroomId: string, userKey: string) => {
      const lock = `lti-classroom-key:${classroomId}:${userKey}`;
      const rows = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND objid::bigint = (hashtext(${lock})::bigint & 4294967295)`;
      return Number(rows[0]!.n) > 0;
    };
    const waitingStatement = async (pattern: string) => {
      const rows = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query ILIKE ${pattern}`;
      return Number(rows[0]!.n) > 0;
    };

    /**
     * Holds the real enrolment of a new learner at its key lock (it holds the
     * link, install and platform FOR SHARE by then), runs `switchOff`, which
     * must wait on those rows, then lets the enrolment finish.
     */
    async function race(
      switchOff: (ctx: Awaited<ReturnType<typeof setup>>) => Promise<unknown>,
      statement: string
    ) {
      const ctx = await setup('racer');
      const held = deferred();
      const release = deferred();
      const holder = db.$transaction(
        async tx => {
          await lockClassroomUserKey(tx, ctx.classroom.id, ctx.key);
          held.resolve();
          await release.promise;
        },
        { timeout: 15_000 }
      );
      await held.promise;
      const claims = await h.claimsFor(ctx.install, { sub: 'racer' });
      const opening = ltiLaunch.openLaunch(claims, {
        linkId: ctx.link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
      });
      await until(() => waitingOnKey(ctx.classroom.id, ctx.key));
      const switching = switchOff(ctx);
      await until(() => waitingStatement(statement));
      release.resolve();
      await holder;
      const opened = await opening;
      const result = await switching;
      return { ctx, opened, result };
    }

    it.each([
      [
        'its course link switched off',
        (c: Awaited<ReturnType<typeof setup>>) => lti.setCourseLinkDisabled(c.link.id, true),
        '%UPDATE%lti_course_links%',
      ],
      [
        'its install switched off',
        (c: Awaited<ReturnType<typeof setup>>) => lti.setInstallDisabled(c.install.id, true),
        '%UPDATE%lti_installs%',
      ],
      [
        'its platform switched off',
        (c: Awaited<ReturnType<typeof setup>>) => lti.setPlatformDisabled(c.p.id, true),
        '%UPDATE%lti_platforms%',
      ],
    ] as const)(
      'a session opened while %s waits is ended with the others',
      async (_label, switchOff, statement) => {
        const { opened } = await race(switchOff, statement);
        if ('refused' in opened) throw new Error(`refused: ${opened.refused}`);
        expect(await db.session.findUnique({ where: { id: opened.sessionId! } })).toBeNull();
        expect(await h.epoch(opened.userId)).toBeGreaterThan(0);
      }
    );

    it('a session opened while an unbind waits is ended by it, and counted', async () => {
      const { opened, result } = await race(
        c => lti.unbindCourseLink({ linkId: c.link.id, classroomId: c.classroom.id, actor: null }),
        '%lti_course_links%'
      );
      if ('refused' in opened) throw new Error(`refused: ${opened.refused}`);
      expect(await db.session.findUnique({ where: { id: opened.sessionId! } })).toBeNull();
      expect(await h.epoch(opened.userId)).toBeGreaterThan(0);
      expect((result as { endedSessions: number }).endedSessions).toBe(1);
    });

    it('a launch and a platform edit at once lock platform, install, link in that order: both finish', async () => {
      const ctx = await setup('order');
      const lockWaits = async () => {
        const rows = await db.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query ILIKE '%lti_%'`;
        return Number(rows[0]!.n);
      };
      // Another transaction holds the install row, so the launch stops there
      // with whatever it has locked by then; the edit then starts.
      const held = deferred();
      const release = deferred();
      const holder = db.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM lti_installs WHERE id = ${ctx.install.id} FOR UPDATE`;
          held.resolve();
          await release.promise;
        },
        { timeout: 15_000 }
      );
      await held.promise;
      const claims = await h.claimsFor(ctx.install, { sub: 'order' });
      const opening = ltiLaunch.openLaunch(claims, {
        linkId: ctx.link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
      });
      await until(async () => (await lockWaits()) >= 1);
      const row = await db.ltiPlatform.findUniqueOrThrow({ where: { id: ctx.p.id } });
      const editing = lti.updatePlatform(
        row.id,
        {
          name: `${row.name} renamed`,
          issuer: row.issuer,
          auth_url: row.auth_url,
          keys_url: row.keys_url,
          token_url: row.token_url,
          api_origin: row.api_origin,
          multi_tenant: row.multi_tenant,
          kind: row.kind,
        },
        { probeKeys: async () => {} }
      );
      await until(async () => (await lockWaits()) >= 2);
      release.resolve();
      await holder;
      const [opened, edited] = await Promise.allSettled([opening, editing]);
      // A deadlock would reject one of them (Postgres aborts one side).
      expect(opened).toMatchObject({ status: 'fulfilled' });
      expect(edited).toMatchObject({ status: 'fulfilled' });
      const session = (opened as PromiseFulfilledResult<Awaited<typeof opening>>).value;
      if ('refused' in session) throw new Error(`refused: ${session.refused}`);
      expect(session.sessionId).not.toBeNull();
      expect(await db.session.findUnique({ where: { id: session.sessionId! } })).not.toBeNull();
    });

    // MUTATION: drop the stamp check from enrolOnce → the session opens.
    it('a launch verified before a platform edit opens nothing after it', async () => {
      const ctx = await setup('stale');
      const claims = await h.claimsFor(ctx.install, { sub: 'stale' });
      const row = await db.ltiPlatform.findUniqueOrThrow({ where: { id: ctx.p.id } });
      await lti.updatePlatform(
        row.id,
        {
          name: row.name,
          issuer: row.issuer,
          auth_url: row.auth_url,
          keys_url: `${row.keys_url}?rotated=1`,
          token_url: row.token_url,
          api_origin: row.api_origin,
          multi_tenant: row.multi_tenant,
          kind: row.kind,
        },
        { probeKeys: async () => {} }
      );
      // Approved again, with its replay check: only the stamp refuses it.
      await db.ltiInstall.update({
        where: { id: ctx.install.id },
        data: { approved_at: new Date() },
      });
      await db.ltiPlatform.update({
        where: { id: ctx.p.id },
        data: { replay_checked_at: new Date() },
      });
      const opened = await ltiLaunch.openLaunch(claims, {
        linkId: ctx.link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
      });
      expect(opened).toEqual({ refused: 'expired' });
      expect(await h.userOfKey(ctx.key)).toBeNull();
      // Verified again, under the platform as it now stands, it opens.
      const fresh = await h.claimsFor(ctx.install, { sub: 'stale' });
      const again = await ltiLaunch.openLaunch(fresh, {
        linkId: ctx.link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
      });
      expect(again).toHaveProperty('sessionId');
    });

    it('a launch arriving while a switch-off holds the install is refused and makes nothing', async () => {
      const ctx = await setup('late');
      const held = deferred();
      const release = deferred();
      const switching = db.$transaction(
        async tx => {
          await tx.ltiInstall.update({
            where: { id: ctx.install.id },
            data: { disabled_at: new Date() },
          });
          held.resolve();
          await release.promise;
        },
        { timeout: 15_000 }
      );
      await held.promise;
      const claims = await h.claimsFor(ctx.install, { sub: 'late' });
      const opening = ltiLaunch.openLaunch(claims, {
        linkId: ctx.link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
      });
      await until(() => waitingStatement('%FOR SHARE%'));
      release.resolve();
      await switching;
      await expect(opening).resolves.toEqual({ refused: 'not_set_up' });
      expect(await h.userOfKey(ctx.key)).toBeNull();
      expect(await db.session.count({ where: { lti_course_link_id: ctx.link.id } })).toBe(0);
    });
  });
});

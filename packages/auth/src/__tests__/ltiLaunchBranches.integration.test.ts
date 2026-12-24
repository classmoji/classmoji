/**
 * Where a verified launch leads (`/api/auth/lti/continue` and the services
 * behind it), on a real database against fake platforms:
 *  - branch order: a switched-off platform or install stores no proof or
 *    bind and makes no pending link;
 *  - two owners registering one install (one proof wins, also at once); a
 *    principal instructor before an enabled install is proven gets a notice
 *    a registrant's session could change;
 *  - two deployments of one course binding two classrooms (refused);
 *  - the bind's mode rules as far as LMS-only links go;
 *  - pairings: a classroom pairing opens its user; one user with two LMS
 *    identities in a classroom is refused;
 *  - blocked learners, by key and by user, and a launch racing a removal;
 *  - a Coursera learner sees only the item, "Continue as B?" or an error;
 *  - Canvas: act-as and field-absent launches refused, Student View opening
 *    only the test student with the acting id on its rows;
 *  - every learner of an approved course gets in; a course link or install
 *    waiting for approval, turned off or rejected lets no one in and makes nothing;
 *  - a learner's or test student's launch replaces another learner's launch
 *    session without asking; someone else's full session is asked first,
 *    also when it is sent beside a launch session, and continuing ends both.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiLaunchBranches.integration.test.ts
 */

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BindState } from '@classmoji/services/lti-launch';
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
  type FakePlatform,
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

describe.skipIf(!RUN)('LTI launch branches (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, launch: ltiLaunch, lti } = await h.m();
  const { lockClassroomUser } = await import('@classmoji/services/lti-locks');
  const ltiBlock = await import('@classmoji/services/lti-block');

  let owner: { id: string };
  afterAll(() => h.cleanup());
  beforeAll(async () => {
    owner = await h.createUser('Branch owner');
  });

  const where = (response: Response) => response.headers.get('location') ?? '';
  const stateOf = (location: string) => new URL(location, WEBAPP).searchParams.get('state')!;
  const instructor = [ROLE('Instructor')];

  /** A launch through the handlers that stores a ticket; answers the continue path. */
  async function ticketFor(
    jar: Jar,
    install: FakeInstall,
    options: Parameters<typeof h.idToken>[2]
  ) {
    const { state, nonce } = await h.login(jar, install);
    const response = await h.post(jar, state, await h.idToken(install, nonce, options));
    const location = where(response);
    expect(location).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);
    return location;
  }

  describe('branch order: switched off stores nothing', () => {
    const switches = [
      ['the platform switched off', 'platform', { disabled_at: new Date() }],
      ['the install switched off', 'install', { disabled_at: new Date() }],
    ] as const;

    it.each(switches)('a proof launch with %s proves nothing', async (_label, row, change) => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id, proven: false });
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      const path = await ticketFor(jar, i, { roles: instructor });
      // Switched off between the launch and the continue step.
      if (row === 'platform') await db.ltiPlatform.update({ where: { id: p.id }, data: change });
      else await db.ltiInstall.update({ where: { id: i.id }, data: change });
      expect(where(await h.follow(jar, path))).toBe('/lti/notice?reason=not_set_up');
      const after = await db.ltiInstall.findUniqueOrThrow({ where: { id: i.id } });
      expect(after.proven_at).toBeNull();
      expect(after.proof_launch).toBeNull();
    });

    it.each(switches)('a bind with %s makes no pending link', async (_label, row, change) => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const classroom = await h.createClassroom(owner.id, { mode: null });
      const jar = new Jar();
      await h.signIn(jar, owner.id);

      // Switched off before the continue step: no bind screen.
      const path = await ticketFor(jar, i, { roles: instructor, contextId: 'bind-course' });
      const apply = async () => {
        if (row === 'platform') await db.ltiPlatform.update({ where: { id: p.id }, data: change });
        else await db.ltiInstall.update({ where: { id: i.id }, data: change });
      };
      const restore = async () => {
        if (row === 'platform') {
          await db.ltiPlatform.update({
            where: { id: p.id },
            data: { disabled_at: null },
          });
        } else {
          await db.ltiInstall.update({ where: { id: i.id }, data: { disabled_at: null } });
        }
      };
      await apply();
      expect(where(await h.follow(jar, path))).toBe('/lti/notice?reason=not_set_up');
      await restore();

      // Switched off after the screen: its post binds nothing.
      const screen = await h.launch(jar, i, { roles: instructor, contextId: 'bind-course' });
      expect(where(screen)).toMatch(/^\/lti\/bind\?state=/);
      await apply();
      const posted = await h.postJson(jar, '/lti/bind', {
        state: stateOf(where(screen)),
        classroomId: classroom.id,
        mode: 'lms_only',
      });
      expect(await posted.json()).toEqual({ refused: 'not_set_up' });
      expect(await db.ltiCourseLink.count({ where: { platform_id: p.id } })).toBe(0);

      // Switched back on. A platform switch is an edit of the platform (its
      // stamp moves), so a screen verified before it binds nothing and a new
      // launch's does; an install switch leaves the same screen able to bind.
      await restore();
      let bindScreen = screen;
      if (row === 'platform') {
        const stale = await h.postJson(jar, '/lti/bind', {
          state: stateOf(where(screen)),
          classroomId: classroom.id,
          mode: 'lms_only',
        });
        expect(await stale.json()).toEqual({ refused: 'expired' });
        expect(await db.ltiCourseLink.count({ where: { platform_id: p.id } })).toBe(0);
        bindScreen = await h.launch(jar, i, { roles: instructor, contextId: 'bind-course' });
      }
      const again = await h.postJson(jar, '/lti/bind', {
        state: stateOf(where(bindScreen)),
        classroomId: classroom.id,
        mode: 'lms_only',
      });
      expect(await again.json()).toEqual({ ok: true });
      const link = await db.ltiCourseLink.findFirstOrThrow({ where: { platform_id: p.id } });
      expect(link).toMatchObject({ approved_at: null, learner_accounts: 'lms_only' });
      expect(link.bind_launch).toMatchObject({ roles: ['Instructor'] });
      expect(JSON.stringify(link.bind_launch)).not.toContain('@');
    });
  });

  describe('the bind and registration', () => {
    it('an owner with no confirmed address or no name binds nothing, and records nothing', async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const prof = await h.createUser('Prof Setup');
      const classroom = await h.createClassroom(prof.id, { mode: null });
      const jar = new Jar();
      await h.signIn(jar, prof.id);
      const screen = await h.launch(jar, i, { roles: instructor, contextId: 'setup-course' });
      const bind = async () =>
        (
          await h.postJson(jar, '/lti/bind', {
            state: stateOf(where(screen)),
            classroomId: classroom.id,
            mode: 'lms_only',
          })
        ).json();
      for (const data of [{ emailVerified: false }, { emailVerified: true, name: ' ' }]) {
        await db.user.update({ where: { id: prof.id }, data });
        expect(await bind()).toEqual({ refused: 'unconfirmed' });
      }
      expect(await db.ltiCourseLink.count({ where: { platform_id: p.id } })).toBe(0);
      expect(
        await db.auditLog.count({ where: { user_id: prof.id, action: 'ACCESS_DENIED' } })
      ).toBe(0);
      // Set up, with no git account: the same screen links the course.
      await db.user.update({ where: { id: prof.id }, data: { name: 'Prof Setup' } });
      expect(await bind()).toEqual({ ok: true });
    });
  });

  describe('what a pending link holds', () => {
    /** Launches the course as its owner (`userId`) and binds it to `classroomId`. */
    async function bind(
      install: FakeInstall,
      classroomId: string,
      options: Parameters<typeof h.idToken>[2],
      userId = owner.id
    ) {
      const jar = new Jar();
      await h.signIn(jar, userId);
      const screen = await h.launch(jar, install, { roles: instructor, ...options });
      expect(where(screen)).toMatch(/^\/lti\/bind\?state=/);
      const posted = await h.postJson(jar, '/lti/bind', {
        state: stateOf(where(screen)),
        classroomId,
        mode: 'lms_only',
      });
      expect(await posted.json()).toEqual({ ok: true });
    }
    const linksOf = (classroomId: string) =>
      db.ltiCourseLink.findMany({ where: { classroom_id: classroomId } });

    it("the launch's grade and roster addresses, only where Classmoji would call them", async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const own = await h.createClassroom(owner.id, { mode: null });
      await bind(i, own.id, {
        contextId: 'endpoints-own',
        ags: { lineitems: `${p.issuer}/api/lti/courses/1/line_items` },
        nrps: `${p.issuer}/api/lti/courses/1/names_and_roles`,
      });
      expect(await linksOf(own.id)).toMatchObject([
        {
          ags_lineitems_url: `${p.issuer}/api/lti/courses/1/line_items`,
          nrps_memberships_url: `${p.issuer}/api/lti/courses/1/names_and_roles`,
        },
      ]);

      const other = await h.createClassroom(owner.id, { mode: null });
      await bind(i, other.id, {
        contextId: 'endpoints-other',
        ags: { lineitems: 'https://elsewhere.example/line_items' },
        nrps: 'https://elsewhere.example/names_and_roles',
      });
      expect(await linksOf(other.id)).toMatchObject([
        { ags_lineitems_url: null, nrps_memberships_url: null },
      ]);
    });

    it('says a waiting course waits: a signed-out instructor that it waits for approval, a learner that it is not open; its owner chooses again', async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const room = await h.createClassroom(owner.id, { mode: null });
      const course = { contextId: 'waiting-course' };
      await bind(i, room.id, course);
      const as = async (userId: string | null, roles: string[], over = {}) => {
        const jar = new Jar();
        if (userId) await h.signIn(jar, userId);
        return where(await h.launch(jar, i, { ...course, roles, ...over }));
      };
      expect(await as(owner.id, instructor)).toMatch(/^\/lti\/bind\?state=/);
      const teacher = await h.createUser('Waiting teacher');
      await db.classroomMembership.create({
        data: {
          classroom_id: room.id,
          user_id: teacher.id,
          role: 'TEACHER',
          has_accepted_invite: true,
        },
      });
      expect(await as(teacher.id, instructor)).toBe('/lti/notice?reason=bind_waiting');
      expect(await as(null, instructor)).toBe('/lti/notice?reason=bind_waiting');
      expect(await as(null, [ROLE('Learner')])).toBe('/lti/notice?reason=class_not_open');
      // Another course, or the owner of another class, is not that link's.
      expect(await as(null, instructor, { contextId: 'other-course' })).toBe(
        '/lti/notice?reason=not_set_up'
      );
      expect(await as(null, [ROLE('Learner')], { contextId: 'other-course' })).toBe(
        '/lti/notice?reason=not_set_up'
      );
      const rival = await h.createUser('Rival owner');
      await h.createClassroom(rival.id, { mode: null });
      expect(await as(rival.id, instructor)).toMatch(/^\/lti\/bind\?state=/);
    });

    it("an owner's other class takes the waiting link's place; another owner's request stays", async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const [wrong, right] = [
        await h.createClassroom(owner.id, { mode: null }),
        await h.createClassroom(owner.id, { mode: null }),
      ];
      const rival = await h.createUser('Other owner');
      const theirs = await h.createClassroom(rival.id, { mode: null });
      const course = { contextId: 'wrong-class' };
      await bind(i, theirs.id, course, rival.id);
      await bind(i, wrong.id, course);
      const elsewhere = { contextId: 'another-course' };
      await bind(i, wrong.id, elsewhere);
      const before = await linksOf(wrong.id);
      expect(before).toHaveLength(2);

      await bind(i, right.id, course);
      expect(await linksOf(right.id)).toHaveLength(1);
      expect(await linksOf(theirs.id)).toHaveLength(1);
      const left = await linksOf(wrong.id);
      expect(left).toHaveLength(1);
      expect(left[0]!.course_key).not.toBe((await linksOf(right.id))[0]!.course_key);
      const gone = before.find(l => l.id !== left[0]!.id)!;
      expect(
        await db.auditLog.findMany({
          where: { resource_id: gone.id, action: 'DELETE' },
          select: { classroom_id: true, user_id: true, data: true },
        })
      ).toEqual([
        {
          classroom_id: wrong.id,
          user_id: owner.id,
          data: expect.objectContaining({ tool: 'lti:bind', kind: 'course_link' }),
        },
      ]);
    });

    it('linked again through another install, a waiting link moves to it; an approved one stays', async () => {
      const p = await h.createPlatform();
      const first = await h.createInstall(p, { registeredBy: owner.id });
      const second = await h.createInstall(p, { registeredBy: owner.id });
      const room = await h.createClassroom(owner.id, { mode: null });
      const course = { contextId: 'rebind-course' };
      await bind(first, room.id, { ...course, name: 'First Teacher' });
      const [before] = await linksOf(room.id);
      expect(before!.install_id).toBe(first.id);

      await bind(second, room.id, {
        ...course,
        name: 'Second Teacher',
        ags: { lineitems: `${p.issuer}/api/lti/courses/2/line_items` },
      });
      const after = await linksOf(room.id);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        id: before!.id,
        install_id: second.id,
        approved_at: null,
        ags_lineitems_url: `${p.issuer}/api/lti/courses/2/line_items`,
      });
      expect(after[0]!.bind_launch).not.toEqual(before!.bind_launch);
      expect(
        await db.auditLog.findMany({
          where: { resource_id: before!.id, action: 'UPDATE' },
          select: { user_id: true, data: true },
        })
      ).toEqual([
        {
          user_id: owner.id,
          data: expect.objectContaining({
            tool: 'lti:bind',
            kind: 'course_link',
            install_id: second.id,
          }),
        },
      ]);

      // Approved: a launch through the first install binds and moves nothing.
      await db.ltiCourseLink.update({
        where: { id: before!.id },
        data: { approved_at: new Date() },
      });
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      expect(where(await h.launch(jar, first, { roles: instructor, ...course }))).toMatch(
        /^\/lti\/notice/
      );
      expect((await linksOf(room.id))[0]!.install_id).toBe(second.id);
    });
  });

  describe("a Canvas install's registered address", () => {
    const hosted = () =>
      h.createPlatform({
        kind: 'canvas',
        multiTenant: true,
        apiOrigin: 'https://*.instructure.com',
      });

    /** An OWNER's Canvas install registered with `canvasHost`, as Settings → LTI does it. */
    async function registered(platform: FakePlatform, canvasHost: string) {
      const owner = await h.createUser('Canvas owner');
      const classroom = await h.createClassroom(owner.id);
      const { install } = await lti.registerInstall(
        {
          platformId: platform.id,
          clientId: `client-${randomBytes(3).toString('hex')}`,
          deploymentId: `dep-${randomBytes(3).toString('hex')}`,
          canvasHost,
          userId: owner.id,
          ip: null,
        },
        { actor: null, classroomId: classroom.id }
      );
      const fake: FakeInstall = {
        id: install.id,
        platform,
        clientId: install.client_id,
        deploymentId: install.deployment_id,
        tenant: null,
      };
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      return { owner, install: fake, jar };
    }

    it('a school on its own address proves from it, and its LMS services are called there', async () => {
      const platform = await hosted();
      const { install, jar } = await registered(platform, 'Canvas.School.example/');
      expect(await h.initiationOrigin(install)).toBe('https://canvas.school.example');
      const proof = await h.launch(jar, install, {
        roles: instructor,
        returnUrl: 'https://canvas.school.example/courses/1/external_content',
      });
      expect(where(proof)).toBe('/lti/notice?reason=proven');
      const row = await db.ltiInstall.findUniqueOrThrow({ where: { id: install.id } });
      expect(row).toMatchObject({
        canvas_host: 'canvas.school.example',
        tenant: 'canvas.school.example',
        api_origin: 'https://canvas.school.example',
      });
      // Grade sync and the roster go to that address, or to a host the
      // platform's pattern covers (Canvas's primary domain for the school).
      const platformRow = await db.ltiPlatform.findUniqueOrThrow({ where: { id: platform.id } });
      const callOrigin = (url: string) => ltiLaunch.lmsCallOrigin(url, row, platformRow);
      expect(callOrigin('https://canvas.school.example/api/lti/courses/1/line_items')).toBe(
        'https://canvas.school.example'
      );
      expect(callOrigin('https://school.instructure.com/api/lti/courses/1/line_items')).toBe(
        'https://school.instructure.com'
      );
      expect(callOrigin('https://elsewhere.example/api/lti/courses/1/line_items')).toBeNull();
      expect(callOrigin('http://school.instructure.com/api/lti/courses/1/line_items')).toBeNull();
    });

    it('a school on an instructure.com address proves as before', async () => {
      const platform = await hosted();
      const { install, jar } = await registered(platform, 'school.instructure.com');
      const proof = await h.launch(jar, install, { roles: instructor });
      expect(where(proof)).toBe('/lti/notice?reason=proven');
      const row = await db.ltiInstall.findUniqueOrThrow({ where: { id: install.id } });
      expect(row).toMatchObject({
        tenant: 'school.instructure.com',
        api_origin: 'https://school.instructure.com',
      });
    });

    it('a proof launch whose signed return URL names another host proves nothing', async () => {
      const platform = await hosted();
      const { install, jar } = await registered(platform, 'canvas.school.example');
      const proof = await h.launch(jar, install, {
        roles: instructor,
        returnUrl: 'https://other.instructure.com/courses/1/external_content',
      });
      expect(where(proof)).toBe('/lti/notice?reason=wrong_address');
      const row = await db.ltiInstall.findUniqueOrThrow({ where: { id: install.id } });
      expect(row).toMatchObject({ proven_at: null, api_origin: null, tenant: null });
    });

    it('a pending Canvas install registered with no address proves nothing', async () => {
      const platform = await hosted();
      const owner = await h.createUser('Older owner');
      // The client's proven install lets the login through from its pinned tenant.
      const pinned = await h.createInstall(platform, {
        registeredBy: owner.id,
        tenant: 'school.instructure.com',
      });
      const older = await h.createInstall(platform, {
        registeredBy: owner.id,
        clientId: pinned.clientId,
        proven: false,
        canvasHost: null,
      });
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      const { state, nonce } = await h.login(
        jar,
        older,
        {},
        { origin: 'https://school.instructure.com' }
      );
      const launched = await h.post(
        jar,
        state,
        await h.idToken(older, nonce, { roles: instructor })
      );
      const proof = await h.follow(jar, launched.headers.get('location')!);
      expect(where(proof)).toBe('/lti/notice?reason=register_again');
      const row = await db.ltiInstall.findUniqueOrThrow({ where: { id: older.id } });
      expect(row.proven_at).toBeNull();
    });
  });

  describe('two owners registering one install', () => {
    it('the first proof wins and deletes the other registration; the other owner then proves nothing', async () => {
      const p = await h.createPlatform();
      const a = await h.createUser('Owner A');
      const b = await h.createUser('Owner B');
      const classroomA = await h.createClassroom(a.id);
      const classroomB = await h.createClassroom(b.id);
      const input = {
        platformId: p.id,
        clientId: 'shared-client',
        deploymentId: 'shared-dep',
        ip: null,
      };
      const regA = await lti.registerInstall(
        { ...input, userId: a.id },
        { actor: null, classroomId: classroomA.id }
      );
      const regB = await lti.registerInstall(
        { ...input, userId: b.id },
        { actor: null, classroomId: classroomB.id }
      );
      expect(regA.install.id).not.toBe(regB.install.id);
      const install: FakeInstall = {
        id: regB.install.id,
        platform: p,
        clientId: 'shared-client',
        deploymentId: 'shared-dep',
        tenant: null,
      };

      const jarB = new Jar();
      await h.signIn(jarB, b.id);
      expect(where(await h.launch(jarB, install, { roles: instructor }))).toBe(
        '/lti/notice?reason=proven'
      );
      expect(await db.ltiInstall.findUnique({ where: { id: regA.install.id } })).toBeNull();
      const proven = await db.ltiInstall.findUniqueOrThrow({ where: { id: regB.install.id } });
      expect(proven.proven_at).not.toBeNull();
      const row = await db.platformAuditLog.findFirst({
        where: { action: 'lti.install.prove', target_id: regB.install.id },
      });
      expect(row).toMatchObject({ actor_id: b.id, data: { removed_pending: 1 } });

      // A's proof launch now finds a proven install awaiting approval: nothing,
      // from its login on.
      const jarA = new Jar();
      await h.signIn(jarA, a.id);
      expect(where((await h.login(jarA, install)).response)).toBe('/lti/notice?reason=not_set_up');
      const claims = await h.claimsFor(install, { roles: instructor });
      expect(
        await ltiLaunch.decideLaunch(claims, { userId: a.id, confined: false, viewingAs: false })
      ).toEqual({ kind: 'notice', reason: 'not_set_up' });
      // A TA, or someone not signed in, never proves one.
      const p2 = await h.createPlatform();
      const pending = await h.createInstall(p2, { registeredBy: a.id, proven: false });
      const ta = await h.launch(jarA, pending, {
        roles: [
          ROLE('Instructor'),
          'http://purl.imsglobal.org/vocab/lis/v2/membership/Instructor#TeachingAssistant',
        ],
      });
      expect(where(ta)).toBe('/lti/notice?reason=not_set_up');
      expect(where(await h.launch(new Jar(), pending, { roles: instructor }))).toBe(
        '/lti/notice?reason=not_set_up'
      );
      expect(
        (await db.ltiInstall.findUniqueOrThrow({ where: { id: pending.id } })).proven_at
      ).toBeNull();
    });

    it('the continue step logs a notice that refuses by its code, and a proof that succeeds as none', async () => {
      const p = await h.createPlatform();
      const a = await h.createUser('Logged registrant');
      const pending = await h.createInstall(p, { registeredBy: a.id, proven: false });
      const jar = new Jar();
      await h.signIn(jar, a.id);
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const refusals = () =>
        info.mock.calls.map(call => call.join(' ')).filter(line => line.includes('launch refused'));
      try {
        // Signed out: the launch is verified, and the continue step refuses it.
        const refused = await h.launch(new Jar(), pending, { roles: instructor });
        expect(where(refused)).toBe('/lti/notice?reason=not_set_up');
        expect(refusals()).toEqual(['[lti] launch refused: not_set_up']);

        info.mockClear();
        const proven = await h.launch(jar, pending, { roles: instructor });
        expect(where(proven)).toBe('/lti/notice?reason=proven');
        expect(refusals()).toEqual([]);
      } finally {
        info.mockRestore();
      }
    });

    // MUTATION: drop the registrant mark from the not-proven notice → the frame
    // would show a notice a registrant's own session could change; this fails.
    it('a principal instructor before an enabled install is proven gets a notice their session could change', async () => {
      const p = await h.createPlatform();
      const a = await h.createUser('Registrant');
      const pending = await h.createInstall(p, { registeredBy: a.id, proven: false });
      const signedOut = { userId: null, confined: false, viewingAs: false };
      const asInstructor = await h.claimsFor(pending, { roles: instructor });
      expect(await ltiLaunch.decideLaunch(asInstructor, signedOut)).toEqual({
        kind: 'notice',
        reason: 'not_set_up',
        bySession: true,
      });
      // A learner, or an install switched off, gets the notice no session changes.
      expect(await ltiLaunch.decideLaunch(await h.claimsFor(pending, {}), signedOut)).toEqual({
        kind: 'notice',
        reason: 'not_set_up',
      });
      await db.ltiInstall.update({ where: { id: pending.id }, data: { disabled_at: new Date() } });
      expect(await ltiLaunch.decideLaunch(asInstructor, signedOut)).toEqual({
        kind: 'notice',
        reason: 'not_set_up',
      });
    });

    it('two proofs at once: exactly one wins, the other proves nothing and nothing fails', async () => {
      const p = await h.createPlatform();
      const a = await h.createUser('Racer A');
      const b = await h.createUser('Racer B');
      const shared = { clientId: 'race-client', deploymentId: 'race-dep' };
      const ia = await h.createInstall(p, { registeredBy: a.id, proven: false, ...shared });
      const ib = await h.createInstall(p, { registeredBy: b.id, proven: false, ...shared });
      const claims = await h.claimsFor(ia, { roles: instructor });
      const results = await Promise.allSettled([
        ltiLaunch.decideLaunch(claims, { userId: a.id, confined: false, viewingAs: false }),
        ltiLaunch.decideLaunch(claims, { userId: b.id, confined: false, viewingAs: false }),
      ]);
      expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
      const reasons = results.map(
        r => (r as PromiseFulfilledResult<{ reason?: string }>).value.reason
      );
      expect(reasons.sort()).toEqual(['not_set_up', 'proven']);
      const left = await db.ltiInstall.findMany({ where: { id: { in: [ia.id, ib.id] } } });
      expect(left).toHaveLength(1);
      expect(left[0]!.proven_at).not.toBeNull();
    });

    it('a proof launch during a platform edit waits for it and proves nothing; verified again it pins the edited token URL', async () => {
      const p = await h.createPlatform();
      const a = await h.createUser('Edit racer');
      const i = await h.createInstall(p, { registeredBy: a.id, proven: false });
      const claims = await h.claimsFor(i, { roles: instructor });
      const editedTokenUrl = `${p.issuer}/edited-token`;
      const holding = deferred();
      const release = deferred();
      const edit = db.$transaction(
        async tx => {
          await tx.$executeRaw`
            UPDATE lti_platforms SET token_url = ${editedTokenUrl}, updated_at = now()
            WHERE id = ${p.id}`;
          holding.resolve();
          await release.promise;
        },
        { timeout: 15_000 }
      );
      await holding.promise;
      const proof = ltiLaunch.decideLaunch(claims, {
        userId: a.id,
        confined: false,
        viewingAs: false,
      });
      // The proof waits on the platform row the edit holds.
      await until(async () => {
        const [row] = await db.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return (row?.n ?? 0n) > 0n;
      });
      release.resolve();
      await edit;
      // Verified before the edit: its stamp is the old one.
      expect(await proof).toEqual({ kind: 'notice', reason: 'expired', bySession: true });
      expect((await db.ltiInstall.findUniqueOrThrow({ where: { id: i.id } })).proven_at).toBeNull();
      const again = await ltiLaunch.decideLaunch(await h.claimsFor(i, { roles: instructor }), {
        userId: a.id,
        confined: false,
        viewingAs: false,
      });
      expect(again).toEqual({ kind: 'notice', reason: 'proven', bySession: true });
      const proven = await db.ltiInstall.findUniqueOrThrow({ where: { id: i.id } });
      expect(proven.token_url).toBe(editedTokenUrl);
    });
  });

  describe('a launch verified before a platform edit', () => {
    // MUTATION: drop the stamp check from proveInstall → the install is proven.
    it('proves nothing after the edit; verified again it proves', async () => {
      const p = await h.createPlatform();
      const a = await h.createUser('Stale prover');
      const i = await h.createInstall(p, { registeredBy: a.id, proven: false });
      const stale = await h.claimsFor(i, { roles: instructor });
      const row = await db.ltiPlatform.findUniqueOrThrow({ where: { id: p.id } });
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
      const viewer = { userId: a.id, confined: false, viewingAs: false };
      expect(await ltiLaunch.decideLaunch(stale, viewer)).toEqual({
        kind: 'notice',
        reason: 'expired',
        bySession: true,
      });
      expect((await db.ltiInstall.findUniqueOrThrow({ where: { id: i.id } })).proven_at).toBeNull();
      expect(
        await db.platformAuditLog.count({
          where: { action: 'lti.install.prove', target_id: i.id },
        })
      ).toBe(0);
      const fresh = await h.claimsFor(i, { roles: instructor });
      expect(await ltiLaunch.decideLaunch(fresh, viewer)).toEqual({
        kind: 'notice',
        reason: 'proven',
        bySession: true,
      });
    });
  });

  describe('a bind verified before a platform edit', () => {
    /** Edits the platform's keys URL, as a platform admin does (its stamp moves). */
    async function editPlatform(platformId: string) {
      const row = await db.ltiPlatform.findUniqueOrThrow({ where: { id: platformId } });
      await lti.updatePlatform(
        row.id,
        {
          name: row.name,
          issuer: row.issuer,
          auth_url: row.auth_url,
          keys_url: `${row.keys_url}?edited=${Date.now()}`,
          token_url: row.token_url,
          api_origin: row.api_origin,
          multi_tenant: row.multi_tenant,
          kind: row.kind,
        },
        { probeKeys: async () => {} }
      );
    }

    // MUTATION: drop the stamp check from bindCourse → a pending link is written.
    it('binds nothing, and a launch verified before the edit gets no bind screen', async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const x = await h.createClassroom(owner.id, { mode: null, name: 'Stale bind' });
      const course = { roles: instructor, contextId: 'stale-bind-course' };
      const stale = await h.claimsFor(i, course);
      await editPlatform(p.id);
      // Edits clear the install's approval: approved again by an admin.
      await db.ltiInstall.update({ where: { id: i.id }, data: { approved_at: new Date() } });

      const refused = await ltiLaunch.bindCourse({
        state: {
          issuedTo: owner.id,
          claims: stale,
          installId: i.id,
          tenant: '',
          offered: { [x.id]: ['lms_only'] },
        },
        classroomId: x.id,
        mode: 'lms_only',
        userId: owner.id,
      });
      expect(refused).toEqual({ refused: 'expired' });
      expect(await db.ltiCourseLink.count({ where: { install_id: i.id } })).toBe(0);
      expect(
        await ltiLaunch.decideLaunch(stale, { userId: owner.id, confined: false, viewingAs: false })
      ).toEqual({ kind: 'notice', reason: 'expired' });

      // Verified again, the screen is offered and the bind writes.
      const fresh = await h.claimsFor(i, course);
      const screen = await ltiLaunch.decideLaunch(fresh, {
        userId: owner.id,
        confined: false,
        viewingAs: false,
      });
      expect(screen.kind).toBe('bind');
      const bound = await ltiLaunch.bindCourse({
        state: {
          issuedTo: owner.id,
          claims: fresh,
          installId: i.id,
          tenant: '',
          offered: { [x.id]: ['lms_only'] },
        },
        classroomId: x.id,
        mode: 'lms_only',
        userId: owner.id,
      });
      expect(bound).toHaveProperty('linkId');
    });
  });

  describe('a launch that can lead nowhere stores no ticket', () => {
    // MUTATION: count a switched-off pending install as provable → lead is true.
    it('a principal launch at a switched-off pending install leads nowhere', async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id, proven: false });
      const platform = await db.ltiPlatform.findUniqueOrThrow({ where: { id: p.id } });
      const claims = await h.claimsFor(i, { roles: instructor });
      expect((await ltiLaunch.launchCanLead(claims, platform as never)).lead).toBe(true);
      await db.ltiInstall.update({ where: { id: i.id }, data: { disabled_at: new Date() } });
      expect((await ltiLaunch.launchCanLead(claims, platform as never)).lead).toBe(false);
    });

    // MUTATION: skip the tenant check for a proven install with no tenant → lead is true.
    it('a multi-tenant launch whose tenant is not the proven install’s leads nowhere', async () => {
      const p = await h.createPlatform({
        kind: 'canvas',
        multiTenant: true,
        apiOrigin: 'https://*.instructure.com',
      });
      const i = await h.createInstall(p, { registeredBy: owner.id, tenant: null });
      const platform = await db.ltiPlatform.findUniqueOrThrow({ where: { id: p.id } });
      const claims = await h.claimsFor(i, { roles: instructor });
      expect(claims.tenant).not.toBeNull();
      expect((await ltiLaunch.launchCanLead(claims, platform as never)).lead).toBe(false);
    });
  });

  describe('two deployments of one course', () => {
    it('bind it to one classroom only: the second is refused and its learners not let in', async () => {
      const p = await h.createPlatform();
      const d1 = await h.createInstall(p, {
        registeredBy: owner.id,
        clientId: 'two-dep-client',
        deploymentId: 'dep-1',
      });
      const d2 = await h.createInstall(p, {
        registeredBy: owner.id,
        clientId: 'two-dep-client',
        deploymentId: 'dep-2',
      });
      const x = await h.createClassroom(owner.id, { mode: null, name: 'Class X' });
      const other = await h.createUser('Class Y owner');
      const y = await h.createClassroom(other.id, { mode: null, name: 'Class Y' });
      // Two browsers (each screen's state is bound to its browser's ticket cookie).
      const jar = new Jar();
      const jar2 = new Jar();
      await h.signIn(jar, owner.id);
      await h.signIn(jar2, other.id);
      const course = { roles: instructor, contextId: 'shared-course' };

      // Both bind screens while nothing is bound: two pending links, X and Y.
      const s1 = await h.launch(jar, d1, course);
      const s2 = await h.launch(jar2, d2, course);
      const s3 = await h.launch(new Jar(), d2, course);
      expect(where(s3)).toBe('/lti/notice?reason=not_set_up'); // not signed in: no screen
      const bind = (j: Jar, screen: Response, classroomId: string) =>
        h.postJson(j, '/lti/bind', {
          state: stateOf(where(screen)),
          classroomId,
          mode: 'lms_only',
        });
      expect(await (await bind(jar, s1, x.id)).json()).toEqual({ ok: true });
      expect(await (await bind(jar2, s2, y.id)).json()).toEqual({ ok: true });

      // Approving D1's link deletes D2's pending one for the same course.
      const l1 = await db.ltiCourseLink.findFirstOrThrow({ where: { install_id: d1.id } });
      await lti.approveCourseLink(l1.id, owner.id);
      expect(await db.ltiCourseLink.count({ where: { install_id: d2.id } })).toBe(0);
      // D2's screen opened again and posted after: refused, the course has an approved link.
      const again = await h.launch(jar, d1, course);
      // D1 is now a staff launch into X, landing in its owner's section.
      expect(where(again)).toBe(`/admin/${x.slug}/dashboard`);
      const d2Claims = await h.claimsFor(d2, course);
      const refused = await ltiLaunch.bindCourse({
        state: {
          issuedTo: other.id,
          claims: d2Claims,
          installId: d2.id,
          tenant: '',
          offered: { [y.id]: ['lms_only'] },
        },
        classroomId: y.id,
        mode: 'lms_only',
        userId: other.id,
      });
      expect(refused).toEqual({ refused: 'course_bound' });
      expect(await db.ltiCourseLink.count({ where: { install_id: d2.id } })).toBe(0);

      // A new launch from D2 gets no bind screen, and its learners are not let in.
      expect(where(await h.launch(jar, d2, course))).toBe('/lti/notice?reason=not_set_up');
      const key = await h.userKey(p, 'two-dep-learner');
      expect(
        where(await h.launch(new Jar(), d2, { sub: 'two-dep-learner', contextId: 'shared-course' }))
      ).toBe('/lti/notice?reason=not_set_up');
      expect(await h.userOfKey(key)).toBeNull();
    });
  });

  describe('a bind and an approval of one course', () => {
    /** The owner's waiting link into X, another into Y, and a bind of the course to Y. */
    async function waitingCourse(name: string) {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const x = await h.createClassroom(owner.id, { mode: null, name: `${name} X` });
      const y = await h.createClassroom(owner.id, { mode: null, name: `${name} Y` });
      const waiting = (classroomId: string) =>
        h.createLink(i, classroomId, { courseKey: name, approved: false, boundBy: owner.id });
      const claims = await h.claimsFor(i, { roles: instructor, contextId: name });
      const bindTo = (classroomId: string) =>
        ltiLaunch.bindCourse({
          state: {
            issuedTo: owner.id,
            claims,
            installId: i.id,
            tenant: '',
            offered: { [classroomId]: ['lms_only'] },
          },
          classroomId,
          mode: 'lms_only',
          userId: owner.id,
        });
      return { i, x, y, waiting, bindTo };
    }
    const deletes = (linkId: string) =>
      db.auditLog.count({ where: { resource_id: linkId, action: 'DELETE' } });
    const waitingOnLocks = async () => {
      const [row] = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      return Number(row?.n ?? 0n);
    };
    /** Holds `lock` until the callback's transactions wait on it, then lets go. */
    async function whileHeld<T>(linkId: string, start: () => Promise<T>) {
      const held = deferred();
      const release = deferred();
      const holder = db.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM lti_course_links WHERE id = ${linkId} FOR UPDATE`;
          held.resolve();
          await release.promise;
          return tx;
        },
        { timeout: 15_000 }
      );
      await held.promise;
      try {
        return await start();
      } finally {
        release.resolve();
        await holder;
      }
    }

    // MUTATION: check the approved link after the waiting ones are deleted → the link is gone; this fails.
    it('a bind refused as already linked leaves the owner’s waiting request, and records nothing', async () => {
      const { i, x, y, waiting, bindTo } = await waitingCourse('bound-first');
      const request = await waiting(x.id);
      const z = await h.createClassroom(owner.id, { name: 'bound-first Z' });
      await h.createLink(i, z.id, { courseKey: 'bound-first', boundBy: owner.id });
      expect(await bindTo(y.id)).toEqual({ refused: 'course_bound' });
      expect(await db.ltiCourseLink.count({ where: { id: request.id } })).toBe(1);
      expect(await deletes(request.id)).toBe(0);
    });

    // MUTATION: drop `lockCourseLinks` from either → one of them is a deadlock's victim or throws; this fails.
    it.each(['approval', 'bind'] as const)(
      'both at once, the %s first: one goes through, the other is refused',
      async first => {
        const { x, y, waiting, bindTo } = await waitingCourse(`race-${first}`);
        const [linkX, linkY] = [await waiting(x.id), await waiting(y.id)];
        const lowest = linkX.id < linkY.id ? linkX.id : linkY.id;
        const approve = () => lti.approveCourseLink(linkX.id, owner.id);
        const bind = () => bindTo(y.id);
        const settled = await whileHeld(lowest, async () => {
          const one = first === 'approval' ? approve() : bind();
          const ahead = Promise.allSettled([one]);
          await until(async () => (await waitingOnLocks()) >= 1);
          const behind = Promise.allSettled([first === 'approval' ? bind() : approve()]);
          await until(async () => (await waitingOnLocks()) >= 2);
          return { ahead, behind };
        });
        const [[ahead], [behind]] = await Promise.all([settled.ahead, settled.behind]);
        const left = await db.ltiCourseLink.findMany({
          where: { id: { in: [linkX.id, linkY.id] } },
          select: { id: true, approved_at: true },
        });
        expect(ahead!.status).toBe('fulfilled');
        if (first === 'approval') {
          expect(behind).toMatchObject({ value: { refused: 'course_bound' } });
          expect(left).toEqual([{ id: linkX.id, approved_at: expect.any(Date) }]);
        } else {
          expect(behind).toMatchObject({ reason: { code: 'requests_changed' } });
          expect(left).toEqual([{ id: linkY.id, approved_at: null }]);
          expect(await deletes(linkX.id)).toBe(1);
        }
      }
    );
  });

  describe('the bind’s mode', () => {
    it('a first bind requests LMS only and refuses a forged Classmoji-accounts mode; its row carries the mode', async () => {
      const p = await h.createPlatform({
        kind: 'canvas',
        multiTenant: true,
        apiOrigin: 'https://*.instructure.com',
      });
      const i = await h.createInstall(p, {
        registeredBy: owner.id,
        tenant: 'school.instructure.com',
      });
      const classroom = await h.createClassroom(owner.id, { mode: null });
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      const screen = await h.launch(jar, i, { roles: instructor, contextId: 'canvas-course' });
      const state = stateOf(where(screen));
      const binding = decodeURIComponent(jar.get('classmoji.lti_ticket')!);
      const stored = await ltiLaunch.readState<BindState>('bind', state, binding, {
        consume: false,
      });
      expect(stored!.offered[classroom.id]).toEqual(['lms_only']);

      const forged = await h.postJson(jar, '/lti/bind', {
        state,
        classroomId: classroom.id,
        mode: 'classmoji',
      });
      expect(await forged.json()).toEqual({ refused: 'mode_not_offered' });
      expect(await db.ltiCourseLink.count({ where: { platform_id: p.id } })).toBe(0);

      expect(
        await (
          await h.postJson(jar, '/lti/bind', { state, classroomId: classroom.id, mode: 'lms_only' })
        ).json()
      ).toEqual({ ok: true });
      const link = await db.ltiCourseLink.findFirstOrThrow({ where: { platform_id: p.id } });
      expect(link.tenant).toBe('school.instructure.com');
      // The course's title, as the bind launch carried it.
      expect(link.bind_launch).toMatchObject({ course_title: 'Fake course' });
      expect(lti.boundCourseTitle(link.bind_launch)).toBe('Fake course');
      const seen = await lti.connectionsForOwner({ userId: owner.id, classroomId: classroom.id });
      expect(seen.courseLinks).toHaveLength(1);
      expect(seen.courseLinks[0]).toMatchObject({
        course_key: 'canvas-course',
        course_title: 'Fake course',
      });
      // The title alone: never the launch it came from.
      expect(seen.courseLinks[0]).not.toHaveProperty('bind_launch');
      const row = await db.auditLog.findFirst({
        where: {
          classroom_id: classroom.id,
          resource_type: 'LTI_CONNECTION',
          resource_id: link.id,
        },
      });
      expect(row?.data).toMatchObject({ tool: 'lti:bind', learner_accounts: 'lms_only' });
    });

    it('a bind whose screen showed another mode writes nothing and shows the mode in force', async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const classroom = await h.createClassroom(owner.id, { mode: null });
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      const screen = await h.launch(jar, i, { roles: instructor, contextId: 'mode-course' });
      // Meanwhile another bind into the classroom requested the other mode.
      const other = await h.createPlatform({ kind: 'canvas' });
      const otherInstall = await h.createInstall(other, { registeredBy: owner.id });
      await h.createLink(otherInstall, classroom.id, {
        courseKey: 'other-course',
        approved: false,
        boundBy: owner.id,
        mode: 'classmoji',
      });
      const posted = await h.postJson(jar, '/lti/bind', {
        state: stateOf(where(screen)),
        classroomId: classroom.id,
        mode: 'lms_only',
      });
      const body = (await posted.json()) as { refused: string; state: string };
      expect(body.refused).toBe('mode_changed');
      expect(await db.ltiCourseLink.count({ where: { platform_id: p.id } })).toBe(0);
      const binding = decodeURIComponent(jar.get('classmoji.lti_ticket')!);
      const next = await ltiLaunch.readState<BindState>('bind', body.state, binding, {
        consume: false,
      });
      // That mode can't be bound from a platform that is not Canvas: the screen
      // no longer lists the classroom, and a bind into it is refused, recording nothing.
      expect(next!.offered[classroom.id]).toBeUndefined();
      const accepted = await h.postJson(jar, '/lti/bind', {
        state: body.state,
        classroomId: classroom.id,
        mode: 'classmoji',
      });
      expect(await accepted.json()).toEqual({ refused: 'not_owner' });
      expect(await db.ltiCourseLink.count({ where: { platform_id: p.id } })).toBe(0);
      expect(
        await db.auditLog.count({ where: { classroom_id: classroom.id, action: 'ACCESS_DENIED' } })
      ).toBe(0);
    });

    it('a later bind shows the mode the classroom has', async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const classroom = await h.createClassroom(owner.id, { mode: 'lms_only' });
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      const screen = await h.launch(jar, i, { roles: instructor, contextId: 'later-course' });
      const binding = decodeURIComponent(jar.get('classmoji.lti_ticket')!);
      const stored = await ltiLaunch.readState<BindState>('bind', stateOf(where(screen)), binding, {
        consume: false,
      });
      expect(stored!.offered[classroom.id]).toEqual(['lms_only']);
    });

    it('a bind is refused to someone who does not own the classroom, and that refusal is recorded', async () => {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const mine = await h.createClassroom(owner.id, { mode: null });
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      const screen = await h.launch(jar, i, { roles: instructor, contextId: 'own-course' });
      // The owner loses the classroom before posting: an assistant now, also
      // enrolled as a student.
      await db.classroomMembership.updateMany({
        where: { classroom_id: mine.id, user_id: owner.id },
        data: { role: 'ASSISTANT' },
      });
      await db.classroomMembership.create({
        data: {
          classroom_id: mine.id,
          user_id: owner.id,
          role: 'STUDENT',
          has_accepted_invite: true,
        },
      });
      const posted = await h.postJson(jar, '/lti/bind', {
        state: stateOf(where(screen)),
        classroomId: mine.id,
        mode: 'lms_only',
      });
      expect(await posted.json()).toEqual({ refused: 'not_owner' });
      const refusal = await db.auditLog.findFirst({
        where: { classroom_id: mine.id, user_id: owner.id, action: 'ACCESS_DENIED' },
      });
      expect(refusal?.data).toMatchObject({ tool: 'lti:bind', reason: 'not_owner' });
      // Recorded under the highest role held, as the gates read it.
      expect(refusal?.role).toBe('ASSISTANT');
      expect(await db.ltiCourseLink.count({ where: { platform_id: p.id } })).toBe(0);
    });
  });

  describe('bind refusals and races', () => {
    /** A bind screen for a fresh classroom the owner holds; answers its state and the browser. */
    async function screenFor(contextId: string) {
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const classroom = await h.createClassroom(owner.id, { mode: null });
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      const screen = await h.launch(jar, i, { roles: instructor, contextId });
      return { p, i, classroom, jar, state: stateOf(where(screen)) };
    }
    const refusalsIn = (classroomId: string) =>
      db.auditLog.findMany({
        where: { classroom_id: classroomId, user_id: owner.id, action: 'ACCESS_DENIED' },
      });

    // MUTATION: record only `not_owner` → the class_not_open case finds no row.
    it('a class_not_open refusal is recorded for the owner', async () => {
      const c = await screenFor('refused-class_not_open');
      await db.classroom.update({ where: { id: c.classroom.id }, data: { status: 'LOCKED' } });
      const posted = await h.postJson(c.jar, '/lti/bind', {
        state: c.state,
        classroomId: c.classroom.id,
        mode: 'lms_only',
      });
      expect(await posted.json()).toEqual({ refused: 'class_not_open' });
      const rows = await refusalsIn(c.classroom.id);
      expect(rows.map(r => r.data)).toEqual([
        expect.objectContaining({ tool: 'lti:bind', reason: 'class_not_open' }),
      ]);
      expect(rows[0]!.role).toBe('OWNER');
    });

    // MUTATION: record every refusal → each of these finds a row.
    it.each([
      [
        'not_set_up',
        async (c: { i: FakeInstall }) =>
          db.ltiInstall.update({ where: { id: c.i.id }, data: { disabled_at: new Date() } }),
        'lms_only',
      ],
      [
        'mode_changed',
        async (c: { classroom: { id: string } }) =>
          db.classroom.update({
            where: { id: c.classroom.id },
            data: { lti_learner_accounts: 'classmoji' },
          }),
        'lms_only',
      ],
      ['mode_not_offered', async () => undefined, 'classmoji'],
      [
        'course_bound',
        async (c: { i: FakeInstall }) => {
          // Another classroom's link for the same course is approved meanwhile.
          const other = await h.createClassroom(owner.id);
          await h.createLink(c.i, other.id, {
            courseKey: 'refused-course_bound',
            boundBy: owner.id,
          });
        },
        'lms_only',
      ],
    ] as const)(
      'a %s refusal (a state conflict or crafted input) records nothing',
      async (reason, change, mode) => {
        const c = await screenFor(`refused-${reason}`);
        await change(c as never);
        const posted = await h.postJson(c.jar, '/lti/bind', {
          state: c.state,
          classroomId: c.classroom.id,
          mode,
        });
        expect(((await posted.json()) as { refused: string }).refused).toBe(reason);
        expect(await refusalsIn(c.classroom.id)).toEqual([]);
      }
    );

    it('records nothing for a mode that is no mode, or a classroom the screen never listed', async () => {
      const c = await screenFor('no-mode');
      const bad = await h.postJson(c.jar, '/lti/bind', {
        state: c.state,
        classroomId: c.classroom.id,
        mode: 'everything',
      });
      expect(await bad.json()).toEqual({ refused: 'mode_not_offered' });
      const elsewhere = await h.createClassroom(null);
      const unlisted = await h.postJson(c.jar, '/lti/bind', {
        state: c.state,
        classroomId: elsewhere.id,
        mode: 'lms_only',
      });
      expect(await unlisted.json()).toEqual({ refused: 'not_owner' });
      expect(await refusalsIn(c.classroom.id)).toEqual([]);
      expect(
        await db.auditLog.count({ where: { classroom_id: elsewhere.id, action: 'ACCESS_DENIED' } })
      ).toBe(0);
    });

    it('a bind under View as is refused and records nothing', async () => {
      const c = await screenFor('view-as-course');
      const admin = await h.createUser('Viewing admin');
      await db.session.updateMany({
        where: { token: c.jar.sessionToken()! },
        data: { impersonatedBy: admin.id },
      });
      const posted = await h.postJson(c.jar, '/lti/bind', {
        state: c.state,
        classroomId: c.classroom.id,
        mode: 'lms_only',
      });
      expect(posted.status).toBe(403);
      expect(await refusalsIn(c.classroom.id)).toEqual([]);
      expect(await db.ltiCourseLink.count({ where: { platform_id: c.p.id } })).toBe(0);
    });

    it('a bind state posted by anyone but the user it was issued to records nothing', async () => {
      // The owner gets the screen, then the browser views as another user,
      // who owns a classroom of their own.
      const c = await screenFor('view-as-switch');
      const admin = await h.createUser('Viewing admin');
      const viewed = await h.createUser('Viewed owner');
      const theirs = await h.createClassroom(viewed.id, { mode: null });
      await db.session.updateMany({
        where: { token: c.jar.sessionToken()! },
        data: { user_id: viewed.id, impersonatedBy: admin.id },
      });
      for (const classroomId of [c.classroom.id, theirs.id]) {
        const posted = await h.postJson(c.jar, '/lti/bind', {
          state: c.state,
          classroomId,
          mode: 'lms_only',
        });
        expect(posted.status).toBe(403);
      }
      // Not under View as, as another user: the state is not theirs.
      await db.session.updateMany({
        where: { token: c.jar.sessionToken()! },
        data: { impersonatedBy: null },
      });
      const other = await h.postJson(c.jar, '/lti/bind', {
        state: c.state,
        classroomId: c.classroom.id,
        mode: 'lms_only',
      });
      expect(await other.json()).toEqual({ refused: 'expired' });
      for (const classroomId of [c.classroom.id, theirs.id]) {
        expect(
          await db.auditLog.count({ where: { classroom_id: classroomId, action: 'ACCESS_DENIED' } })
        ).toBe(0);
      }
      expect(await db.ltiCourseLink.count({ where: { platform_id: c.p.id } })).toBe(0);
    });

    // Two binds into one classroom at once write one mode; the
    // second writes nothing and is shown its screen again with that mode.
    it('two binds into one classroom at once write one mode', async () => {
      const coOwner = await h.createUser('Co-owner');
      const classroom = await h.createClassroom(owner.id, { mode: null });
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: coOwner.id,
          role: 'OWNER',
          has_accepted_invite: true,
        },
      });
      const canvas = await h.createPlatform({ kind: 'canvas' });
      const other = await h.createPlatform();
      const ic = await h.createInstall(canvas, { registeredBy: owner.id });
      const io = await h.createInstall(other, { registeredBy: coOwner.id });
      // Each screen offered its own mode while the classroom had none.
      const stateA: BindState = {
        issuedTo: owner.id,
        claims: await h.claimsFor(ic, { roles: instructor, contextId: 'race-a' }),
        installId: ic.id,
        tenant: '',
        offered: { [classroom.id]: ['classmoji'] },
      };
      const stateB: BindState = {
        issuedTo: coOwner.id,
        claims: await h.claimsFor(io, { roles: instructor, contextId: 'race-b' }),
        installId: io.id,
        tenant: '',
        offered: { [classroom.id]: ['lms_only'] },
      };
      // Both wait on the classroom's row, then run one after the other.
      const held = deferred();
      const release = deferred();
      const holder = db.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM classrooms WHERE id = ${classroom.id} FOR UPDATE`;
          held.resolve();
          await release.promise;
        },
        { timeout: 15_000 }
      );
      await held.promise;
      const binds = Promise.all([
        ltiLaunch.bindCourse({
          state: stateA,
          classroomId: classroom.id,
          mode: 'classmoji',
          userId: owner.id,
        }),
        ltiLaunch.bindCourse({
          state: stateB,
          classroomId: classroom.id,
          mode: 'lms_only',
          userId: coOwner.id,
        }),
      ]);
      await until(async () => {
        const rows = await db.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM classrooms WHERE id%FOR UPDATE%'`;
        return Number(rows[0]!.n) >= 2;
      });
      release.resolve();
      await holder;
      const results = await binds;
      const won = results.filter(r => 'linkId' in r);
      const lost = results.filter(r => 'refused' in r);
      expect(won).toHaveLength(1);
      expect(lost).toEqual([{ refused: 'mode_changed' }]);
      const links = await db.ltiCourseLink.findMany({ where: { classroom_id: classroom.id } });
      expect(links).toHaveLength(1);
      // The mode the loser's screen is shown again with is the winner's.
      const modes = await ltiLaunch.modesInForce([classroom.id]);
      expect(modes[classroom.id]).toBe(links[0]!.learner_accounts);
    });

    // With every pending link gone, the next bind chooses again.
    it.each(['rejected', 'unbound', 'deleted by another classroom’s approval'] as const)(
      'with the pending link %s, the next bind chooses the mode again',
      async how => {
        const classroom = await h.createClassroom(owner.id, { mode: null });
        const canvas = await h.createPlatform({ kind: 'canvas' });
        const ic = await h.createInstall(canvas, { registeredBy: owner.id });
        const pending = await h.createLink(ic, classroom.id, {
          courseKey: `pending-${how}`,
          approved: false,
          boundBy: owner.id,
          mode: 'classmoji',
        });
        expect((await ltiLaunch.modesInForce([classroom.id]))[classroom.id]).toBe('classmoji');
        if (how === 'rejected') await lti.rejectCourseLink(pending.id);
        else if (how === 'unbound') {
          await lti.unbindCourseLink({
            linkId: pending.id,
            classroomId: classroom.id,
            actor: null,
          });
        } else {
          // The same course's link into another classroom is approved.
          const other = await h.createClassroom(owner.id, { mode: null });
          const rival = await h.createLink(ic, other.id, {
            courseKey: `pending-${how}`,
            approved: false,
            boundBy: owner.id,
          });
          await lti.approveCourseLink(rival.id, owner.id);
        }
        expect(await db.ltiCourseLink.count({ where: { classroom_id: classroom.id } })).toBe(0);
        expect((await ltiLaunch.modesInForce([classroom.id]))[classroom.id]).toBeNull();
        // And a bind screen for it offers that again.
        const p = await h.createPlatform();
        const i = await h.createInstall(p, { registeredBy: owner.id });
        const jar = new Jar();
        await h.signIn(jar, owner.id);
        const screen = await h.launch(jar, i, { roles: instructor, contextId: `again-${how}` });
        const binding = decodeURIComponent(jar.get('classmoji.lti_ticket')!);
        const stored = await ltiLaunch.readState<BindState>(
          'bind',
          stateOf(where(screen)),
          binding,
          { consume: false }
        );
        expect(stored!.offered[classroom.id]).toEqual(['lms_only']);
      }
    );

    it('a bind screen on another platform kind leaves out a class in Classmoji-accounts mode', async () => {
      const set = await h.createClassroom(owner.id, { mode: 'classmoji' });
      const free = await h.createClassroom(owner.id, { mode: null });
      const p = await h.createPlatform();
      const i = await h.createInstall(p, { registeredBy: owner.id });
      const jar = new Jar();
      await h.signIn(jar, owner.id);
      const screen = await h.launch(jar, i, { roles: instructor, contextId: 'other-kind-bind' });
      const binding = decodeURIComponent(jar.get('classmoji.lti_ticket')!);
      const stored = await ltiLaunch.readState<BindState>('bind', stateOf(where(screen)), binding, {
        consume: false,
      });
      expect(stored!.offered[set.id]).toBeUndefined();
      expect(stored!.offered[free.id]).toEqual(['lms_only']);
    });

    it('with the pending link deleted by the winning proof of two at once, the next bind chooses the mode again', async () => {
      const canvas = await h.createPlatform({ kind: 'canvas' });
      const a = await h.createUser('Proof racer A');
      const b = await h.createUser('Proof racer B');
      const classroomA = await h.createClassroom(a.id, { mode: null });
      const classroomB = await h.createClassroom(b.id, { mode: null });
      const shared = { clientId: 'mode-race-client', deploymentId: 'mode-race-dep' };
      const ia = await h.createInstall(canvas, { registeredBy: a.id, proven: false, ...shared });
      const ib = await h.createInstall(canvas, { registeredBy: b.id, proven: false, ...shared });
      await h.createLink(ia, classroomA.id, {
        courseKey: 'mode-race-a',
        approved: false,
        boundBy: a.id,
        mode: 'classmoji',
      });
      await h.createLink(ib, classroomB.id, {
        courseKey: 'mode-race-b',
        approved: false,
        boundBy: b.id,
        mode: 'classmoji',
      });
      const claims = await h.claimsFor(ia, { roles: instructor });
      const results = await Promise.all([
        ltiLaunch.decideLaunch(claims, { userId: a.id, confined: false, viewingAs: false }),
        ltiLaunch.decideLaunch(claims, { userId: b.id, confined: false, viewingAs: false }),
      ]);
      expect(results.map(r => (r as { reason?: string }).reason).sort()).toEqual([
        'not_set_up',
        'proven',
      ]);
      const [winner] = await db.ltiInstall.findMany({ where: { id: { in: [ia.id, ib.id] } } });
      const [won, lost] =
        winner!.id === ia.id ? [classroomA, classroomB] : [classroomB, classroomA];
      expect(await db.ltiCourseLink.count({ where: { classroom_id: lost.id } })).toBe(0);
      const modes = await ltiLaunch.modesInForce([won.id, lost.id]);
      expect(modes[won.id]).toBe('classmoji');
      expect(modes[lost.id]).toBeNull();
    });
  });

  /** A platform, an approved install and link into a fresh classroom, and the keys of `subs`. */
  async function course(options: { subs?: string[]; courseKey?: string } = {}) {
    const p = await h.createPlatform();
    const keys = await Promise.all((options.subs ?? []).map(s => h.userKey(p, s)));
    const i = await h.createInstall(p, { registeredBy: owner.id });
    const classroom = await h.createClassroom(owner.id);
    const link = await h.createLink(i, classroom.id, {
      courseKey: options.courseKey ?? 'course-1',
      boundBy: owner.id,
    });
    return { p, i, classroom, link, keys };
  }

  const sessionsOf = (userId: string, classroomId: string) =>
    db.session.findMany({ where: { user_id: userId, lti_classroom_id: classroomId } });

  describe('pairings', () => {
    it('a classroom pairing opens its user, whoever the key’s launch-only account is', async () => {
      const { i, classroom, keys } = await course({ subs: ['paired'] });
      const paired = await db.user.create({ data: { name: 'Paired', lti_created_at: new Date() } });
      const other = await db.user.create({ data: { name: 'Other', lti_created_at: new Date() } });
      h.track('users', paired.id);
      h.track('users', other.id);
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: paired.id, user_key: keys[0]! },
      });
      await db.account.create({
        data: { user_id: other.id, provider_id: 'lti', account_id: keys[0]! },
      });
      const done = await h.launch(new Jar(), i, { sub: 'paired' });
      expect(where(done)).toBe(`/student/${classroom.slug}`);
      expect(await sessionsOf(paired.id, classroom.id)).toHaveLength(1);
      expect(await sessionsOf(other.id, classroom.id)).toHaveLength(0);
    });

    it('one user with two LMS identities in a classroom is refused', async () => {
      const { i, classroom, keys } = await course({ subs: ['first-id', 'second-id'] });
      const jar = new Jar();
      expect((await h.launch(jar, i, { sub: 'first-id' })).status).toBe(302);
      const user = (await h.userOfKey(keys[0]!))!;
      // The second key resolving to the same account.
      await db.account.create({
        data: { user_id: user, provider_id: 'lti', account_id: keys[1]! },
      });
      const before = (await sessionsOf(user, classroom.id)).length;
      const refused = await h.launch(new Jar(), i, { sub: 'second-id' });
      expect(where(refused)).toBe('/lti/notice?reason=refused');
      expect(
        await db.ltiClassroomIdentity.count({
          where: { classroom_id: classroom.id, user_key: keys[1]! },
        })
      ).toBe(0);
      expect(await sessionsOf(user, classroom.id)).toHaveLength(before);
    });
  });

  describe('blocked learners', () => {
    it('by user: a paired learner whose user is blocked is told to ask their instructor', async () => {
      const { i, classroom, keys } = await course({ subs: ['by-user'] });
      expect((await h.launch(new Jar(), i, { sub: 'by-user' })).status).toBe(302);
      const user = (await h.userOfKey(keys[0]!))!;
      await db.session.deleteMany({ where: { user_id: user } });
      await db.ltiLaunchBlock.create({ data: { classroom_id: classroom.id, user_id: user } });
      expect(where(await h.launch(new Jar(), i, { sub: 'by-user' }))).toBe(
        '/lti/notice?reason=ask_instructor'
      );
      expect(await sessionsOf(user, classroom.id)).toHaveLength(0);
    });

    it('by identity: a blocked key opens nothing, even with no pairing', async () => {
      const { i, classroom, keys } = await course({ subs: ['by-key'] });
      await db.ltiLaunchBlock.create({ data: { classroom_id: classroom.id, user_key: keys[0]! } });
      expect(where(await h.launch(new Jar(), i, { sub: 'by-key' }))).toBe(
        '/lti/notice?reason=ask_instructor'
      );
      expect(await h.userOfKey(keys[0]!)).toBeNull();
    });

    /** The real enrolment for a learner, outside HTTP. */
    async function open(install: FakeInstall, linkId: string, sub: string) {
      const claims = await h.claimsFor(install, { sub });
      return ltiLaunch.openLaunch(claims, {
        linkId,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
      });
    }
    const waitingAdvisory = async () => {
      const rows = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      return Number(rows[0]!.n) > 0;
    };

    it('racing a removal: a launch held at the user’s lock sees the block, and nothing deadlocks', async () => {
      const { i, classroom, link } = await course({ subs: ['racer'] });
      const first = await open(i, link.id, 'racer');
      if ('refused' in first) throw new Error(first.refused);
      const user = first.userId;

      // The removal takes the user's lock; the launch then waits behind it.
      const locked = deferred();
      const release = deferred();
      const removal = db.$transaction(
        async tx => {
          await lockClassroomUser(tx, classroom.id, user);
          locked.resolve();
          await release.promise;
          // Then it reads the user's keys and takes each key's lock.
          return ltiBlock.writeBlockForRemoval(tx, {
            classroomId: classroom.id,
            userId: user,
            writtenBy: owner.id,
          });
        },
        { timeout: 15_000 }
      );
      await locked.promise;
      const launching = open(i, link.id, 'racer');
      await until(waitingAdvisory);
      release.resolve();
      await expect(removal).resolves.toEqual({ written: 2, keys: 1, staff: false });
      await expect(launching).resolves.toEqual({ refused: 'ask_instructor' });
      // The removal ended the first session, and the launch made none.
      expect(await sessionsOf(user, classroom.id)).toHaveLength(0);
    });

    it('racing a removal the other way: whichever goes first, the block stands and no session is left', async () => {
      const { i, classroom, link } = await course({ subs: ['racer-2'] });
      const first = await open(i, link.id, 'racer-2');
      if ('refused' in first) throw new Error(first.refused);
      const user = first.userId;
      const held = deferred();
      const release = deferred();
      const holder = db.$transaction(
        async tx => {
          await lockClassroomUser(tx, classroom.id, user);
          held.resolve();
          await release.promise;
        },
        { timeout: 15_000 }
      );
      await held.promise;
      const launching = open(i, link.id, 'racer-2');
      await until(waitingAdvisory);
      const removal = ltiBlock.writeBlockForRemoval(db, {
        classroomId: classroom.id,
        userId: user,
        writtenBy: owner.id,
      });
      release.resolve();
      await holder;
      const [opened, written] = await Promise.all([launching, removal]);
      expect(written.written).toBe(2);
      expect(await ltiBlock.isBlocked(db, { classroomId: classroom.id, userId: user })).toBe(true);
      // A session the launch opened first was ended by the removal.
      expect(await sessionsOf(user, classroom.id)).toHaveLength(0);
      if (!('refused' in opened)) {
        expect(await db.session.findUnique({ where: { id: opened.sessionId! } })).toBeNull();
      }
    });
  });

  describe('a Coursera launch', () => {
    it('shows no screen but the item, "Continue as B?" or an error', async () => {
      const { p, i, classroom, keys } = await course({
        subs: ['mooc-1', 'mooc-blocked'],
        courseKey: 'C1',
      });
      expect(p.kind).toBe('coursera');
      const page = await db.page.create({
        data: {
          classroom_id: classroom.id,
          title: 'Week 1',
          slug: 'week-1',
          content_path: 'pages/week-1',
          created_by: owner.id,
          is_draft: false,
        },
      });
      const item = `/student/${classroom.slug}/pages/${page.id}`;
      const allowed = (location: string) =>
        location === item ||
        location === `/student/${classroom.slug}` ||
        location.startsWith('/lti/continue-as?state=') ||
        location.startsWith('/lti/notice?reason=');

      // A new learner lands on the item, in this hidden session or the next one.
      const jar = new Jar();
      const first = await h.launch(jar, i, {
        sub: 'mooc-1',
        contextId: 'ondemand~C1!~S1',
        custom: { page: 'week-1' },
      });
      expect(where(first)).toBe(item);
      const next = await h.launch(jar, i, {
        sub: 'mooc-1',
        contextId: 'ondemand~C1!~S2',
        custom: { page: 'week-1' },
      });
      expect(where(next)).toBe(item);
      expect(
        where(await h.launch(new Jar(), i, { sub: 'mooc-1', contextId: 'ondemand~C1!~S2' }))
      ).toBe(`/student/${classroom.slug}`);

      // A browser signed in as someone else is asked first, never swapped silently.
      const other = new Jar();
      await h.signIn(other, owner.id);
      const asked = await h.launch(other, i, { sub: 'mooc-1', contextId: 'ondemand~C1!~S1' });
      expect(where(asked)).toMatch(/^\/lti\/continue-as\?state=/);
      const continued = await h.postJson(other, '/lti/continue-as', {
        state: stateOf(where(asked)),
      });
      expect(await continued.json()).toEqual({ redirect: `/student/${classroom.slug}` });

      // Errors: blocked, a course no class is linked to, a stale ticket.
      await db.ltiLaunchBlock.create({ data: { classroom_id: classroom.id, user_key: keys[1]! } });
      const errors = [
        await h.launch(new Jar(), i, { sub: 'mooc-blocked', contextId: 'ondemand~C1!~S1' }),
        await h.launch(new Jar(), i, { sub: 'mooc-1', contextId: 'ondemand~C9!~S1' }),
        await h.follow(new Jar(), '/api/auth/lti/continue?ticket=stale'),
      ];
      for (const response of errors) expect(where(response)).toMatch(/^\/lti\/notice\?reason=/);
      for (const response of [first, next, asked, ...errors])
        expect(allowed(where(response))).toBe(true);
    });
  });

  describe('Canvas', () => {
    async function canvasCourse() {
      const p = await h.createPlatform({
        kind: 'canvas',
        multiTenant: true,
        apiOrigin: 'https://*.instructure.com',
      });
      const tenant = 'school.instructure.com';
      const learnerKey = await h.userKey(p, 'canvas-learner', tenant);
      const i = await h.createInstall(p, { registeredBy: owner.id, tenant });
      const classroom = await h.createClassroom(owner.id);
      const link = await h.createLink(i, classroom.id, {
        courseKey: 'canvas-1',
        boundBy: owner.id,
      });
      return { p, i, classroom, link, learnerKey };
    }

    // MUTATION: map `act_as` or `no_act_as_field` to the generic notice →
    // "open it again" advice that fails the same way; this fails.
    it('refuses an act-as launch with its own notice, and one without the act-as field', async () => {
      const { i, learnerKey } = await canvasCourse();
      const base = { sub: 'canvas-learner', contextId: 'canvas-1' };
      const acting = await h.launch(new Jar(), i, {
        ...base,
        custom: { masquerading_user: '4242' },
      });
      expect(where(acting)).toBe('/lti/notice?reason=act_as');
      const noField = await h.launch(new Jar(), i, { ...base, custom: {} });
      expect(where(noField)).toBe('/lti/notice?reason=misconfigured');
      const actingStaff = await h.launch(new Jar(), i, {
        ...base,
        roles: [ROLE('Instructor'), TEST_USER],
        custom: { masquerading_user: '4242' },
      });
      expect(where(actingStaff)).toBe('/lti/notice?reason=act_as');
      expect(await h.userOfKey(learnerKey)).toBeNull();
      // Unexpanded, the learner opens normally.
      expect((await h.launch(new Jar(), i, base)).status).toBe(302);
      expect(await h.userOfKey(learnerKey)).not.toBeNull();
    });

    // MUTATION: drop the course-role check from readLaunchClaims → a staff launch
    // that refreshes the link's endpoints; this fails.
    it('refuses a launch with no course role (a concluded enrollment) before it changes anything', async () => {
      const { i, link, learnerKey } = await canvasCourse();
      const before = await db.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } });
      const lineitems = 'https://school.instructure.com/api/lti/courses/1/line_items';
      const concluded = await h.launch(new Jar(), i, {
        sub: 'canvas-learner',
        contextId: 'canvas-1',
        roles: ['http://purl.imsglobal.org/vocab/lis/v2/system/person#User'],
        ags: { lineitems },
      });
      expect(where(concluded)).toBe('/lti/notice?reason=not_enrolled');
      const after = await db.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } });
      expect(after.ags_lineitems_url).toBe(before.ags_lineitems_url);
      expect(after.updated_at).toEqual(before.updated_at);
      expect(
        await db.auditLog.count({
          where: { resource_type: 'LTI_CONNECTION', resource_id: link.id },
        })
      ).toBe(0);
      expect(await h.userOfKey(learnerKey)).toBeNull();
    });

    it('a TestUser launch with the expanded field opens only the test student, its rows carrying the field', async () => {
      const { i, classroom, link } = await canvasCourse();
      const studentView = (actingId: string) =>
        h.launch(new Jar(), i, {
          sub: 'canvas-test-student',
          contextId: 'canvas-1',
          roles: [ROLE('Learner'), TEST_USER],
          custom: { masquerading_user: actingId },
        });
      expect(where(await studentView('777'))).toBe(`/student/${classroom.slug}`);
      const withStudent = await db.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } });
      const testStudent = withStudent.test_student_id!;
      expect(testStudent).toBeTruthy();
      const membership = await db.classroomMembership.findFirstOrThrow({
        where: { classroom_id: classroom.id, user_id: testStudent },
      });
      expect(membership).toMatchObject({ role: 'STUDENT', is_test_student: true });
      const [session] = await sessionsOf(testStudent, classroom.id);
      expect(session).toMatchObject({ lti_acting_id: '777', lti_user_key: null });
      const row = await db.auditLog.findFirstOrThrow({
        where: {
          classroom_id: classroom.id,
          user_id: testStudent,
          resource_type: 'CLASSROOM_MEMBERSHIP',
        },
      });
      expect(row.data).toMatchObject({ tool: 'lti:launch', test_student: true, acting_id: '777' });
      // No account, pairing or identity for the shared sub.
      const key = await h.userKey(i.platform, 'canvas-test-student', 'school.instructure.com');
      expect(await h.userOfKey(key)).toBeNull();
      expect(await db.ltiClassroomIdentity.count({ where: { user_key: key } })).toBe(0);

      // Another staffer's Student View opens the same test student, with their id.
      expect(where(await studentView('888'))).toBe(`/student/${classroom.slug}`);
      const sessions = await sessionsOf(testStudent, classroom.id);
      expect(sessions.map(s => s.lti_acting_id).sort()).toEqual(['777', '888']);
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: classroom.id, user_id: testStudent },
        })
      ).toBe(1);
      // MUTATION: write the act-as row only when the membership is made → no
      // row names the second staffer.
      const rows = await db.auditLog.findMany({
        where: {
          classroom_id: classroom.id,
          user_id: testStudent,
          resource_type: 'CLASSROOM_MEMBERSHIP',
        },
        orderBy: { timestamp: 'asc' },
      });
      expect(rows.map(r => [r.action, (r.data as { acting_id?: string }).acting_id])).toEqual([
        ['CREATE', '777'],
        ['VIEW', '888'],
      ]);
    });

    it('a launch that accepts a pending membership records it', async () => {
      const { i, classroom, learnerKey } = await canvasCourse();
      // The learner's account and a pending STUDENT row exist before the launch.
      const learner = await db.user.create({
        data: { name: 'Pending learner', lti_created_at: new Date() },
      });
      h.track('users', learner.id);
      await db.account.create({
        data: { user_id: learner.id, provider_id: 'lti', account_id: learnerKey },
      });
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: learner.id,
          role: 'STUDENT',
          has_accepted_invite: false,
        },
      });
      expect(
        where(await h.launch(new Jar(), i, { sub: 'canvas-learner', contextId: 'canvas-1' }))
      ).toBe(`/student/${classroom.slug}`);
      const row = await db.auditLog.findFirstOrThrow({
        where: { classroom_id: classroom.id, user_id: learner.id, action: 'UPDATE' },
      });
      expect(row).toMatchObject({ resource_type: 'CLASSROOM_MEMBERSHIP', resource_id: learner.id });
      expect(row.data).toMatchObject({ tool: 'lti:launch', has_accepted_invite: true });
    });

    it('a staff launch records a change of the course’s endpoints as the system, and no repeat', async () => {
      const { i, link } = await canvasCourse();
      // The install's API origin, as its proof launch pins it.
      await db.ltiInstall.update({
        where: { id: i.id },
        data: { api_origin: 'https://school.instructure.com' },
      });
      const lineitems = 'https://school.instructure.com/api/lti/courses/1/line_items';
      const staffLaunch = (agsUrl: string | null) =>
        h.launch(new Jar(), i, {
          sub: 'canvas-teacher',
          contextId: 'canvas-1',
          roles: [ROLE('Instructor')],
          ...(agsUrl ? { ags: { lineitems: agsUrl } } : {}),
        });
      const endpointRows = () =>
        db.auditLog.findMany({
          where: { resource_type: 'LTI_CONNECTION', resource_id: link.id, action: 'UPDATE' },
        });
      await staffLaunch(lineitems);
      expect(
        (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } })).ags_lineitems_url
      ).toBe(lineitems);
      const rows = await endpointRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.user_id).toBeNull();
      expect(rows[0]!.data).toMatchObject({
        tool: 'lti:launch',
        actor: 'system',
        lineitems: 'set',
        memberships: 'unchanged',
      });
      expect(JSON.stringify(rows[0]!.data)).not.toContain('instructure');
      // The same endpoints again: nothing written, nothing recorded.
      await staffLaunch(lineitems);
      expect(await endpointRows()).toHaveLength(1);
    });

    it.each([
      // A school on its own address: Canvas may name its primary domain.
      ['https://canvas.school.example', 'https://school.instructure.com', true],
      ['https://canvas.school.example', 'https://canvas.school.example', true],
      ['https://canvas.school.example', 'https://elsewhere.example', false],
      ['https://canvas.school.example', 'https://school.instructure.com:8443', false],
      // A school on an instructure.com address: its own host only.
      ['https://school.instructure.com', 'https://other.instructure.com', false],
    ])(
      'an install on %s keeps a staff launch’s endpoints on %s: %s',
      async (apiOrigin, host, kept) => {
        const { i, link } = await canvasCourse();
        await db.ltiInstall.update({ where: { id: i.id }, data: { api_origin: apiOrigin } });
        const lineitems = `${host}/api/lti/courses/1/line_items`;
        const memberships = `${host}/api/lti/courses/1/names_and_roles`;
        await h.launch(new Jar(), i, {
          sub: 'canvas-teacher',
          contextId: 'canvas-1',
          roles: [ROLE('Instructor')],
          ags: { lineitems },
          nrps: memberships,
        });
        expect(
          await db.ltiCourseLink.findUniqueOrThrow({
            where: { id: link.id },
            select: { ags_lineitems_url: true, nrps_memberships_url: true },
          })
        ).toEqual({
          ags_lineitems_url: kept ? lineitems : null,
          nrps_memberships_url: kept ? memberships : null,
        });
      }
    );

    // MUTATION: drop the stamp check from refreshEndpoints → the endpoints are written.
    it('a staff launch verified before a platform edit refreshes no endpoint', async () => {
      const { p, i, link } = await canvasCourse();
      await db.ltiInstall.update({
        where: { id: i.id },
        data: { api_origin: 'https://school.instructure.com' },
      });
      const lineitems = 'https://school.instructure.com/api/lti/courses/1/line_items';
      const options = {
        sub: 'canvas-teacher',
        contextId: 'canvas-1',
        roles: [ROLE('Instructor')],
        ags: { lineitems },
      };
      const stale = await h.claimsFor(i, options);
      // An edit (it moves the platform's stamp).
      await db.ltiPlatform.update({ where: { id: p.id }, data: { name: `${p.id} edited` } });
      const viewer = { userId: null, confined: false, viewingAs: false };
      expect(await ltiLaunch.decideLaunch(stale, viewer)).toMatchObject({ kind: 'staff' });
      const endpoints = async () =>
        (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } })).ags_lineitems_url;
      expect(await endpoints()).toBeNull();
      expect(
        await db.auditLog.count({
          where: { resource_type: 'LTI_CONNECTION', resource_id: link.id, action: 'UPDATE' },
        })
      ).toBe(0);
      // Verified again, under the platform as it now stands, it refreshes them.
      await ltiLaunch.decideLaunch(await h.claimsFor(i, options), viewer);
      expect(await endpoints()).toBe(lineitems);
    });

    // MUTATION: read the platform row without FOR SHARE in refreshEndpoints →
    // the endpoints are written under the stamp the edit is replacing.
    it('a staff launch during a platform edit waits for it and refreshes no endpoint', async () => {
      const { p, i, link } = await canvasCourse();
      await db.ltiInstall.update({
        where: { id: i.id },
        data: { api_origin: 'https://school.instructure.com' },
      });
      const lineitems = 'https://school.instructure.com/api/lti/courses/1/line_items';
      const claims = await h.claimsFor(i, {
        sub: 'canvas-teacher',
        contextId: 'canvas-1',
        roles: [ROLE('Instructor')],
        ags: { lineitems },
      });
      const holding = deferred();
      const release = deferred();
      const edit = db.$transaction(
        async tx => {
          await tx.$executeRaw`
            UPDATE lti_platforms SET name = ${`${p.id} editing`}, updated_at = now()
            WHERE id = ${p.id}`;
          holding.resolve();
          await release.promise;
        },
        { timeout: 15_000 }
      );
      await holding.promise;
      const staff = ltiLaunch.decideLaunch(claims, {
        userId: null,
        confined: false,
        viewingAs: false,
      });
      // The refresh waits on the platform row the edit holds.
      await until(async () => {
        const [row] = await db.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return (row?.n ?? 0n) > 0n;
      });
      release.resolve();
      await edit;
      expect(await staff).toMatchObject({ kind: 'staff' });
      expect(
        (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } })).ags_lineitems_url
      ).toBeNull();
      expect(
        await db.auditLog.count({
          where: { resource_type: 'LTI_CONNECTION', resource_id: link.id, action: 'UPDATE' },
        })
      ).toBe(0);
    });

    it('refuses a launch from another Canvas host than the pinned one', async () => {
      const { i } = await canvasCourse();
      const response = await h.launch(new Jar(), i, {
        sub: 'canvas-learner',
        contextId: 'canvas-1',
        returnUrl: 'https://other.instructure.com/courses/1',
      });
      expect(where(response)).toBe('/lti/notice?reason=not_set_up');
    });
  });

  describe('a launch naming a slide deck', () => {
    it("lands on the deck's viewer; a draft or another class's deck, on the class home", async () => {
      const { i, classroom } = await course({ subs: ['deck-learner'] });
      const slug = classroom.slug;
      const deck = async (classroom_id: string, key: string, is_draft: boolean) =>
        db.slide.create({
          data: {
            classroom_id,
            title: `Deck ${key}`,
            slug: key,
            content_path: `slides/${key}`,
            created_by: owner.id,
            is_draft,
          },
        });
      const published = await deck(classroom.id, 'deck-week-1', false);
      const draft = await deck(classroom.id, 'deck-draft', true);
      const elsewhere = await h.createClassroom(owner.id);
      await deck(elsewhere.id, 'deck-elsewhere', false);
      const viewer = (id: string) =>
        `${new URL(process.env.SLIDES_URL || 'http://localhost:6500').origin}/${id}?lti_item=deck`;

      const learner = (custom: Record<string, string>) =>
        h.launch(new Jar(), i, { sub: 'deck-learner', custom });
      expect(where(await learner({ deck: 'deck-week-1' }))).toBe(viewer(published.id));
      expect(where(await learner({ deck: 'deck-draft' }))).toBe(`/student/${slug}`);
      expect(where(await learner({ deck: 'deck-elsewhere' }))).toBe(`/student/${slug}`);

      // Staff: the deck, drafts included; another class's deck, the dashboard.
      const ownerJar = new Jar();
      await h.signIn(ownerJar, owner.id);
      const staff = (custom: Record<string, string>) =>
        h.launch(ownerJar, i, { sub: 'deck-staff', roles: instructor, custom });
      expect(where(await staff({ deck: 'deck-draft' }))).toBe(viewer(draft.id));
      expect(where(await staff({ deck: 'deck-week-1' }))).toBe(viewer(published.id));
      expect(where(await staff({ deck: 'deck-elsewhere' }))).toBe(`/admin/${slug}/dashboard`);
    });
  });

  describe('where a staff launch lands', () => {
    it('on the named item in the caller’s own section, drafts included', async () => {
      const { i, classroom } = await course();
      const slug = classroom.slug;
      const page = await db.page.create({
        data: {
          classroom_id: classroom.id,
          title: 'Draft week',
          slug: 'draft-week',
          content_path: 'pages/draft-week',
          created_by: owner.id,
          is_draft: true,
        },
      });
      const quiz = await db.quiz.create({
        data: { classroom_id: classroom.id, name: 'Quiz 1', rubric_prompt: 'x' },
      });
      const member = async (role: 'TEACHER' | 'ASSISTANT' | 'STUDENT') => {
        const user = await h.createUser(role);
        await db.classroomMembership.create({
          data: { classroom_id: classroom.id, user_id: user.id, role, has_accepted_invite: true },
        });
        const jar = new Jar();
        await h.signIn(jar, user.id);
        return jar;
      };
      const staff = (jar: Jar, custom: Record<string, string>) =>
        h.launch(jar, i, { sub: 'staff-sub', roles: instructor, custom });

      const ownerJar = new Jar();
      await h.signIn(ownerJar, owner.id);
      expect(where(await staff(ownerJar, { page: 'draft-week' }))).toBe(
        `/admin/${slug}/pages/${page.id}`
      );
      expect(where(await staff(await member('TEACHER'), { quiz_id: quiz.id }))).toBe(
        `/teacher/${slug}/quizzes/${quiz.id}`
      );
      const { id: moduleId } = await db.module.create({
        data: { classroom_id: classroom.id, title: 'Week 1' },
      });
      const handIn = await db.assignment.create({
        data: { module_id: moduleId, type: 'SUBMISSION', title: 'Essay' },
      });
      expect(where(await staff(await member('TEACHER'), { assignment: handIn.id }))).toBe(
        `/teacher/${slug}/handins/${handIn.id}`
      );
      expect(where(await staff(await member('ASSISTANT'), { page_id: page.id }))).toBe(
        `/assistant/${slug}/pages/${page.id}`
      );
      // Signed in with no role here: the student home, with nothing looked up.
      const stranger = new Jar();
      await h.signIn(stranger, (await h.createUser('Stranger')).id);
      expect(where(await staff(stranger, { page: 'draft-week' }))).toBe(`/student/${slug}`);
      // A signed-in student gets the learner's landing: a draft is not theirs to open.
      expect(where(await staff(await member('STUDENT'), { page: 'draft-week' }))).toBe(
        `/student/${slug}`
      );
      // Signed out: sign-in, coming back to the landing endpoint with an
      // opaque state; no item id in any address before the role is known.
      const landing = async (jar: Jar, custom: Record<string, string>) => {
        const to = where(await staff(jar, custom));
        expect(to).toMatch(/^\/\?redirect=/);
        expect(to).not.toContain(page.id);
        expect(to).not.toContain(quiz.id);
        const back = decodeURIComponent(to.slice('/?redirect='.length));
        expect(back).toMatch(/^\/api\/auth\/lti\/staff-landing\?state=[\w-]+$/);
        return back;
      };
      const ownerLater = new Jar();
      const ownerBack = await landing(ownerLater, { page: 'draft-week' });
      await h.signIn(ownerLater, owner.id);
      expect(where(await h.follow(ownerLater, ownerBack))).toBe(`/admin/${slug}/pages/${page.id}`);
      // The state is used once.
      expect(where(await h.follow(ownerLater, ownerBack))).toBe('/lti/notice?reason=expired');
      // A student who signs in gets the learner's landing: no draft.
      const studentLater = new Jar();
      const studentBack = await landing(studentLater, { page: 'draft-week' });
      const student = await h.createUser('STUDENT');
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: student.id,
          role: 'STUDENT',
          has_accepted_invite: true,
        },
      });
      await h.signIn(studentLater, student.id);
      expect(where(await h.follow(studentLater, studentBack))).toBe(`/student/${slug}`);
      // Still signed out at the landing, or in another browser: nothing named.
      const nobody = new Jar();
      expect(where(await h.follow(nobody, await landing(nobody, { quiz_id: quiz.id })))).toBe(
        `/student/${slug}`
      );
      const thief = new Jar();
      await h.signIn(thief, owner.id);
      expect(where(await h.follow(thief, await landing(new Jar(), { page: 'draft-week' })))).toBe(
        '/lti/notice?reason=expired'
      );
      // Another classroom's item, or none: the section's dashboard.
      const elsewhere = await h.createClassroom(owner.id);
      const foreign = await db.quiz.create({
        data: { classroom_id: elsewhere.id, name: 'Other', rubric_prompt: 'x' },
      });
      expect(where(await staff(ownerJar, { quiz_id: foreign.id }))).toBe(
        `/admin/${slug}/dashboard`
      );
      expect(where(await staff(ownerJar, {}))).toBe(`/admin/${slug}/dashboard`);
      const foreignLater = new Jar();
      const foreignBack = await landing(foreignLater, { quiz_id: foreign.id });
      await h.signIn(foreignLater, owner.id);
      expect(where(await h.follow(foreignLater, foreignBack))).toBe(`/admin/${slug}/dashboard`);
    });

    it('lands a user who is staff and STUDENT by their highest accepted role, every time', async () => {
      const { i, classroom } = await course();
      const slug = classroom.slug;
      const page = await db.page.create({
        data: {
          classroom_id: classroom.id,
          title: 'Week 2',
          slug: 'week-2',
          content_path: 'pages/week-2',
          created_by: owner.id,
          is_draft: true,
        },
      });
      const both = await h.createUser('Teacher and student');
      await db.classroomMembership.createMany({
        data: [
          {
            classroom_id: classroom.id,
            user_id: both.id,
            role: 'STUDENT',
            has_accepted_invite: true,
          },
          {
            classroom_id: classroom.id,
            user_id: both.id,
            role: 'TEACHER',
            has_accepted_invite: true,
          },
          // A pending invite counts for nothing.
          {
            classroom_id: classroom.id,
            user_id: both.id,
            role: 'OWNER',
            has_accepted_invite: false,
          },
        ],
      });
      const staff = (jar: Jar) =>
        h.launch(jar, i, { sub: 'both-sub', roles: instructor, custom: { page: 'week-2' } });
      const signedIn = new Jar();
      await h.signIn(signedIn, both.id);
      expect(where(await staff(signedIn))).toBe(`/teacher/${slug}/pages/${page.id}`);
      const later = new Jar();
      const back = decodeURIComponent(where(await staff(later)).slice('/?redirect='.length));
      await h.signIn(later, both.id);
      expect(where(await h.follow(later, back))).toBe(`/teacher/${slug}/pages/${page.id}`);
    });
  });

  describe('who a learner launch lets in', () => {
    const NAME = 'First Launch Person';
    /** Nothing was made for `key`: no account, pairing, course identity, membership or session. */
    async function expectNothingMade(key: string, classroomId: string) {
      expect(await h.userOfKey(key)).toBeNull();
      expect(await db.ltiClassroomIdentity.count({ where: { user_key: key } })).toBe(0);
      expect(await db.ltiCourseIdentity.count({ where: { user_key: key } })).toBe(0);
      expect(await db.user.count({ where: { name: NAME } })).toBe(0);
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: classroomId, role: 'STUDENT' },
        })
      ).toBe(0);
      expect(await db.session.count({ where: { lti_classroom_id: classroomId } })).toBe(0);
    }

    // Each row: the course as it stands, and the one step that opens it.
    const closed: [
      string,
      (c: Awaited<ReturnType<typeof course>>) => Promise<unknown>,
      (c: Awaited<ReturnType<typeof course>>) => Promise<unknown>,
    ][] = [
      [
        'a course link waiting for approval',
        c => db.ltiCourseLink.update({ where: { id: c.link.id }, data: { approved_at: null } }),
        c => lti.approveCourseLink(c.link.id, owner.id),
      ],
      [
        'an install waiting for approval',
        c => db.ltiInstall.update({ where: { id: c.i.id }, data: { approved_at: null } }),
        c => lti.approveInstall(c.i.id, owner.id),
      ],
      [
        'a course link turned off',
        c => lti.setCourseLinkDisabled(c.link.id, true),
        c => lti.setCourseLinkDisabled(c.link.id, false),
      ],
      [
        'an install turned off',
        c => lti.setInstallDisabled(c.i.id, true),
        c => lti.setInstallDisabled(c.i.id, false),
      ],
      [
        'a rejected course link',
        async c => {
          await db.ltiCourseLink.update({ where: { id: c.link.id }, data: { approved_at: null } });
          await lti.rejectCourseLink(c.link.id);
        },
        async c => {
          const again = await h.createLink(c.i, c.classroom.id, {
            courseKey: 'course-1',
            boundBy: owner.id,
            approved: false,
          });
          await lti.approveCourseLink(again.id, owner.id);
        },
      ],
    ];

    // MUTATION: refuse a key nobody named beforehand → every row's last launch fails;
    // skip the link's or the install's state → its row's first fails.
    it.each(closed)(
      '%s: a learner makes nothing, and gets in once it is approved and on',
      async (label, shut, open) => {
        const c = await course();
        const sub = `first-${randomBytes(4).toString('hex')}`;
        const key = await h.userKey(c.p, sub);
        await shut(c);
        // An install that opens nothing is refused at its login already.
        const login = await h.login(new Jar(), c.i);
        const refused = login.location
          ? await h.launch(new Jar(), c.i, { sub, name: NAME })
          : login.response;
        expect(where(refused)).toBe(
          `/lti/notice?reason=${label === 'a course link waiting for approval' ? 'class_not_open' : 'not_set_up'}`
        );
        await expectNothingMade(key, c.classroom.id);

        await open(c);
        const jar = new Jar();
        expect(where(await h.launch(jar, c.i, { sub, name: NAME }))).toBe(
          `/student/${c.classroom.slug}`
        );
        const user = await db.user.findUniqueOrThrow({
          where: { id: (await h.userOfKey(key))! },
        });
        expect(user.lti_created_at).not.toBeNull();
        expect(await sessionsOf(user.id, c.classroom.id)).toHaveLength(1);
        expect(
          await db.classroomMembership.count({
            where: { classroom_id: c.classroom.id, user_id: user.id, role: 'STUDENT' },
          })
        ).toBe(1);
        await db.user.update({ where: { id: user.id }, data: { name: 'Seen' } });
      }
    );
  });

  describe('a launch over another learner’s launch session', () => {
    /** The browser's session row, from the jar's token cookie. */
    const sessionOf = async (jar: Jar) =>
      db.session.findUnique({ where: { token: jar.sessionToken() ?? '' } });

    // MUTATION: answer a launch session with "Continue as" → this fails.
    it('opens the new learner and ends the other’s session, without asking', async () => {
      const { i, classroom } = await course({ subs: ['swap-a', 'swap-b'] });
      const jar = new Jar();
      expect(where(await h.launch(jar, i, { sub: 'swap-a' }))).toBe(`/student/${classroom.slug}`);
      const first = (await sessionOf(jar))!;
      const epochA = await h.epoch(first.user_id);

      const second = await h.launch(jar, i, { sub: 'swap-b' });
      expect(where(second)).toBe(`/student/${classroom.slug}`);
      expect(await db.session.findUnique({ where: { id: first.id } })).toBeNull();
      expect(await h.epoch(first.user_id)).toBeGreaterThan(epochA);
      const now = (await sessionOf(jar))!;
      expect(now.user_id).not.toBe(first.user_id);
      expect(now.lti_classroom_id).toBe(classroom.id);
    });

    it('a test student’s launch replaces a learner’s session, and a learner’s the test student’s', async () => {
      const { i, classroom, link } = await course({ subs: ['swap-learner'] });
      const jar = new Jar();
      expect(where(await h.launch(jar, i, { sub: 'swap-learner' }))).toBe(
        `/student/${classroom.slug}`
      );
      const learnerSession = (await sessionOf(jar))!;

      const view = await h.launch(jar, i, {
        sub: 'swap-test-student',
        roles: [ROLE('Learner'), TEST_USER],
      });
      expect(where(view)).toBe(`/student/${classroom.slug}`);
      const testStudent = (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } }))
        .test_student_id!;
      const viewSession = (await sessionOf(jar))!;
      expect(viewSession.user_id).toBe(testStudent);
      expect(await db.session.findUnique({ where: { id: learnerSession.id } })).toBeNull();

      const back = await h.launch(jar, i, { sub: 'swap-learner' });
      expect(where(back)).toBe(`/student/${classroom.slug}`);
      expect(await db.session.findUnique({ where: { id: viewSession.id } })).toBeNull();
      expect((await sessionOf(jar))!.user_id).toBe(learnerSession.user_id);
    });

    it('a full session of someone else is asked first and kept until then', async () => {
      const { i } = await course({ subs: ['swap-full'] });
      const jar = new Jar();
      const token = await h.signIn(jar, owner.id);
      const asked = await h.launch(jar, i, { sub: 'swap-full' });
      expect(where(asked)).toMatch(/^\/lti\/continue-as\?state=/);
      expect(await db.session.findUnique({ where: { token } })).not.toBeNull();
      expect(jar.sessionToken()).toBe(token);
    });

    // MUTATION: end the browser's session before deciding again → this fails.
    it('continuing signs nobody out when someone else is signed in by then, or the launch is refused', async () => {
      const { i, link } = await course({ subs: ['swap-kept'] });
      const jar = new Jar();
      const ask = async () => {
        const asked = where(await h.launch(jar, i, { sub: 'swap-kept' }));
        expect(asked).toMatch(/^\/lti\/continue-as\?state=/);
        return stateOf(asked);
      };
      const keeps = async (state: string, token: string) => {
        const answer = await (await h.postJson(jar, '/lti/continue-as', { state })).json();
        expect(answer.redirect).toMatch(/^\/lti\/notice\?reason=/);
        expect(await db.session.count({ where: { token } })).toBe(1);
        expect(jar.sessionToken()).toBe(token);
      };
      await h.signIn(jar, owner.id);
      const askedOwner = await ask();
      const bob = await h.signIn(jar, (await h.createUser('Signed in since')).id);
      await keeps(askedOwner, bob);

      const askedBob = await ask();
      await db.ltiCourseLink.update({ where: { id: link.id }, data: { disabled_at: new Date() } });
      await keeps(askedBob, bob);
    });

    // MUTATION: read only the first session cookie → the launch session sent
    // first replaces the full one without asking; this fails.
    it('a full session sent beside a launch session is asked about; continuing ends both', async () => {
      const { i } = await course({ subs: ['swap-beside', 'swap-asked'] });
      const learnerJar = new Jar();
      await h.launch(learnerJar, i, { sub: 'swap-beside' });
      const launchSession = (await sessionOf(learnerJar))!;
      const ownerJar = new Jar();
      const token = await h.signIn(ownerJar, owner.id);

      // Two cookies of one name, the launch session's first (the Jar holds
      // one value per name).
      const jar = new Jar();
      jar.set(
        'classmoji.session_token',
        `${learnerJar.get('classmoji.session_token')}; classmoji.session_token=${ownerJar.get('classmoji.session_token')}`
      );
      const asked = await h.launch(jar, i, { sub: 'swap-asked' });
      expect(where(asked)).toMatch(/^\/lti\/continue-as\?state=/);
      expect(await db.session.findUnique({ where: { token } })).not.toBeNull();

      const continued = await h.postJson(jar, '/lti/continue-as', {
        state: stateOf(where(asked)),
      });
      expect(continued.status).toBe(200);
      expect(await db.session.findUnique({ where: { token } })).toBeNull();
      expect(await db.session.findUnique({ where: { id: launchSession.id } })).toBeNull();
    });
  });
});

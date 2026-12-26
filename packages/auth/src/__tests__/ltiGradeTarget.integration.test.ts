/**
 * The grade target a learner launch records (ltiLaunch.service.ts, after the
 * enrolment), on a real database against a fake platform:
 *   - a launch with the AGS claim (the score scope, a line item on the
 *     install's API origin) and a resource link, opening an item the launch
 *     resolved in the classroom (a page, or an assignment), records one
 *     target: the user, the LMS user (`sub`), the resource link, the line
 *     item and the item; and queues that pair;
 *   - no target without the score scope, with a line item off the API origin,
 *     with no resource link, or when no item was resolved (the class home);
 *   - a second launch with another line item forgets what was last sent; the
 *     same line item keeps it, dropping only a refusal stored as `gone` (the
 *     line item answered again);
 *   - the launch never fails because of the target;
 *   - a learner's first launch in a Canvas course whose gradebook sync is on
 *     queues that course's sync; a relaunch, a test student and a course with
 *     the sync off queue none.
 *
 * Most cases call `openLaunch` directly with claims built as the harness's
 * `claimsFor` builds them (plus the AGS claim, which the harness does not
 * emit); one goes through the real handlers with its own signed id_token.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiGradeTarget.integration.test.ts
 */

import { randomBytes } from 'node:crypto';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Jar,
  LTI,
  makeHarness,
  ROLE,
  RUN,
  TEST_USER,
  WEBAPP,
  type FakeInstall,
  type FakePlatform,
  type LaunchOptions,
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

// The launch queues its pair through Trigger: stand in for the client.
const trigger = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ id: 'run_1' })));
vi.mock('@trigger.dev/sdk', async importOriginal => {
  const real = await importOriginal<typeof import('@trigger.dev/sdk')>();
  return { ...real, tasks: { ...real.tasks, trigger } };
});

const AGS = 'https://purl.imsglobal.org/spec/lti-ags/claim/endpoint';
const SCORE = 'https://purl.imsglobal.org/spec/lti-ags/scope/score';
const LINEITEM_READ = 'https://purl.imsglobal.org/spec/lti-ags/scope/lineitem.readonly';

describe.skipIf(!RUN)('LTI grade targets from learner launches (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, launch: ltiLaunch, claims: ltiClaims, lti } = await h.m();
  const savedTriggerKey = process.env.TRIGGER_SECRET_KEY;

  let owner: { id: string };
  let p: FakePlatform;
  let i: FakeInstall;
  let classroom: { id: string };
  let link: { id: string };
  /** The platform's stamp, read once its rows are made: no test edits it. */
  let stamp = 0;
  let pageId = '';
  let assignmentId = '';
  let assignmentSlug = '';

  beforeAll(async () => {
    process.env.TRIGGER_SECRET_KEY = 'tr_dev_grade_target_test';
    owner = await h.createUser('Target owner');
    p = await h.createPlatform();
    i = await h.createInstall(p, { registeredBy: owner.id });
    classroom = await h.createClassroom(owner.id);
    link = await h.createLink(i, classroom.id, { courseKey: 'course-1', boundBy: owner.id });
    stamp = lti.platformStamp(await db.ltiPlatform.findUniqueOrThrow({ where: { id: p.id } }));
    const tag = randomBytes(3).toString('hex');
    pageId = (
      await db.page.create({
        data: {
          classroom_id: classroom.id,
          title: `Reading ${tag}`,
          slug: `reading-${tag}`,
          content_path: `pages/reading-${tag}`,
          created_by: owner.id,
          is_draft: false,
        },
      })
    ).id;
    const module = await db.module.create({
      data: { classroom_id: classroom.id, title: `Module ${tag}` },
    });
    const repository = await db.repository.create({
      data: {
        classroom_id: classroom.id,
        title: `lab-${tag}`,
        template: 'org/template',
        type: 'INDIVIDUAL',
        is_published: true,
      },
    });
    assignmentSlug = `lab-${tag}`;
    assignmentId = (
      await db.assignment.create({
        data: {
          module_id: module.id,
          type: 'REPO',
          repository_id: repository.id,
          title: `Lab ${tag}`,
          slug: assignmentSlug,
          weight: 10,
          is_published: true,
        },
      })
    ).id;
  });

  afterAll(async () => {
    if (savedTriggerKey === undefined) delete process.env.TRIGGER_SECRET_KEY;
    else process.env.TRIGGER_SECRET_KEY = savedTriggerKey;
    await h.cleanup();
  });

  beforeEach(() => trigger.mockClear());

  const lineitem = (n: number | string) => `${p.issuer}/api/lti/courses/1/line_items/${n}`;
  const agsClaim = (over: { scope?: string[]; lineitem?: string } = {}) => ({
    [AGS]: {
      scope: over.scope ?? [LINEITEM_READ, SCORE],
      lineitems: `${p.issuer}/api/lti/courses/1/line_items`,
      lineitem: over.lineitem ?? lineitem(1),
    },
  });

  /** The verified claims of a launch, with extra claims merged in (as `claimsFor`, plus AGS). */
  function claimsWith(o: LaunchOptions, extra: Record<string, unknown>) {
    const read = ltiClaims.readLaunchClaims(
      { ...h.payload(i, 'n', o), sub: o.sub ?? 'ada', ...extra },
      { id: p.id, kind: p.kind, multi_tenant: p.multiTenant },
      { clientId: i.clientId, launchUrl: `${WEBAPP}/lti/launch`, platformStamp: stamp }
    );
    if ('refused' in read) throw new Error(`claims refused: ${read.refused}`);
    return read;
  }

  async function open(claims: ReturnType<typeof claimsWith>, client: typeof db = db) {
    const opened = await ltiLaunch.openLaunch(
      claims,
      {
        linkId: link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
      },
      client
    );
    if ('refused' in opened) throw new Error(`launch refused: ${opened.refused}`);
    return opened;
  }

  const targetsOf = (userId: string) =>
    db.ltiGradeTarget.findMany({ where: { user_id: userId }, orderBy: { created_at: 'asc' } });

  it('a page launch with the score scope records one target, and queues its pair', async () => {
    const claims = claimsWith(
      { sub: 'ada', custom: { page_id: pageId } },
      { ...agsClaim(), [`${LTI}resource_link`]: { id: 'rl-page' } }
    );
    const opened = await open(claims);
    expect(opened.path).toMatch(new RegExp(`^/student/[^/]+/pages/${pageId}$`));
    const targets = await targetsOf(opened.userId);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      user_id: opened.userId,
      user_key: await h.userKey(p, 'ada'),
      lms_user_id: 'ada',
      course_link_id: link.id,
      resource_link_id: 'rl-page',
      lineitem_url: lineitem(1),
      page_id: pageId,
      assignment_id: null,
      last_score_sent: null,
      last_sent_at: null,
    });
    expect(trigger).toHaveBeenCalledWith(
      'lti-grade-sync',
      { pageId, userId: opened.userId },
      expect.objectContaining({ concurrencyKey: `p:${pageId}:${opened.userId}` }),
      // Few retries: a launch does not wait long on Trigger.
      expect.objectContaining({ retry: expect.objectContaining({ maxAttempts: 2 }) })
    );
  });

  it('an assignment launch records the assignment', async () => {
    const claims = claimsWith(
      { sub: 'bea', custom: { assignment: assignmentSlug } },
      { ...agsClaim({ lineitem: lineitem(2) }), [`${LTI}resource_link`]: { id: 'rl-lab' } }
    );
    const opened = await open(claims);
    const targets = await targetsOf(opened.userId);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      assignment_id: assignmentId,
      page_id: null,
      lms_user_id: 'bea',
      lineitem_url: lineitem(2),
    });
    expect(trigger).toHaveBeenCalledWith(
      'lti-grade-sync',
      { assignmentId, userId: opened.userId },
      expect.anything(),
      expect.anything()
    );
  });

  it('a launch on a file upload assignment lands on the submission page and records it, in a class whose students need no git account', async () => {
    await db.classroom.update({ where: { id: classroom.id }, data: { students_use_git: false } });
    const { module_id } = await db.assignment.findUniqueOrThrow({ where: { id: assignmentId } });
    const handIn = await db.assignment.create({
      data: { module_id, type: 'SUBMISSION', title: 'Essay', weight: 10, is_published: true },
    });
    try {
      const opened = await open(
        claimsWith(
          { sub: 'han', custom: { assignment: handIn.id } },
          { ...agsClaim({ lineitem: lineitem(3) }), [`${LTI}resource_link`]: { id: 'rl-essay' } }
        )
      );
      expect(opened.path).toMatch(new RegExp(`^/student/[^/]+/handins/${handIn.id}$`));
      expect(await targetsOf(opened.userId)).toMatchObject([
        { assignment_id: handIn.id, page_id: null, lineitem_url: lineitem(3) },
      ]);
      // Enrolled and accepted with no git step: the grade pair is the only
      // work the launch queues.
      expect(
        await db.classroomMembership.findMany({
          where: { classroom_id: classroom.id, user_id: opened.userId },
          select: { role: true, has_accepted_invite: true },
        })
      ).toEqual([{ role: 'STUDENT', has_accepted_invite: true }]);
      expect(trigger.mock.calls.map(([id, payload]) => [id, payload])).toEqual([
        ['lti-grade-sync', { assignmentId: handIn.id, userId: opened.userId }],
      ]);

      // A draft is the class home, and nothing is recorded for it.
      await db.assignment.update({ where: { id: handIn.id }, data: { is_published: false } });
      const draft = await open(
        claimsWith(
          { sub: 'ivo', custom: { assignment: handIn.id } },
          { ...agsClaim({ lineitem: lineitem(3) }), [`${LTI}resource_link`]: { id: 'rl-essay' } }
        )
      );
      expect(draft.path).toMatch(/^\/student\/[^/]+$/);
      expect(await targetsOf(draft.userId)).toEqual([]);
    } finally {
      await db.classroom.update({ where: { id: classroom.id }, data: { students_use_git: true } });
    }
  });

  it.each([
    [
      'without the score scope',
      'cal',
      () => ({
        [AGS]: { scope: [LINEITEM_READ], lineitem: lineitem(1) },
        [`${LTI}resource_link`]: { id: 'rl-1' },
      }),
    ],
    [
      'with a line item off the API origin',
      'dee',
      () => ({
        [AGS]: { scope: [SCORE], lineitem: 'https://other-lms.example.net/line_items/1' },
        [`${LTI}resource_link`]: { id: 'rl-1' },
      }),
    ],
    ['with no AGS claim', 'eve', () => ({ [`${LTI}resource_link`]: { id: 'rl-1' } })],
  ])('no target %s', async (_label, sub, extra) => {
    const opened = await open(claimsWith({ sub, custom: { page_id: pageId } }, extra()));
    expect(await targetsOf(opened.userId)).toHaveLength(0);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('no target with no resource link', async () => {
    const claims = claimsWith(
      { sub: 'fay', custom: { page_id: pageId }, omit: [`${LTI}resource_link`] },
      agsClaim()
    );
    const opened = await open(claims);
    expect(await targetsOf(opened.userId)).toHaveLength(0);
  });

  it('no target when the launch resolved no item (the class home)', async () => {
    const claims = claimsWith(
      { sub: 'gus', custom: { page_id: 'not-a-page-of-this-class' } },
      { ...agsClaim(), [`${LTI}resource_link`]: { id: 'rl-home' } }
    );
    const opened = await open(claims);
    expect(opened.path).not.toContain('/pages/');
    expect(await targetsOf(opened.userId)).toHaveLength(0);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('a later launch with another line item forgets what was sent, refused and handled; the same line item keeps it', async () => {
    const first = await open(
      claimsWith(
        { sub: 'hal', custom: { page_id: pageId } },
        { ...agsClaim({ lineitem: lineitem(10) }), [`${LTI}resource_link`]: { id: 'rl-move' } }
      )
    );
    const [t] = await targetsOf(first.userId);
    const sentAt = new Date('2026-12-14T12:00:00Z');
    await db.ltiGradeTarget.update({
      where: { id: t!.id },
      data: {
        last_score_sent: 100,
        last_sent_at: sentAt,
        refused_score: 90,
        refused_at: sentAt,
        deadline_handled_for: sentAt,
      },
    });

    // The same launch again: unchanged, what was sent stays.
    await open(
      claimsWith(
        { sub: 'hal', custom: { page_id: pageId } },
        { ...agsClaim({ lineitem: lineitem(10) }), [`${LTI}resource_link`]: { id: 'rl-move' } }
      )
    );
    expect(await targetsOf(first.userId)).toEqual([
      expect.objectContaining({
        id: t!.id,
        last_score_sent: 100,
        last_sent_at: sentAt,
        refused_score: 90,
        deadline_handled_for: sentAt,
      }),
    ]);

    // The LMS moved the resource link to another line item.
    await open(
      claimsWith(
        { sub: 'hal', custom: { page_id: pageId } },
        { ...agsClaim({ lineitem: lineitem(11) }), [`${LTI}resource_link`]: { id: 'rl-move' } }
      )
    );
    expect(await targetsOf(first.userId)).toEqual([
      expect.objectContaining({
        id: t!.id,
        lineitem_url: lineitem(11),
        last_score_sent: null,
        last_sent_at: null,
        refused_score: null,
        refused_at: null,
        deadline_handled_for: null,
      }),
    ]);
  });

  it('a link pointed at another page counts as opened from then; a new line item alone does not', async () => {
    const opened = new Date('2026-09-10T12:00:00Z');
    const other = await db.page.create({
      data: {
        classroom_id: classroom.id,
        title: 'Moved to',
        slug: `moved-${randomBytes(3).toString('hex')}`,
        content_path: `pages/moved-${randomBytes(3).toString('hex')}`,
        created_by: owner.id,
        is_draft: false,
      },
    });
    const enter = async (page: string, item: number) =>
      (
        await open(
          claimsWith(
            { sub: 'nan', custom: { page_id: page } },
            {
              ...agsClaim({ lineitem: lineitem(item) }),
              [`${LTI}resource_link`]: { id: 'rl-page-2' },
            }
          )
        )
      ).userId;
    const userId = await enter(pageId, 30);
    await db.ltiGradeTarget.updateMany({
      where: { user_id: userId },
      data: { created_at: opened },
    });
    await enter(pageId, 31);
    expect((await targetsOf(userId))[0]!.created_at).toEqual(opened);
    // MUTATION: keep the time → page B is handed in when page A was opened.
    await enter(other.id, 31);
    const [moved] = await targetsOf(userId);
    expect(moved!.page_id).toBe(other.id);
    expect(moved!.created_at.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('a launch naming a line item the LMS had answered gone drops that refusal; what was sent stays', async () => {
    const launch = (n: number) =>
      open(
        claimsWith(
          { sub: 'kim', custom: { page_id: pageId } },
          { ...agsClaim({ lineitem: lineitem(n) }), [`${LTI}resource_link`]: { id: 'rl-gone' } }
        )
      );
    const first = await launch(20);
    const [t] = await targetsOf(first.userId);
    const sentAt = new Date('2026-12-14T12:00:00Z');
    const gone = {
      last_score_sent: 100,
      last_sent_at: sentAt,
      refused_score: 90,
      refused_at: sentAt,
      refused_reason: 'gone',
    };
    await db.ltiGradeTarget.update({ where: { id: t!.id }, data: gone });

    // The same line item again (restored in the LMS, keeping its id).
    await launch(20);
    expect(await targetsOf(first.userId)).toEqual([
      expect.objectContaining({
        id: t!.id,
        lineitem_url: lineitem(20),
        last_score_sent: 100,
        last_sent_at: sentAt,
        refused_score: null,
        refused_at: null,
        refused_reason: null,
      }),
    ]);

    // A refusal other than gone stays: the item exists, and the LMS refused that score.
    const unpublished = { ...gone, refused_reason: 'unpublished' };
    await db.ltiGradeTarget.update({ where: { id: t!.id }, data: unpublished });
    await launch(20);
    expect(await targetsOf(first.userId)).toEqual([
      expect.objectContaining({
        id: t!.id,
        lineitem_url: lineitem(20),
        refused_score: 90,
        refused_at: sentAt,
        refused_reason: 'unpublished',
      }),
    ]);

    // Another line item: everything about the old one is forgotten.
    await db.ltiGradeTarget.update({ where: { id: t!.id }, data: gone });
    await launch(21);
    expect(await targetsOf(first.userId)).toEqual([
      expect.objectContaining({
        id: t!.id,
        lineitem_url: lineitem(21),
        last_score_sent: null,
        last_sent_at: null,
        refused_score: null,
        refused_at: null,
        refused_reason: null,
      }),
    ]);
  });

  it('the launch never fails because of the target', async () => {
    const failing = new Proxy(db, {
      get(target, prop) {
        if (prop === 'ltiGradeTarget') {
          return new Proxy(target.ltiGradeTarget, {
            get(model, key) {
              if (key === 'findUnique' || key === 'create' || key === 'update') {
                return async () => {
                  throw new Error('grade target store down');
                };
              }
              return Reflect.get(model, key);
            },
          });
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const claims = claimsWith(
      { sub: 'ivy', custom: { page_id: pageId } },
      { ...agsClaim(), [`${LTI}resource_link`]: { id: 'rl-fail' } }
    );
    const opened = await open(claims, failing);
    expect(opened.sessionId).toBeTruthy();
    expect(opened.path).toContain(`/pages/${pageId}`);
    expect(await targetsOf(opened.userId)).toHaveLength(0);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('through the real handlers: a signed launch with the AGS claim records its target', async () => {
    const jar = new Jar();
    const { state, nonce, location } = await h.login(jar, i);
    expect(location).not.toBeNull();
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      ...h.payload(i, nonce, { custom: { page_id: pageId } }),
      ...agsClaim({ lineitem: lineitem(20) }),
      [`${LTI}resource_link`]: { id: 'rl-http' },
    })
      .setProtectedHeader({ alg: 'RS256', kid: p.kid })
      .setIssuer(p.issuer)
      .setAudience(i.clientId)
      .setSubject('jon')
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(p.privateKey);
    const launched = await h.post(jar, state, token);
    const next = launched.headers.get('location') ?? '';
    expect(next).toMatch(/^\/api\/auth\/lti\/continue/);
    const done = await h.follow(jar, next);
    expect(done.status).toBe(302);
    const userId = (await h.userOfKey(await h.userKey(p, 'jon')))!;
    expect(userId).toBeTruthy();
    expect(await targetsOf(userId)).toEqual([
      expect.objectContaining({
        lms_user_id: 'jon',
        resource_link_id: 'rl-http',
        lineitem_url: lineitem(20),
        page_id: pageId,
      }),
    ]);
  });

  describe('the course sync a first launch queues', () => {
    const tenant = 'school.instructure.com';
    async function canvasCourse(gradebookSync = true) {
      const canvas = await h.createPlatform({
        kind: 'canvas',
        multiTenant: true,
        apiOrigin: 'https://*.instructure.com',
      });
      const install = await h.createInstall(canvas, { registeredBy: owner.id, tenant });
      const room = await h.createClassroom(owner.id);
      const course = await h.createLink(install, room.id, { courseKey: 'cv-1', boundBy: owner.id });
      await db.ltiCourseLink.update({
        where: { id: course.id },
        data: { gradebook_sync: gradebookSync },
      });
      const enter = async (sub: string, over: LaunchOptions = {}) => {
        const response = await h.launch(new Jar(), install, { sub, contextId: 'cv-1', ...over });
        expect(response.headers.get('location')).toContain(`/student/${room.slug}`);
      };
      return { course, enter };
    }
    const courseSyncs = () =>
      trigger.mock.calls.filter(([id]) => id === 'lti-course-sync').map(([, payload]) => payload);

    // MUTATION: queue it on every launch → the relaunch queues a second one.
    it('once per learner, with no item named: a relaunch queues none', async () => {
      const { course, enter } = await canvasCourse();
      await enter('kim');
      expect(courseSyncs()).toEqual([{ courseLinkId: course.id }]);
      await enter('kim');
      expect(courseSyncs()).toHaveLength(1);
      await enter('lee');
      expect(courseSyncs()).toHaveLength(2);
    });

    it('none with the gradebook sync off', async () => {
      const { enter } = await canvasCourse(false);
      await enter('max');
      expect(courseSyncs()).toEqual([]);
    });

    it('none for a test student', async () => {
      const { enter } = await canvasCourse();
      await enter('canvas-test-student', {
        roles: [ROLE('Learner'), TEST_USER],
        custom: { masquerading_user: '777' },
      });
      expect(courseSyncs()).toEqual([]);
    });
  });
});

/**
 * The gradebook sync on a real database (ltiGradebook.service.ts), the LMS a
 * fake behind ltiFetch's seams:
 *   - which links sync: Canvas, approved and on, the class ACTIVE, not
 *     archived nor an example, with gradebook sync on or in a
 *     Classmoji-accounts classroom (roster only there while it is off);
 *   - the roster: learners only, a launch's pairing matched and its LMS email
 *     dropped, a verified email proposed; drops only from a complete read
 *     with a learner in it, an unmatched dropped row deleted, a matched one
 *     kept and proposed to the OWNER; the last good sync kept when one
 *     fails; a write the database refuses stored as a code, counting
 *     nothing; one system row with counts only, written for what committed
 *     even when a later step throws;
 *   - columns: one per REPO and QUIZ assignment students may see (open or
 *     scheduled), never one placed in the course by a launch; an existing
 *     tagged line item adopted, so a run that died after the LMS made one
 *     makes no second; none twice; one the LMS made as the switch went off
 *     kept, with no target;
 *   - column targets: matched, not dropped, accepted STUDENTs; queued pairs;
 *     written under the roster lock; a launch target for the same assignment
 *     wins (`placed_item`), in either order; gradebook sync off makes none,
 *     sends nothing (`sync_off`) and keeps them, so on again keeps what each
 *     was sent; a column the LMS no longer has (`column_gone`) and a target
 *     the roster no longer pairs (`unmatched`) post nothing in any run, the
 *     send checking again just before each post; a gone column gets no new
 *     target;
 *   - staff matches: confirm, pick, unmatch, each with its targets and an
 *     ids-only row; a launch's match, a non-student, a student matched
 *     elsewhere, the caller's own account refused (first); a held row's undo
 *     and pick name the student set aside; another classroom's row
 *     answered as missing; a launch beats staff's match, which is set aside
 *     (held) over later syncs until staff act;
 *   - reads: TEACHER never gets the LMS email nor drop proposals, nor a
 *     person's (masked) email, while logins tell same-named people apart;
 *     a pending invite and an ASSISTANT read nothing; X vs Y; the sync state
 *     lists only current accepted students' targets;
 *   - sync now: refused for another classroom's or a non-syncing link, one
 *     run and one row a minute, none when Trigger failed, whose turn goes
 *     back to its own minute;
 *   - an undo clears the user's and the key's roster matches.
 *
 * Runs only against a local database that is not the shared dev one. Every
 * row carries the suite's suffix and is deleted in afterAll.
 */

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const queued = vi.hoisted(() => [] as unknown[]);
const quizzes = vi.hoisted(() => ({ visible: true }));
vi.mock('../entitlement.service.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../entitlement.service.ts')>();
  return { ...real, quizzesVisible: async () => quizzes.visible };
});
vi.mock('../ltiGradeQueue.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../ltiGradeQueue.ts')>();
  return {
    ...real,
    queueGradeSync: async (scope: unknown) => {
      queued.push(scope);
    },
  };
});

describe.skipIf(!RUN)('LMS gradebook sync (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const gb = await import('../ltiGradebook.service.ts');
  const passback = await import('../ltiPassback.service.ts');
  const ags = await import('../ltiAgs.ts');
  const pairing = await import('../ltiPairing.service.ts');
  const { ltiUserKey } = await import('../lti.service.ts');
  const { sealPrivateJwk } = await import('../ltiToolKeySeal.ts');
  const db = getPrisma();
  const suite = `gb${randomBytes(4).toString('hex')}`;
  const made = {
    users: [] as string[],
    platforms: [] as string[],
    org: '',
    toolKey: '',
  };
  let serial = 0;
  const next = () => `${suite}-${++serial}`;

  // ─── Fixtures ──────────────────────────────────────────────────────────────

  const user = async (
    tag: string,
    over: {
      name?: string;
      email?: string;
      verified?: boolean;
      launchOnly?: boolean;
    } = {}
  ) => {
    const row = await db.user.create({
      data: {
        name: over.name ?? `${tag} ${suite}`,
        email: over.email ?? `${tag}-${next()}@example.test`,
        emailVerified: over.verified ?? true,
        lti_created_at: over.launchOnly ? new Date() : null,
      },
    });
    made.users.push(row.id);
    return row.id;
  };
  const enrol = (classroomId: string, userId: string, role = 'STUDENT', accepted = true) =>
    db.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: userId,
        role: role as 'STUDENT',
        has_accepted_invite: accepted,
      },
    });

  interface Course {
    classroomId: string;
    moduleId: string;
    ownerId: string;
    linkId: string;
    platform: { id: string; multi_tenant: boolean };
    origin: string;
  }

  /** A classroom with an OWNER, a module and a Canvas course link (approved, on). */
  async function course(
    over: {
      accounts?: 'classmoji' | 'lms_only';
      gradebook?: boolean;
      kind?: 'canvas' | 'coursera';
    } = {}
  ): Promise<Course> {
    const tag = next();
    const classroomId = (
      await db.classroom.create({
        data: {
          slug: `c-${tag}`,
          git_org_id: made.org,
          name: `C ${tag}`,
          content_namespace: `c-${tag}`,
          content_repo: `content-${tag}`,
          lti_learner_accounts: over.accounts ?? 'lms_only',
        },
      })
    ).id;
    const ownerId = await user(`owner-${tag}`);
    await enrol(classroomId, ownerId, 'OWNER');
    const moduleId = (
      await db.module.create({
        data: { classroom_id: classroomId, title: tag },
      })
    ).id;
    const origin = `https://${tag}.lms.example.com`;
    const platform = await db.ltiPlatform.create({
      data: {
        name: `Canvas ${tag}`,
        issuer: origin,
        auth_url: `${origin}/auth`,
        keys_url: `${origin}/jwks`,
        api_origin: origin,
        token_url: `${origin}/token`,
        kind: over.kind ?? 'canvas',
        multi_tenant: false,
      },
    });
    made.platforms.push(platform.id);
    const install = await db.ltiInstall.create({
      data: {
        platform_id: platform.id,
        client_id: `client-${tag}`,
        deployment_id: `dep-${tag}`,
        registered_by: ownerId,
        proven_at: new Date(),
        approved_at: new Date(),
      },
    });
    const link = await db.ltiCourseLink.create({
      data: {
        install_id: install.id,
        platform_id: platform.id,
        course_key: `course-${tag}`,
        classroom_id: classroomId,
        approved_at: new Date(),
        learner_accounts: over.accounts ?? 'lms_only',
        gradebook_sync: over.gradebook ?? true,
        nrps_memberships_url: `${origin}/api/lti/courses/1/names_and_roles`,
        ags_lineitems_url: `${origin}/api/lti/courses/1/line_items`,
      },
    });
    return {
      classroomId,
      moduleId,
      ownerId,
      linkId: link.id,
      platform: { id: platform.id, multi_tenant: false },
      origin,
    };
  }

  const keyOf = (c: Course, sub: string) => ltiUserKey(c.platform, sub);

  async function assignment(
    c: Course,
    over: { type?: 'REPO' | 'QUIZ' | 'FORM' | 'SUBMISSION'; published?: boolean } = {}
  ) {
    const tag = next();
    const type = over.type ?? 'REPO';
    const repository =
      type === 'REPO'
        ? await db.repository.create({
            data: {
              classroom_id: c.classroomId,
              title: `lab-${tag}`,
              template: 'org/template',
              type: 'INDIVIDUAL',
              is_published: true,
            },
          })
        : null;
    const quiz =
      type === 'QUIZ'
        ? await db.quiz.create({
            data: {
              classroom_id: c.classroomId,
              name: `quiz-${tag}`,
              rubric_prompt: 'r',
            },
          })
        : null;
    const form =
      type === 'FORM'
        ? await db.form.create({
            data: {
              classroom_id: c.classroomId,
              title: `form-${tag}`,
              slug: `form-${tag}`,
              created_by: c.ownerId,
            },
          })
        : null;
    return (
      await db.assignment.create({
        data: {
          module_id: c.moduleId,
          type,
          repository_id: repository?.id ?? null,
          quiz_id: quiz?.id ?? null,
          form_id: form?.id ?? null,
          title: `Lab ${tag}`,
          slug: `lab-${tag}`,
          weight: 10,
          is_published: over.published ?? true,
        },
      })
    ).id;
  }

  /** Pair `userId` with `sub` in `c`'s classroom, as a launch does. */
  const pairWith = async (c: Course, userId: string, sub: string) => {
    await db.ltiClassroomIdentity.create({
      data: {
        classroom_id: c.classroomId,
        user_id: userId,
        user_key: keyOf(c, sub),
      },
    });
    await db.ltiCourseIdentity.create({
      data: {
        course_link_id: c.linkId,
        user_id: userId,
        user_key: keyOf(c, sub),
      },
    });
  };

  // ─── The fake LMS ──────────────────────────────────────────────────────────

  const LEARNER = 'http://purl.imsglobal.org/vocab/lis/v2/membership#Learner';
  const INSTRUCTOR = 'http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor';
  const TEST_USER = 'http://purl.imsglobal.org/vocab/lti/system/person#TestUser';

  interface Lms {
    members: Record<string, unknown>[];
    /** Answer the roster's first page with a next link that fails. */
    brokenSecondPage?: boolean;
    items: { id: string; resourceId: string; tag: string }[];
    posts: unknown[];
    rosterStatus?: number;
    /** Line items deleted in the LMS: a read of one answers 404. */
    removed?: Set<string>;
    /** Answer every read of one line item with this status. */
    itemStatus?: number;
    /** Answer the reads of these line items with their status. */
    itemStatusOf?: Map<string, number>;
    /** The line items read one by one, in order. */
    itemReads?: string[];
    /** Refuse (403) the POST of a column for these assignment ids; each refused POST is counted. */
    refuseColumnsFor?: Set<string>;
    refusedPosts?: number;
  }

  const fakeLms = (c: Course, lms: Lms) => ({
    resolveAll: async () => [{ address: '93.184.216.34', family: 4 as const }],
    send: async (url: URL, _pinned: unknown, init: { method: string; body?: string }) => {
      const answer = (status: number, body?: unknown, headers: Record<string, string> = {}) => ({
        status,
        headers,
        chunks: (async function* () {
          if (body !== undefined) yield JSON.stringify(body);
        })(),
        destroy() {},
      });
      if (url.pathname === '/token') return answer(200, { access_token: 'tok', expires_in: 3600 });
      if (url.pathname.endsWith('/names_and_roles')) {
        if (url.searchParams.get('page') === '2') return answer(500);
        if (lms.rosterStatus) return answer(lms.rosterStatus);
        return answer(
          200,
          { id: url.toString(), members: lms.members },
          lms.brokenSecondPage
            ? {
                link: `<${c.origin}/api/lti/courses/1/names_and_roles?page=2>; rel="next"`,
              }
            : {}
        );
      }
      if (url.pathname.endsWith('/line_items')) {
        if (init.method === 'POST') {
          const body = JSON.parse(init.body!);
          if (lms.refuseColumnsFor?.has(body.resourceId)) {
            lms.refusedPosts = (lms.refusedPosts ?? 0) + 1;
            return answer(403, { errors: ['refused'] });
          }
          const item = {
            id: `${c.origin}/api/lti/courses/1/line_items/${next()}`,
            ...body,
          };
          lms.items.push(item);
          lms.posts.push(body);
          return answer(201, item);
        }
        const rid = url.searchParams.get('resource_id');
        const tag = url.searchParams.get('tag');
        return answer(
          200,
          // Canvas lists only the line items of assignments not deleted.
          lms.items.filter(i => i.resourceId === rid && i.tag === tag && !lms.removed?.has(i.id))
        );
      }
      if (init.method === 'GET' && url.pathname.includes('/line_items/')) {
        (lms.itemReads ??= []).push(url.toString());
        if (lms.itemStatus) return answer(lms.itemStatus);
        const status = lms.itemStatusOf?.get(url.toString());
        if (status) return answer(status);
        const item = lms.items.find(i => i.id === url.toString());
        return item && !lms.removed?.has(item.id) ? answer(200, item) : answer(404);
      }
      return answer(404);
    },
  });

  const lmsFor = (members: Record<string, unknown>[] = []): Lms => ({
    members,
    items: [],
    posts: [],
  });
  const learner = (sub: string, over: Record<string, unknown> = {}) => ({
    user_id: sub,
    roles: [LEARNER],
    ...over,
  });
  const sync = (c: Course, lms: Lms) =>
    gb.syncCourseLink(c.linkId, { agsSeams: fakeLms(c, lms) as never });

  const viewer = (role: 'OWNER' | 'TEACHER') => ({
    role,
    canRead: true,
    isOwner: role === 'OWNER',
  });
  const actor = (userId: string, role = 'OWNER') => ({
    userId,
    role: role as 'OWNER',
    tool: 'test:gradebook',
  });
  const rosterRows = (c: Course) =>
    db.ltiRosterMember.findMany({
      where: { course_link_id: c.linkId },
      orderBy: { user_key: 'asc' },
    });
  const columnTargets = (c: Course) =>
    db.ltiGradeTarget.findMany({
      where: { course_link_id: c.linkId, column_id: { not: null } },
    });

  beforeAll(async () => {
    made.org = (
      await db.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: suite, login: `org-${suite}` },
      })
    ).id;
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    made.toolKey = (
      await db.ltiToolKey.create({
        data: {
          kid: `${suite}-key`,
          public_jwk: publicKey.export({ format: 'jwk' }) as object,
          private_key: sealPrivateJwk(privateKey.export({ format: 'jwk' }) as never),
          signs_from: new Date(Date.now() - 60_000),
        },
      })
    ).id;
  });
  beforeEach(() => {
    ags.clearTokenCache();
    queued.length = 0;
    quizzes.visible = true;
  });

  afterAll(async () => {
    if (made.toolKey) await db.ltiToolKey.deleteMany({ where: { id: made.toolKey } });
    await db.ltiCourseLink.deleteMany({
      where: { platform_id: { in: made.platforms } },
    });
    await db.ltiInstall.deleteMany({
      where: { platform_id: { in: made.platforms } },
    });
    await db.ltiPlatform.deleteMany({ where: { id: { in: made.platforms } } });
    if (made.org) {
      await db.classroom.deleteMany({ where: { git_org_id: made.org } });
      await db.gitOrganization.deleteMany({ where: { id: made.org } });
    }
    await db.user.deleteMany({ where: { id: { in: made.users } } });
  });

  // ─── Which links sync ──────────────────────────────────────────────────────

  describe('which links sync', () => {
    it('skips a link that is not Canvas, not approved, or with nothing to sync', async () => {
      const other = await course({ kind: 'coursera' });
      expect((await sync(other, lmsFor())).skipped).toBe('not_canvas');
      const off = await course({ gradebook: false });
      expect((await sync(off, lmsFor())).skipped).toBe('off');
      const pending = await course();
      await db.ltiCourseLink.update({
        where: { id: pending.linkId },
        data: { approved_at: null },
      });
      expect((await sync(pending, lmsFor())).skipped).toBe('not_set_up');
      const eligible = await gb.eligibleCourseLinkIds();
      expect(eligible).not.toContain(other.linkId);
      expect(eligible).not.toContain(off.linkId);
      expect(eligible).not.toContain(pending.linkId);
    });

    it('the link, its install and its platform each switched off alone stop it, in both rules', async () => {
      const switches = [
        (c: Course) =>
          db.ltiCourseLink.update({ where: { id: c.linkId }, data: { disabled_at: new Date() } }),
        (c: Course) =>
          db.ltiInstall.updateMany({
            where: { course_links: { some: { id: c.linkId } } },
            data: { disabled_at: new Date() },
          }),
        (c: Course) =>
          db.ltiInstall.updateMany({
            where: { course_links: { some: { id: c.linkId } } },
            data: { approved_at: null },
          }),
        (c: Course) =>
          db.ltiPlatform.update({
            where: { id: c.platform.id },
            data: { disabled_at: new Date() },
          }),
      ];
      for (const off of switches) {
        const c = await course();
        expect(await gb.eligibleCourseLinkIds()).toContain(c.linkId);
        await off(c);
        expect((await sync(c, lmsFor())).skipped).toBe('not_set_up');
        expect(await gb.eligibleCourseLinkIds()).not.toContain(c.linkId);
      }
    });

    it('a Classmoji-accounts link with gradebook sync off pulls its roster and makes no columns', async () => {
      const c = await course({ accounts: 'classmoji', gradebook: false });
      await assignment(c);
      const lms = lmsFor([learner('s1', { name: 'Sam One' })]);
      const report = await sync(c, lms);
      expect(report.skipped).toBeUndefined();
      expect(report.roster.added).toBe(1);
      expect(lms.posts).toHaveLength(0);
      expect(await gb.eligibleCourseLinkIds()).toContain(c.linkId);
    });
  });

  // ─── The roster ────────────────────────────────────────────────────────────

  describe('the roster', () => {
    it('keeps learners only, matches a launch and drops its LMS email, proposes a verified email', async () => {
      const c = await course();
      const launched = await user('launched');
      await enrol(c.classroomId, launched);
      await pairWith(c, launched, 's-launch');
      const byEmail = await user('mail', {
        name: 'Ada Lovelace',
        email: `ada-${suite}@school.test`,
      });
      await enrol(c.classroomId, byEmail);
      const lms = lmsFor([
        learner('s-launch', {
          name: 'Launched One',
          email: `launched-${suite}@lms.test`,
        }),
        learner('s-mail', {
          name: 'Lovelace Ada',
          email: `ADA-${suite}@school.test`,
        }),
        learner('s-none', {
          name: 'Nobody',
          email: `nobody-${suite}@lms.test`,
        }),
        { user_id: 's-teacher', roles: [INSTRUCTOR], name: 'Teacher' },
        {
          user_id: 's-test',
          roles: [LEARNER, TEST_USER],
          name: 'Test Student',
        },
      ]);
      const report = await sync(c, lms);
      expect(report.error).toBeNull();
      expect(report.roster).toMatchObject({ read: 3, added: 3 });
      const rows = await rosterRows(c);
      const by = (sub: string) => rows.find(r => r.lms_user_id === sub)!;
      expect(rows.map(r => r.lms_user_id).sort()).toEqual(['s-launch', 's-mail', 's-none']);
      expect(by('s-launch')).toMatchObject({
        match: 'launch',
        matched_user_id: launched,
        email: null,
      });
      expect(by('s-mail')).toMatchObject({
        match: 'proposed',
        proposed_user_id: byEmail,
      });
      expect(by('s-mail').email).toBe(`ADA-${suite}@school.test`);
      expect(by('s-none')).toMatchObject({
        match: 'none',
        email: `nobody-${suite}@lms.test`,
      });

      // One system row, counts only: no email, no name.
      const rowsAudited = await db.auditLog.findMany({
        where: { classroom_id: c.classroomId, resource_type: 'LTI_ROSTER' },
      });
      expect(rowsAudited).toHaveLength(1);
      expect(JSON.stringify(rowsAudited[0]!.data)).not.toMatch(/@|Lovelace|Nobody/);
    });

    it('drops only from a complete read: an unmatched dropped row goes, a matched one stays for the OWNER', async () => {
      const c = await course();
      await assignment(c);
      const a = await user('drop-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'd-a');
      const lms = lmsFor([learner('d-a'), learner('d-b', { name: 'Bee' })]);
      await sync(c, lms);
      expect(await rosterRows(c)).toHaveLength(2);
      expect((await columnTargets(c)).map(t => t.user_id)).toEqual([a]);

      // An incomplete read (the second page fails) drops no one.
      lms.members = [];
      lms.brokenSecondPage = true;
      const partial = await sync(c, lms);
      expect(partial.error).toBe('unreachable');
      expect((await rosterRows(c)).every(r => r.dropped_at === null)).toBe(true);

      lms.brokenSecondPage = false;
      lms.members = [learner('d-c')];
      const full = await sync(c, lms);
      expect(full.roster).toMatchObject({ deleted: 1, dropped: 1, added: 1 });
      const [kept] = (await rosterRows(c)).filter(r => r.lms_user_id === 'd-a');
      expect(kept).toMatchObject({ lms_user_id: 'd-a', match: 'launch' });
      expect(kept!.dropped_at).not.toBeNull();
      // The dropped student's column target goes with the drop.
      expect(await columnTargets(c)).toHaveLength(0);
      await db.ltiRosterMember.deleteMany({
        where: { course_link_id: c.linkId, lms_user_id: 'd-c' },
      });

      const owner = await gb.rosterForStaff({
        classroomId: c.classroomId,
        viewer: viewer('OWNER'),
      });
      expect(owner.rows[0]).toMatchObject({ drop_proposed: true });
      const teacher = await gb.rosterForStaff({
        classroomId: c.classroomId,
        viewer: viewer('TEACHER'),
      });
      expect(teacher.rows[0]).not.toHaveProperty('drop_proposed');

      // Back on the roster: no longer dropped.
      lms.members = [learner('d-a')];
      await sync(c, lms);
      expect((await rosterRows(c))[0]!.dropped_at).toBeNull();
      expect((await columnTargets(c)).map(t => t.user_id)).toEqual([a]);
    });

    it('a status Inactive learner counts as dropped', async () => {
      const c = await course();
      const lms = lmsFor([learner('i-1', { name: 'One' }), learner('i-2', { name: 'Two' })]);
      await sync(c, lms);
      lms.members = [
        learner('i-1', { name: 'One', status: 'Inactive' }),
        learner('i-2', { name: 'Two' }),
      ];
      expect((await sync(c, lms)).roster.deleted).toBe(1);
      expect((await rosterRows(c)).map(r => r.name)).toEqual(['Two']);
    });

    it('a complete read where every learner is Inactive drops no one and is not a good sync', async () => {
      const c = await course({ gradebook: false, accounts: 'classmoji' });
      const lms = lmsFor([learner('ia-1', { name: 'One' }), learner('ia-2', { name: 'Two' })]);
      await sync(c, lms);
      const before = (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } }))
        .roster_synced_at;
      lms.members = [
        learner('ia-1', { name: 'One', status: 'Inactive' }),
        learner('ia-2', { name: 'Two', status: 'Inactive' }),
      ];
      const report = await sync(c, lms);
      expect(report).toMatchObject({ complete: false, roster: { dropped: 0, deleted: 0 } });
      const rows = await rosterRows(c);
      expect(rows).toHaveLength(2);
      expect(rows.every(r => r.dropped_at === null)).toBe(true);
      expect(
        (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } })).roster_synced_at
      ).toEqual(before);
    });

    it('a refused roster read is stored as a fixed code on the link', async () => {
      const c = await course({ gradebook: false, accounts: 'classmoji' });
      const lms = lmsFor();
      lms.rosterStatus = 403;
      expect((await sync(c, lms)).error).toBe('refused');
      const link = await db.ltiCourseLink.findUniqueOrThrow({
        where: { id: c.linkId },
      });
      expect(link.roster_sync_error).toBe('refused');
      // No pull has been complete yet.
      expect(link.roster_synced_at).toBeNull();
    });

    it('the last good sync stays when a later one fails', async () => {
      const c = await course({ gradebook: false, accounts: 'classmoji' });
      const lms = lmsFor([learner('g-1')]);
      await sync(c, lms);
      const good = (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } }))
        .roster_synced_at;
      expect(good).not.toBeNull();
      lms.rosterStatus = 403;
      await sync(c, lms);
      const link = await db.ltiCourseLink.findUniqueOrThrow({
        where: { id: c.linkId },
      });
      expect(link).toMatchObject({
        roster_sync_error: 'refused',
        roster_synced_at: good,
      });
    });

    it('a complete read with no learner drops no one and is not a good sync', async () => {
      const c = await course({ gradebook: false, accounts: 'classmoji' });
      const lms = lmsFor([learner('e-1')]);
      await sync(c, lms);
      const before = (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } }))
        .roster_synced_at;
      lms.members = [{ user_id: 'teacher', roles: [INSTRUCTOR] }];
      const report = await sync(c, lms);
      expect(report).toMatchObject({
        complete: false,
        roster: { dropped: 0, deleted: 0 },
      });
      expect((await rosterRows(c))[0]!.dropped_at).toBeNull();
      expect(
        (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } })).roster_synced_at
      ).toEqual(before);
    });

    it('a learner name with a NUL character is cleaned before the roster write', async () => {
      const c = await course({ gradebook: false, accounts: 'classmoji' });
      // NUL cannot be stored in a text column: the name is cleaned, so the write succeeds.
      const lms = lmsFor([learner('w-1', { name: 'Nu\u0000ll' })]);
      const report = await sync(c, lms);
      expect(report.error).toBeNull();
      expect((await rosterRows(c))[0]!.name).toBe('Null');
    });

    it('the run’s row is written even when a step after the roster throws', async () => {
      const c = await course({ gradebook: false, accounts: 'classmoji' });
      await expect(
        gb.syncCourseLink(c.linkId, {
          agsSeams: fakeLms(c, lmsFor([learner('t-1')])) as never,
          __testOnly: {
            afterRoster: async () => {
              throw new Error('boom');
            },
          },
        })
      ).rejects.toThrow('boom');
      const row = await db.auditLog.findFirstOrThrow({
        where: {
          classroom_id: c.classroomId,
          resource_type: 'LTI_ROSTER',
          resource_id: c.linkId,
        },
      });
      expect(row.data).toMatchObject({ added: 1 });
    });

    it('a roster write that rolls back records nothing and stores roster_write_failed', async () => {
      const c = await course({ gradebook: false, accounts: 'classmoji' });
      // The database refuses this link's roster inserts.
      const fn = `refuse_${suite}`;
      await db.$executeRawUnsafe(
        `CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN
           IF NEW.course_link_id = '${c.linkId}' THEN RAISE EXCEPTION 'refused'; END IF;
           RETURN NEW; END $$ LANGUAGE plpgsql`
      );
      await db.$executeRawUnsafe(
        `CREATE TRIGGER ${fn} BEFORE INSERT ON lti_roster_members
           FOR EACH ROW EXECUTE FUNCTION ${fn}()`
      );
      let report;
      try {
        report = await sync(c, lmsFor([learner('rb-1')]));
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER ${fn} ON lti_roster_members`);
        await db.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
      }
      expect(report).toMatchObject({
        error: 'roster_write_failed',
        complete: false,
        roster: { added: 0 },
      });
      expect(await rosterRows(c)).toHaveLength(0);
      expect(
        await db.auditLog.count({
          where: { classroom_id: c.classroomId, resource_type: 'LTI_ROSTER' },
        })
      ).toBe(0);
      expect(
        (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } })).roster_sync_error
      ).toBe('roster_write_failed');
    });
  });

  // ─── Columns and their targets ─────────────────────────────────────────────

  describe('a Canvas school on its own address', () => {
    // Canvas builds the roster and line item URLs on the school's primary
    // domain, which may be an instructure.com host or the address it browses.
    it.each([
      ['the roster on its instructure.com host, the line items on its own address', 'nrps'],
      ['the line items on its instructure.com host, the roster on its own address', 'ags'],
    ])('calls each endpoint on its own origin: %s', async (_label, onPrimary) => {
      const c = await course();
      const own = 'https://canvas.school.example';
      const primary = 'https://school.instructure.com';
      const link = await db.ltiCourseLink.findUniqueOrThrow({
        where: { id: c.linkId },
        select: { install_id: true, platform_id: true },
      });
      await db.ltiPlatform.update({
        where: { id: link.platform_id },
        data: { api_origin: 'https://*.instructure.com' },
      });
      await db.ltiInstall.update({ where: { id: link.install_id }, data: { api_origin: own } });
      const rosterOrigin = onPrimary === 'nrps' ? primary : own;
      const itemsOrigin = onPrimary === 'ags' ? primary : own;
      await db.ltiCourseLink.update({
        where: { id: c.linkId },
        data: {
          nrps_memberships_url: `${rosterOrigin}/api/lti/courses/1/names_and_roles`,
          ags_lineitems_url: `${itemsOrigin}/api/lti/courses/1/line_items`,
        },
      });
      await assignment(c);
      const lms = lmsFor([learner('own-1')]);
      // The fake names created line items on the line items' origin.
      const seams = fakeLms({ ...c, origin: itemsOrigin }, lms);
      const called: string[] = [];
      const send = seams.send;
      seams.send = (async (url: URL, ...rest: unknown[]) => {
        if (url.pathname !== '/token') called.push(`${url.origin}${url.pathname}`);
        return (send as (...a: unknown[]) => unknown)(url, ...rest);
      }) as typeof send;
      const report = await gb.syncCourseLink(c.linkId, { agsSeams: seams as never });
      expect(report.error).toBeNull();
      expect(report.roster.read).toBe(1);
      expect(report.columnsMade).toBe(1);
      expect(called).toEqual(
        expect.arrayContaining([
          `${rosterOrigin}/api/lti/courses/1/names_and_roles`,
          `${itemsOrigin}/api/lti/courses/1/line_items`,
        ])
      );
    });

    it('reads a removed column again on its own origin; one on no host it calls is not read and moves back', async () => {
      const c = await course();
      const own = 'https://canvas.school.example';
      const primary = 'https://school.instructure.com';
      const link = await db.ltiCourseLink.findUniqueOrThrow({
        where: { id: c.linkId },
        select: { install_id: true, platform_id: true },
      });
      await db.ltiPlatform.update({
        where: { id: link.platform_id },
        data: { api_origin: 'https://*.instructure.com' },
      });
      await db.ltiInstall.update({ where: { id: link.install_id }, data: { api_origin: own } });
      const endpoints = (itemsOrigin: string) =>
        db.ltiCourseLink.update({
          where: { id: c.linkId },
          data: {
            nrps_memberships_url: `${own}/api/lti/courses/1/names_and_roles`,
            ags_lineitems_url: `${itemsOrigin}/api/lti/courses/1/line_items`,
          },
        });
      // The columns made while Canvas named its instructure.com host.
      await endpoints(primary);
      const kept = await assignment(c);
      const moved = await assignment(c);
      const lms = lmsFor();
      const seams = () => fakeLms({ ...c, origin: primary }, lms) as never;
      expect((await gb.syncCourseLink(c.linkId, { agsSeams: seams() })).columnsMade).toBe(2);
      const col = async (assignmentId: string) =>
        db.ltiGradeColumn.findFirstOrThrow({
          where: { course_link_id: c.linkId, assignment_id: assignmentId },
        });
      const onPrimary = await col(kept);
      expect(new URL(onPrimary.lineitem_url).origin).toBe(primary);
      // Then removed in Canvas, one of them on a host no call goes to, and
      // the line items now named on the school's own address.
      const elsewhere = 'https://elsewhere.example/api/lti/courses/1/line_items/9';
      const offHost = await col(moved);
      const longAgo = new Date(Date.now() - 7_200_000);
      await db.ltiGradeColumn.update({
        where: { id: offHost.id },
        data: { lineitem_url: elsewhere, gone_at: longAgo },
      });
      await db.ltiGradeColumn.update({
        where: { id: onPrimary.id },
        data: { gone_at: new Date(Date.now() - 3_600_000) },
      });
      await endpoints(own);

      lms.itemReads = [];
      const report = await gb.syncCourseLink(c.linkId, { agsSeams: seams() });
      expect(lms.itemReads).toEqual([onPrimary.lineitem_url]);
      expect(report.columnsRestored).toBe(1);
      expect((await col(kept)).gone_at).toBeNull();
      const notRead = await col(moved);
      expect(notRead.gone_at!.getTime()).toBeGreaterThan(longAgo.getTime());
    });
  });

  describe('columns', () => {
    it('one per published REPO, QUIZ and SUBMISSION assignment, adopting a tagged item, never twice', async () => {
      const c = await course();
      const repo = await assignment(c);
      const quiz = await assignment(c, { type: 'QUIZ' });
      const handIn = await assignment(c, { type: 'SUBMISSION' });
      const draft = await assignment(c, { published: false });
      const form = await assignment(c, { type: 'FORM' });
      const lms = lmsFor();
      // The LMS already has the quiz's column (a run died after making it).
      const adopted = `${c.origin}/api/lti/courses/1/line_items/adopted`;
      lms.items.push({ id: adopted, resourceId: quiz, tag: gb.COLUMN_TAG });
      const first = await sync(c, lms);
      expect(first.columnsMade).toBe(3);
      expect(lms.posts).toHaveLength(2);
      expect(lms.posts).toEqual(
        expect.arrayContaining(
          [repo, handIn].map(resourceId =>
            expect.objectContaining({ resourceId, tag: 'classmoji', scoreMaximum: 100 })
          )
        )
      );
      const columns = await db.ltiGradeColumn.findMany({
        where: { course_link_id: c.linkId },
      });
      expect(columns.map(col => col.assignment_id).sort()).toEqual([repo, quiz, handIn].sort());
      expect(columns.find(col => col.assignment_id === quiz)!.lineitem_url).toBe(adopted);
      expect(columns.map(col => col.assignment_id)).not.toContain(draft);
      expect(columns.map(col => col.assignment_id)).not.toContain(form);

      const again = await sync(c, lms);
      expect(again.columnsMade).toBe(0);
      expect(lms.posts).toHaveLength(2);
    });

    it('a course linked again takes back the columns made before', async () => {
      const c = await course();
      await assignment(c);
      await assignment(c, { type: 'QUIZ' });
      const lms = lmsFor();
      await sync(c, lms);
      const urls = async (linkId: string) =>
        (await db.ltiGradeColumn.findMany({ where: { course_link_id: linkId } }))
          .map(col => col.lineitem_url)
          .sort();
      const before = await urls(c.linkId);
      expect(before).toHaveLength(2);

      const { id: _id, ...link } = await db.ltiCourseLink.delete({ where: { id: c.linkId } });
      const again = await db.ltiCourseLink.create({ data: link as never });
      await sync({ ...c, linkId: again.id }, lms);
      expect(await urls(again.id)).toEqual(before);
      expect(lms.posts).toHaveLength(2);
    });

    it('a column the LMS refuses is skipped and the next ones made, the run marked refused', async () => {
      const c = await course();
      const ids = [
        await assignment(c),
        await assignment(c),
        await assignment(c, { type: 'QUIZ' }),
        await assignment(c),
      ];
      const lms = lmsFor();
      lms.refuseColumnsFor = new Set([ids[0], ids[2]]);
      const report = await sync(c, lms);
      expect(report).toMatchObject({ columnsMade: 2, error: 'refused' });
      expect(lms.refusedPosts).toBe(2);
      const columns = await db.ltiGradeColumn.findMany({ where: { course_link_id: c.linkId } });
      expect(columns.map(col => col.assignment_id).sort()).toEqual([ids[1], ids[3]].sort());
    });

    it('stops making columns after three refusals in one run', async () => {
      const c = await course();
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push(await assignment(c));
      const lms = lmsFor();
      lms.refuseColumnsFor = new Set(ids);
      const report = await sync(c, lms);
      expect(report).toMatchObject({ columnsMade: 0, error: 'refused' });
      expect(lms.refusedPosts).toBe(3);
      // The next run tries again, three at most.
      await sync(c, lms);
      expect(lms.refusedPosts).toBe(6);
    });

    it('assignments the LMS refuses for good move behind the rest: each day starts one further on', async () => {
      const c = await course();
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push(await assignment(c));
      const lms = lmsFor();
      // The three oldest are refused for good.
      lms.refuseColumnsFor = new Set(ids.slice(0, 3));
      const DAY = 24 * 3600_000;
      // A day whose number is a multiple of 5 starts at the first of the five
      // (after the tool key's start).
      const day0 = Math.ceil(Date.now() / (5 * DAY)) * 5 * DAY;
      const run = (at: number) =>
        gb.syncCourseLink(c.linkId, {
          agsSeams: fakeLms(c, lms) as never,
          now: () => new Date(at),
        });
      expect(await run(day0 + 3600_000)).toMatchObject({ columnsMade: 0, error: 'refused' });
      expect(lms.refusedPosts).toBe(3);
      // The next day starts at the second: the two after the refused ones are made.
      expect(await run(day0 + DAY + 3600_000)).toMatchObject({ columnsMade: 2, error: 'refused' });
      const columns = await db.ltiGradeColumn.findMany({ where: { course_link_id: c.linkId } });
      expect(columns.map(col => col.assignment_id).sort()).toEqual([ids[3], ids[4]].sort());
    });

    it('stops calling the LMS at its time budget, then writes and queues what it made', async () => {
      const c = await course();
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push(await assignment(c));
      const a = await user('budget-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'budget-a');
      const lms = lmsFor([learner('budget-a')]);
      // Each column the LMS makes takes four minutes of the run's ten.
      let clock = Date.now();
      const lmsSeams = fakeLms(c, lms);
      const slow = {
        ...lmsSeams,
        send: async (url: URL, pinned: unknown, init: { method: string; body?: string }) => {
          if (init.method === 'POST' && url.pathname.endsWith('/line_items')) clock += 4 * 60_000;
          return lmsSeams.send(url, pinned, init);
        },
      };
      const report = await gb.syncCourseLink(c.linkId, {
        agsSeams: slow as never,
        now: () => new Date(clock),
        __testOnly: { lmsBudgetMs: 10 * 60_000 },
      });
      expect(report).toMatchObject({ error: null, complete: true, columnsMade: 3, targetsMade: 3 });
      expect(report.pairs).toHaveLength(3);
      expect(lms.posts).toHaveLength(3);
      const row = await db.auditLog.findFirst({
        where: { classroom_id: c.classroomId, resource_type: 'LTI_ROSTER', action: 'UPDATE' },
        orderBy: { timestamp: 'desc' },
      });
      expect(row?.data).toMatchObject({ columns_made: 3, targets_made: 3 });
      // The next run makes the rest.
      expect((await sync(c, lms)).columnsMade).toBe(2);
    });

    it('a roster read its time budget cuts short is incomplete: it drops no one and is no good sync', async () => {
      const c = await course({ gradebook: false, accounts: 'classmoji' });
      const lms = lmsFor([learner('cut-1')]);
      await sync(c, lms);
      const before = (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } }))
        .roster_synced_at;
      // A complete read of this roster would drop (delete) the unmatched cut-1.
      lms.members = [learner('cut-2')];
      const report = await gb.syncCourseLink(c.linkId, {
        agsSeams: fakeLms(c, lms) as never,
        __testOnly: { lmsBudgetMs: 0 },
      });
      expect(report).toMatchObject({
        complete: false,
        roster: { read: 0, dropped: 0, deleted: 0 },
      });
      expect((await rosterRows(c)).map(r => r.user_key)).toEqual([keyOf(c, 'cut-1')]);
      expect(
        (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } })).roster_synced_at
      ).toEqual(before);
    });

    it('an unpublished assignment keeps its column and targets; a deleted one’s column goes with it', async () => {
      const c = await course();
      const kept = await assignment(c);
      const removed = await assignment(c);
      const a = await user('up-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'up-a');
      const lms = lmsFor([learner('up-a')]);
      expect((await sync(c, lms)).columnsMade).toBe(2);
      expect(await columnTargets(c)).toHaveLength(2);
      await db.assignment.update({ where: { id: kept }, data: { is_published: false } });
      await db.assignment.delete({ where: { id: removed } });
      const report = await sync(c, lms);
      expect(report).toMatchObject({ columnsMade: 0, targetsDeleted: 0 });
      const columns = await db.ltiGradeColumn.findMany({ where: { course_link_id: c.linkId } });
      expect(columns.map(col => col.assignment_id)).toEqual([kept]);
      expect((await columnTargets(c)).map(t => [t.user_id, t.assignment_id])).toEqual([[a, kept]]);
      // Nothing is made again in the LMS.
      expect(lms.posts).toHaveLength(2);
    });

    it('gradebook sync turned off while a run is under way makes no more columns', async () => {
      const c = await course();
      await assignment(c);
      await assignment(c, { type: 'QUIZ' });
      const lms = lmsFor();
      const report = await gb.syncCourseLink(c.linkId, {
        agsSeams: fakeLms(c, lms) as never,
        __testOnly: {
          afterRoster: async () => {
            await db.ltiCourseLink.update({
              where: { id: c.linkId },
              data: { gradebook_sync: false },
            });
          },
        },
      });
      expect(report.columnsMade).toBe(0);
      expect(lms.posts).toHaveLength(0);
      expect(await db.ltiGradeColumn.count({ where: { course_link_id: c.linkId } })).toBe(0);
    });

    it.each(['platform', 'install', 'link', 'approval'] as const)(
      'the %s turned off or taken back while the roster is read stores no roster and calls nothing more',
      async what => {
        const c = await course();
        await assignment(c);
        const lms = lmsFor([learner('off-a')]);
        const off = { disabled_at: new Date() };
        const link = await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } });
        const seams = fakeLms(c, lms);
        const report = await gb.syncCourseLink(c.linkId, {
          agsSeams: {
            ...seams,
            send: async (...args: Parameters<typeof seams.send>) => {
              if (args[0].pathname.endsWith('/names_and_roles')) {
                if (what === 'platform') {
                  await db.ltiPlatform.update({ where: { id: link.platform_id }, data: off });
                } else if (what === 'install') {
                  await db.ltiInstall.update({ where: { id: link.install_id }, data: off });
                } else if (what === 'approval') {
                  await db.ltiInstall.update({
                    where: { id: link.install_id },
                    data: { approved_at: null },
                  });
                } else await db.ltiCourseLink.update({ where: { id: c.linkId }, data: off });
              }
              return seams.send(...args);
            },
          } as never,
        });
        expect(report).toMatchObject({ skipped: 'not_set_up', columnsMade: 0, pairs: [] });
        expect(await rosterRows(c)).toEqual([]);
        expect(lms.posts).toHaveLength(0);
      }
    );

    it('the install turned off between two columns makes no second one, and no target', async () => {
      const c = await course();
      await assignment(c);
      await assignment(c);
      const a = await user('between-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'between-a');
      const lms = lmsFor([learner('between-a')]);
      const link = await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } });
      const seams = fakeLms(c, lms);
      await gb.syncCourseLink(c.linkId, {
        agsSeams: {
          ...seams,
          send: async (...args: Parameters<typeof seams.send>) => {
            const answer = await seams.send(...args);
            if (args[2].method === 'POST' && args[0].pathname.endsWith('/line_items')) {
              await db.ltiInstall.update({
                where: { id: link.install_id },
                data: { disabled_at: new Date() },
              });
            }
            return answer;
          },
        } as never,
      });
      expect(lms.posts).toHaveLength(1);
      // The one the LMS made is stored.
      expect(await db.ltiGradeColumn.count({ where: { course_link_id: c.linkId } })).toBe(1);
      expect(await columnTargets(c)).toEqual([]);
      // On again, the next run makes the target.
      await db.ltiInstall.update({ where: { id: link.install_id }, data: { disabled_at: null } });
      await sync(c, lms);
      expect((await columnTargets(c)).length).toBeGreaterThan(0);
    });

    it('the link turned off while removed columns are read again reads no more of them', async () => {
      const c = await course();
      await assignment(c);
      await assignment(c);
      const lms = lmsFor();
      await sync(c, lms);
      await db.ltiGradeColumn.updateMany({
        where: { course_link_id: c.linkId },
        data: { gone_at: new Date() },
      });
      const seams = fakeLms(c, lms);
      await gb.syncCourseLink(c.linkId, {
        agsSeams: {
          ...seams,
          send: async (...args: Parameters<typeof seams.send>) => {
            const answer = await seams.send(...args);
            if (args[0].pathname.includes('/line_items/')) {
              await db.ltiCourseLink.update({
                where: { id: c.linkId },
                data: { disabled_at: new Date() },
              });
            }
            return answer;
          },
        } as never,
      });
      expect(lms.itemReads).toHaveLength(1);
    });

    it.each(['after the roster', 'as a column is made', 'before the targets'] as const)(
      'the link deleted %s ends the run quietly',
      async when => {
        const c = await course();
        await assignment(c);
        const a = await user('deleted-a');
        await enrol(c.classroomId, a);
        await pairWith(c, a, 'deleted-a');
        const lms = lmsFor([learner('deleted-a')]);
        const drop = () => db.ltiCourseLink.deleteMany({ where: { id: c.linkId } });
        const seams = fakeLms(c, lms);
        const report = await gb.syncCourseLink(c.linkId, {
          agsSeams: {
            ...seams,
            send: async (...args: Parameters<typeof seams.send>) => {
              const answer = await seams.send(...args);
              const made = args[2].method === 'POST' && args[0].pathname.endsWith('/line_items');
              if (when === 'as a column is made' && made) await drop();
              return answer;
            },
          } as never,
          __testOnly: {
            ...(when === 'after the roster'
              ? { afterRoster: async () => void (await drop()) }
              : {}),
            ...(when === 'before the targets'
              ? { afterTargetRead: async () => void (await drop()) }
              : {}),
          },
        });
        expect(report).toMatchObject({ skipped: 'not_found', pairs: [] });
        expect(await db.ltiGradeTarget.count({ where: { course_link_id: c.linkId } })).toBe(0);
      }
    );

    it('a column the LMS no longer has gets no new target; its existing ones stay', async () => {
      const c = await course();
      await assignment(c);
      const a = await user('gone-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'g-a');
      const lms = lmsFor([learner('g-a'), learner('g-b')]);
      await sync(c, lms);
      const [kept] = await columnTargets(c);
      expect(kept).toMatchObject({ user_id: a });
      await db.ltiGradeColumn.updateMany({
        where: { course_link_id: c.linkId },
        data: { gone_at: new Date() },
      });
      lms.removed = new Set(lms.items.map(i => i.id));
      // A student matched after the column went.
      const b = await user('gone-b');
      await enrol(c.classroomId, b);
      const row = (await rosterRows(c)).find(r => r.lms_user_id === 'g-b')!;
      await gb.matchRosterMember({
        classroomId: c.classroomId,
        memberId: row.id,
        change: { kind: 'pick', userId: b },
        callerId: c.ownerId,
        actor: actor(c.ownerId),
      });
      const report = await sync(c, lms);
      expect(report.targetsMade).toBe(0);
      expect((await columnTargets(c)).map(t => t.id)).toEqual([kept!.id]);
    });

    it('a course sync finds a removed column again: restored, recorded, its targets resume', async () => {
      const c = await course();
      const asg = await assignment(c);
      const a = await user('back-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'back-a');
      const lms = lmsFor([learner('back-a')]);
      await sync(c, lms);
      const [col] = await db.ltiGradeColumn.findMany({ where: { course_link_id: c.linkId } });
      const [t] = await columnTargets(c);
      // Deleted in Canvas: the 404s marked the column gone and stored a refusal.
      const goneAt = new Date(Date.now() - 3_600_000);
      await db.ltiGradeColumn.update({ where: { id: col!.id }, data: { gone_at: goneAt } });
      await db.ltiGradeTarget.update({
        where: { id: t!.id },
        data: { refused_score: 90, refused_at: new Date(), refused_reason: null },
      });
      lms.removed = new Set([col!.lineitem_url]);
      const still = await sync(c, lms);
      expect(still.columnsRestored).toBe(0);
      expect(lms.itemReads).toEqual([col!.lineitem_url]);
      const stillCol = await db.ltiGradeColumn.findUniqueOrThrow({ where: { id: col!.id } });
      // Still gone: read again later (its turn moves to the back).
      expect(stillCol.gone_at!.getTime()).toBeGreaterThan(goneAt.getTime());
      expect(
        (await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t!.id } })).refused_at
      ).not.toBeNull();

      // Another classroom's column target, which this restore must not queue.
      const other = await course();
      const otherAsg = await assignment(other);
      const o = await user('back-other');
      await enrol(other.classroomId, o);
      await pairWith(other, o, 'back-other');
      await sync(other, lmsFor([learner('back-other')]));
      expect(await columnTargets(other)).toHaveLength(1);

      // Restored in Canvas (Restore deleted items): the same line item answers again.
      lms.removed = new Set();
      const back = await sync(c, lms);
      expect(back).toMatchObject({ columnsRestored: 1, columnsMade: 0, error: null });
      // Only the restored column's own targets are queued.
      expect(back.pairs).toEqual([{ assignmentId: asg, userId: a }]);
      expect(back.pairs).not.toContainEqual({ assignmentId: otherAsg, userId: o });
      expect(lms.posts).toHaveLength(1);
      expect(await db.ltiGradeColumn.findUniqueOrThrow({ where: { id: col!.id } })).toMatchObject({
        gone_at: null,
      });
      // The same target, its refusal from the removed column dropped, so it is sent again.
      expect(await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t!.id } })).toMatchObject({
        refused_score: null,
        refused_at: null,
      });
      const row = await db.auditLog.findFirstOrThrow({
        where: {
          classroom_id: c.classroomId,
          resource_type: 'LTI_ROSTER',
          resource_id: c.linkId,
          data: { path: ['columns_restored'], equals: 1 },
        },
      });
      expect(row.data).toMatchObject({ course_link_id: c.linkId, columns_restored: 1 });
      // Its sends are decided by the score rules again, no longer skipped as gone.
      const outcomes = await passback.syncGradePair(
        { assignmentId: asg, userId: a },
        { post: vi.fn(async () => ({ posted: true as const })) as never }
      );
      expect(outcomes).toEqual([{ targetId: t!.id, result: 'skipped', reason: 'unreleased' }]);
    });

    it('a column deleted in the LMS is never made a second time, and at most three are read a run', async () => {
      const c = await course();
      for (let i = 0; i < 5; i++) await assignment(c);
      const lms = lmsFor();
      await sync(c, lms);
      expect(lms.posts).toHaveLength(5);
      const columns = () =>
        db.ltiGradeColumn.findMany({ where: { course_link_id: c.linkId }, orderBy: { id: 'asc' } });
      const before = await columns();
      lms.removed = new Set(lms.items.map(i => i.id));

      // Not known to be gone yet (no score was refused): the sync leaves them.
      expect(await sync(c, lms)).toMatchObject({ columnsMade: 0, columnsRestored: 0, error: null });
      expect(await columns()).toEqual(before);

      // Marked gone by a refused score: read again, three a run, and none made.
      await db.ltiGradeColumn.updateMany({
        where: { course_link_id: c.linkId },
        data: { gone_at: new Date(Date.now() - 60_000) },
      });
      lms.itemReads = [];
      expect(await sync(c, lms)).toMatchObject({ columnsMade: 0, columnsRestored: 0, error: null });
      expect(lms.itemReads).toHaveLength(3);
      expect(lms.posts).toHaveLength(5);
      expect((await columns()).map(col => [col.id, col.lineitem_url])).toEqual(
        before.map(col => [col.id, col.lineitem_url])
      );
      expect((await columns()).every(col => col.gone_at)).toBe(true);
    });

    it('reads a bounded number of removed columns a run, oldest first; a failed read keeps them gone', async () => {
      const c = await course();
      const ids = [await assignment(c), await assignment(c), await assignment(c)];
      const lms = lmsFor();
      await sync(c, lms);
      const cols = await db.ltiGradeColumn.findMany({ where: { course_link_id: c.linkId } });
      const byAsg = (id: string) => cols.find(col => col.assignment_id === id)!;
      for (const [i, id] of ids.entries()) {
        await db.ltiGradeColumn.update({
          where: { id: byAsg(id).id },
          data: { gone_at: new Date(Date.now() - (10 - i) * 60_000) },
        });
      }
      lms.removed = new Set(lms.items.map(i => i.id));
      // A clock a millisecond on at each reading, so two columns moved to the
      // back in one run never share a time.
      let tick = Date.now();
      const run = () =>
        gb.syncCourseLink(c.linkId, {
          agsSeams: fakeLms(c, lms) as never,
          now: () => new Date(++tick),
          __testOnly: { goneRecheckLimit: 2 },
        });
      await run();
      expect(lms.itemReads).toEqual([byAsg(ids[0]!).lineitem_url, byAsg(ids[1]!).lineitem_url]);
      lms.itemReads = [];
      await run();
      expect(lms.itemReads).toEqual([byAsg(ids[2]!).lineitem_url, byAsg(ids[0]!).lineitem_url]);

      // The LMS cannot be read: nothing is restored, the run goes on, its other steps stand.
      lms.removed = new Set();
      lms.itemStatus = 500;
      lms.itemReads = [];
      const failed = await run();
      expect(failed.columnsRestored).toBe(0);
      expect(lms.itemReads).toHaveLength(1);
      expect(
        await db.ltiGradeColumn.count({ where: { course_link_id: c.linkId, gone_at: null } })
      ).toBe(0);

      // Gradebook sync off: no column is read.
      lms.itemStatus = undefined;
      lms.itemStatusOf = undefined;
      lms.itemReads = [];
      await db.ltiCourseLink.update({ where: { id: c.linkId }, data: { gradebook_sync: false } });
      await gb.syncCourseLink(c.linkId, { agsSeams: fakeLms(c, lms) as never });
      expect(lms.itemReads).toEqual([]);
    });

    it('a column whose read fails moves to the back, so the link’s other removed columns are read', async () => {
      const c = await course();
      const ids = [await assignment(c), await assignment(c)];
      const lms = lmsFor();
      await sync(c, lms);
      const cols = await db.ltiGradeColumn.findMany({ where: { course_link_id: c.linkId } });
      const [broken, other] = ids.map(id => cols.find(col => col.assignment_id === id)!);
      for (const [i, col] of [broken!, other!].entries()) {
        await db.ltiGradeColumn.update({
          where: { id: col.id },
          data: { gone_at: new Date(Date.now() - (10 - i) * 60_000) },
        });
      }
      // The oldest one's read keeps failing; the other was restored in Canvas.
      lms.itemStatusOf = new Map([[broken!.lineitem_url, 403]]);
      lms.itemReads = [];
      const first = await sync(c, lms);
      expect(lms.itemReads).toEqual([broken!.lineitem_url]);
      expect(first.columnsRestored).toBe(0);
      lms.itemReads = [];
      const second = await sync(c, lms);
      expect(lms.itemReads[0]).toBe(other!.lineitem_url);
      expect(second.columnsRestored).toBe(1);
      expect(await db.ltiGradeColumn.findUniqueOrThrow({ where: { id: other!.id } })).toMatchObject(
        { gone_at: null }
      );
      expect(
        (await db.ltiGradeColumn.findUniqueOrThrow({ where: { id: broken!.id } })).gone_at
      ).not.toBeNull();
    });

    it('a failed write moving a column whose read failed ends the rechecks, not the course sync', async () => {
      const c = await course();
      await assignment(c);
      const lms = lmsFor();
      await sync(c, lms);
      const [col] = await db.ltiGradeColumn.findMany({ where: { course_link_id: c.linkId } });
      await db.ltiGradeColumn.update({
        where: { id: col!.id },
        data: { gone_at: new Date(Date.now() - 60_000) },
      });
      lms.itemStatusOf = new Map([[col!.lineitem_url, 500]]);
      // A new assignment, so the run's later steps have a column to make.
      await assignment(c);
      // The database refuses moving that column's removal time.
      const fn = `refuse_move_${suite}`;
      await db.$executeRawUnsafe(
        `CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN
           IF NEW.id = '${col!.id}' AND OLD.gone_at IS NOT NULL AND NEW.gone_at IS NOT NULL
           THEN RAISE EXCEPTION 'refused'; END IF;
           RETURN NEW; END $$ LANGUAGE plpgsql`
      );
      await db.$executeRawUnsafe(
        `CREATE TRIGGER ${fn} BEFORE UPDATE ON lti_grade_columns
           FOR EACH ROW EXECUTE FUNCTION ${fn}()`
      );
      let report;
      try {
        report = await sync(c, lms);
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER ${fn} ON lti_grade_columns`);
        await db.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
      }
      expect(report).toMatchObject({ columnsRestored: 0, columnsMade: 1, error: null });
    });

    it('a failed restore ends the rechecks, not the course sync; the columns restored before it count', async () => {
      const c = await course();
      const ids = [await assignment(c), await assignment(c)];
      const lms = lmsFor();
      await sync(c, lms);
      const cols = await db.ltiGradeColumn.findMany({ where: { course_link_id: c.linkId } });
      const [first, second] = ids.map(id => cols.find(col => col.assignment_id === id)!);
      for (const [i, col] of [first!, second!].entries()) {
        await db.ltiGradeColumn.update({
          where: { id: col.id },
          data: { gone_at: new Date(Date.now() - (10 - i) * 60_000) },
        });
      }
      // Both were restored in Canvas; a new assignment gives the later steps a column to make.
      await assignment(c);
      // The database refuses restoring the second column.
      const fn = `refuse_restore_${suite}`;
      await db.$executeRawUnsafe(
        `CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN
           IF NEW.id = '${second!.id}' AND OLD.gone_at IS NOT NULL AND NEW.gone_at IS NULL
           THEN RAISE EXCEPTION 'refused'; END IF;
           RETURN NEW; END $$ LANGUAGE plpgsql`
      );
      await db.$executeRawUnsafe(
        `CREATE TRIGGER ${fn} BEFORE UPDATE ON lti_grade_columns
           FOR EACH ROW EXECUTE FUNCTION ${fn}()`
      );
      let report;
      try {
        report = await sync(c, lms);
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER ${fn} ON lti_grade_columns`);
        await db.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
      }
      expect(report).toMatchObject({ columnsRestored: 1, columnsMade: 1, error: null });
      expect(await db.ltiGradeColumn.findUniqueOrThrow({ where: { id: first!.id } })).toMatchObject(
        { gone_at: null }
      );
      expect(
        (await db.ltiGradeColumn.findUniqueOrThrow({ where: { id: second!.id } })).gone_at
      ).not.toBeNull();
    });

    it('a column the LMS made as gradebook sync went off is kept, and gets no target', async () => {
      const c = await course();
      await assignment(c);
      const a = await user('off-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'o-a');
      const lms = lmsFor([learner('o-a')]);
      const seams = fakeLms(c, lms);
      const report = await gb.syncCourseLink(c.linkId, {
        agsSeams: {
          ...seams,
          send: async (url: URL, pinned: unknown, init: { method: string; body?: string }) => {
            const answer = await seams.send(url, pinned, init);
            // Turned off while the LMS makes the column.
            if (init.method === 'POST' && url.pathname.endsWith('/line_items')) {
              await db.ltiCourseLink.update({
                where: { id: c.linkId },
                data: { gradebook_sync: false },
              });
            }
            return answer;
          },
        } as never,
      });
      expect(report.columnsMade).toBe(1);
      expect(await db.ltiGradeColumn.count({ where: { course_link_id: c.linkId } })).toBe(1);
      expect(report.targetsMade).toBe(0);
      expect(await columnTargets(c)).toHaveLength(0);
    });

    it('no column for an assignment a learner launched there; targets for matched accepted students', async () => {
      const c = await course();
      const placedAsg = await assignment(c);
      const colAsg = await assignment(c);
      const a = await user('col-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'c-a');
      const pending = await user('col-pending');
      await enrol(c.classroomId, pending, 'STUDENT', false);
      await pairWith(c, pending, 'c-p');
      // a launched placedAsg as an LMS item.
      await db.ltiGradeTarget.create({
        data: {
          user_id: a,
          user_key: keyOf(c, 'c-a'),
          lms_user_id: 'c-a',
          course_link_id: c.linkId,
          resource_link_id: `rl-${next()}`,
          lineitem_url: `${c.origin}/api/lti/courses/1/line_items/launched`,
          assignment_id: placedAsg,
        },
      });
      const report = await sync(c, lmsFor([learner('c-a'), learner('c-p')]));
      expect(report.columnsMade).toBe(1);
      const targets = await columnTargets(c);
      expect(targets.map(t => [t.user_id, t.assignment_id])).toEqual([[a, colAsg]]);
      expect(report.pairs).toEqual([{ assignmentId: colAsg, userId: a }]);
    });

    it('a retried run queues the targets nothing was sent to yet; a first run only those it made', async () => {
      const c = await course();
      const asg = await assignment(c);
      const a = await user('rq-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'rq-a');
      const lms = lmsFor([learner('rq-a')]);
      expect((await sync(c, lms)).pairs).toEqual([{ assignmentId: asg, userId: a }]);
      // The pairs were lost before they were queued: a plain run makes nothing new.
      expect((await sync(c, lms)).pairs).toEqual([]);
      const retried = await gb.syncCourseLink(c.linkId, {
        agsSeams: fakeLms(c, lms) as never,
        requeueUnsent: true,
      });
      expect(retried.pairs).toEqual([{ assignmentId: asg, userId: a }]);
      const [t] = await columnTargets(c);
      await db.ltiGradeTarget.update({
        where: { id: t!.id },
        data: { last_sent_at: new Date(), last_score_sent: 50 },
      });
      expect(
        (
          await gb.syncCourseLink(c.linkId, {
            agsSeams: fakeLms(c, lms) as never,
            requeueUnsent: true,
          })
        ).pairs
      ).toEqual([]);
    });

    it('a launch after the column wins: the column target is skipped as placed_item, then deleted', async () => {
      const c = await course();
      const asg = await assignment(c);
      const a = await user('late-launch');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'l-a');
      await sync(c, lmsFor([learner('l-a')]));
      const [colTarget] = await columnTargets(c);
      expect(colTarget).toBeDefined();
      await db.ltiGradeTarget.create({
        data: {
          user_id: a,
          user_key: `${keyOf(c, 'l-a')}`,
          lms_user_id: 'l-a',
          course_link_id: c.linkId,
          resource_link_id: `rl-${next()}`,
          lineitem_url: `${c.origin}/api/lti/courses/1/line_items/launched`,
          assignment_id: asg,
        },
      });
      const post = vi.fn(async () => ({ posted: true as const }));
      const outcomes = await passback.syncGradePair(
        { assignmentId: asg, userId: a },
        { post: post as never }
      );
      expect(outcomes.find(o => o.targetId === colTarget!.id)).toMatchObject({
        result: 'skipped',
        reason: 'placed_item',
      });
      await sync(c, lmsFor([learner('l-a')]));
      expect(await columnTargets(c)).toHaveLength(0);
    });

    it('a launch target whose line item is gone: the column takes over, and a live relaunch wins again', async () => {
      const c = await course();
      const asg = await assignment(c);
      const a = await user('gone-launch');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'gl-a');
      const launchData = (lineitem: string) => ({
        user_id: a,
        user_key: keyOf(c, 'gl-a'),
        lms_user_id: 'gl-a',
        course_link_id: c.linkId,
        resource_link_id: `rl-${next()}`,
        lineitem_url: `${c.origin}/api/lti/courses/1/line_items/${lineitem}`,
        assignment_id: asg,
      });
      const first = await db.ltiGradeTarget.create({ data: launchData('first') });
      // Placed in the course: no column while the item is there.
      expect((await sync(c, lmsFor([learner('gl-a')]))).columnsMade).toBe(0);
      await db.ltiGradeTarget.update({
        where: { id: first.id },
        data: { refused_score: 0, refused_at: new Date(), refused_reason: 'gone' },
      });
      const report = await sync(c, lmsFor([learner('gl-a')]));
      expect(report.columnsMade).toBe(1);
      expect(report.pairs).toEqual([{ assignmentId: asg, userId: a }]);
      const [colTarget] = await columnTargets(c);
      expect(colTarget).toMatchObject({ user_id: a, assignment_id: asg });
      const post = vi.fn(async () => ({ posted: true as const }));
      const before = await passback.syncGradePair(
        { assignmentId: asg, userId: a },
        { post: post as never }
      );
      expect(before.find(o => o.targetId === colTarget!.id)?.reason).not.toBe('placed_item');
      expect(before.find(o => o.targetId === first.id)).toMatchObject({
        result: 'skipped',
        reason: 'line_item_gone',
      });

      // A relaunch from a new LMS item: its live target wins again.
      await db.ltiGradeTarget.create({ data: launchData('second') });
      const after = await passback.syncGradePair(
        { assignmentId: asg, userId: a },
        { post: post as never }
      );
      expect(after.find(o => o.targetId === colTarget!.id)).toMatchObject({
        result: 'skipped',
        reason: 'placed_item',
      });
      await sync(c, lmsFor([learner('gl-a')]));
      expect(await columnTargets(c)).toHaveLength(0);
    });

    it('gradebook sync off keeps the column targets, sends nothing through them, and on again keeps what each was sent', async () => {
      const c = await course();
      const asg = await assignment(c);
      const a = await user('off-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'o-a');
      await sync(c, lmsFor([learner('o-a')]));
      const [t] = await columnTargets(c);
      const sentAt = new Date('2026-12-01T00:00:00Z');
      await db.ltiGradeTarget.update({
        where: { id: t!.id },
        data: { last_score_sent: 80, last_sent_at: sentAt },
      });

      const result = await gb.setCourseLinkGradebookSync(
        {
          linkId: c.linkId,
          classroomId: c.classroomId,
          on: false,
          actor: actor(c.ownerId),
        },
        { trigger: vi.fn(), configured: () => true }
      );
      expect(result.changed).toBe(true);
      expect(await columnTargets(c)).toHaveLength(1);
      const row = await db.auditLog.findFirstOrThrow({
        where: {
          classroom_id: c.classroomId,
          resource_type: 'LTI_CONNECTION',
          resource_id: c.linkId,
        },
      });
      expect(row.data).toMatchObject({ field: 'gradebook_sync', value: false });
      expect(row.data).not.toHaveProperty('targets_deleted');

      const post = vi.fn(async () => ({ posted: true as const }));
      const outcomes = await passback.syncGradePair(
        { assignmentId: asg, userId: a },
        { post: post as never }
      );
      expect(outcomes).toEqual([{ targetId: t!.id, result: 'skipped', reason: 'sync_off' }]);
      expect(post).not.toHaveBeenCalled();

      // A run while off (a Classmoji-accounts class's roster) makes none and keeps it.
      const off = await gb.syncCourseLink(c.linkId, {
        agsSeams: fakeLms(c, lmsFor([learner('o-a')])) as never,
      });
      expect(off).toMatchObject({ targetsMade: 0, targetsDeleted: 0 });

      await gb.setCourseLinkGradebookSync(
        {
          linkId: c.linkId,
          classroomId: c.classroomId,
          on: true,
          actor: actor(c.ownerId),
        },
        { trigger: vi.fn(async () => ({})), configured: () => true }
      );
      await sync(c, lmsFor([learner('o-a')]));
      const [kept] = await columnTargets(c);
      expect(kept).toMatchObject({
        id: t!.id,
        last_score_sent: 80,
        last_sent_at: sentAt,
      });
    });

    it('turning it on names why it started no sync', async () => {
      const on = async (
        c: Course,
        opts: { trigger?: () => Promise<unknown>; configured?: () => boolean } = {}
      ) =>
        gb.setCourseLinkGradebookSync(
          { linkId: c.linkId, classroomId: c.classroomId, on: true, actor: actor(c.ownerId) },
          {
            trigger: (opts.trigger ?? (async () => ({}))) as never,
            configured: opts.configured ?? (() => true),
          }
        );
      const unconfigured = await course({ gradebook: false });
      expect(await on(unconfigured, { configured: () => false })).toMatchObject({
        started: false,
        notStarted: 'not_configured',
      });
      const failing = await course({ gradebook: false });
      expect(
        await on(failing, {
          trigger: async () => {
            throw new Error('trigger down');
          },
        })
      ).toMatchObject({
        started: false,
        notStarted: 'start_failed',
        syncNote: gb.GRADEBOOK_SYNC_NOT_STARTED.start_failed,
      });
      const unapproved = await course({ gradebook: false });
      await db.ltiCourseLink.update({
        where: { id: unapproved.linkId },
        data: { approved_at: null },
      });
      expect(await on(unapproved)).toMatchObject({
        started: false,
        notStarted: 'not_set_up',
        syncNote: gb.GRADEBOOK_SYNC_NOT_STARTED.not_set_up,
      });
    });

    it('turning it on starts a course sync; another classroom’s link is answered as missing', async () => {
      const c = await course({ gradebook: false });
      const other = await course();
      const trigger = vi.fn(async () => ({}));
      const on = await gb.setCourseLinkGradebookSync(
        {
          linkId: c.linkId,
          classroomId: c.classroomId,
          on: true,
          actor: actor(c.ownerId),
        },
        { trigger, configured: () => true }
      );
      expect(on).toMatchObject({ changed: true, started: true });
      const onRow = await db.auditLog.findFirstOrThrow({
        where: { classroom_id: c.classroomId, resource_type: 'LTI_CONNECTION' },
      });
      expect(onRow.data).toMatchObject({ value: true, started: true });
      expect(trigger).toHaveBeenCalledWith(
        { courseLinkId: c.linkId },
        expect.objectContaining({ concurrencyKey: `lti-course:${c.linkId}` })
      );
      await expect(
        gb.setCourseLinkGradebookSync(
          {
            linkId: other.linkId,
            classroomId: c.classroomId,
            on: false,
            actor: actor(c.ownerId),
          },
          { trigger, configured: () => true }
        )
      ).rejects.toMatchObject({ code: 'not_found', foreign: true });
      const coursera = await course({ kind: 'coursera', gradebook: false });
      await expect(
        gb.setCourseLinkGradebookSync(
          {
            linkId: coursera.linkId,
            classroomId: coursera.classroomId,
            on: true,
            actor: null,
          },
          { trigger, configured: () => true }
        )
      ).rejects.toMatchObject({ code: 'not_canvas' });
    });
  });

  // ─── Staff matches ─────────────────────────────────────────────────────────

  describe('staff matches', () => {
    async function proposed() {
      const c = await course();
      const asg = await assignment(c);
      const s = await user('prop', {
        name: 'Grace Hopper',
        email: `grace-${next()}@school.test`,
      });
      await enrol(c.classroomId, s);
      const email = (await db.user.findUniqueOrThrow({ where: { id: s } })).email;
      await sync(c, lmsFor([learner('p-1', { name: 'Grace Hopper', email })]));
      const [row] = await rosterRows(c);
      return { c, asg, s, row: row! };
    }

    it('confirming a proposal matches, makes and queues its targets, and writes an ids-only row', async () => {
      const { c, asg, s, row } = await proposed();
      expect(row.match).toBe('proposed');
      const result = await gb.matchRosterMember({
        classroomId: c.classroomId,
        memberId: row.id,
        change: { kind: 'confirm' },
        callerId: c.ownerId,
        actor: actor(c.ownerId),
      });
      expect(result.changed).toBe(true);
      const after = await db.ltiRosterMember.findUniqueOrThrow({
        where: { id: row.id },
      });
      expect(after).toMatchObject({
        match: 'confirmed',
        matched_user_id: s,
        confirmed_by: c.ownerId,
        email: null,
      });
      expect((await columnTargets(c)).map(t => [t.user_id, t.assignment_id])).toEqual([[s, asg]]);
      expect(queued).toEqual([{ assignmentId: asg, userIds: [s] }]);
      const audit = await db.auditLog.findFirstOrThrow({
        where: {
          classroom_id: c.classroomId,
          resource_type: 'LTI_ROSTER',
          resource_id: s,
        },
      });
      expect(audit.data).toMatchObject({
        change: 'confirm',
        member_id: row.id,
      });
      expect(JSON.stringify(audit.data)).not.toMatch(/@|Grace/);

      // The next pull keeps staff's match.
      await sync(c, lmsFor([learner('p-1', { name: 'Grace Hopper' })]));
      expect((await rosterRows(c))[0]).toMatchObject({
        match: 'confirmed',
        matched_user_id: s,
      });

      // Unmatching deletes the targets.
      await gb.matchRosterMember({
        classroomId: c.classroomId,
        memberId: row.id,
        change: { kind: 'unmatch' },
        callerId: c.ownerId,
        actor: actor(c.ownerId),
      });
      expect(await columnTargets(c)).toHaveLength(0);
    });

    it('refuses a launch’s match, a non-student, a student matched elsewhere; X vs Y', async () => {
      const { c, row } = await proposed();
      const launched = await user('ml');
      await enrol(c.classroomId, launched);
      await pairWith(c, launched, 'm-l');
      await sync(c, lmsFor([learner('p-1'), learner('m-l')]));
      const launchRow = (await rosterRows(c)).find(r => r.lms_user_id === 'm-l')!;
      const call = (
        memberId: string,
        change: Parameters<typeof gb.matchRosterMember>[0]['change'],
        classroomId = c.classroomId
      ) =>
        gb.matchRosterMember({
          classroomId,
          memberId,
          change,
          callerId: c.ownerId,
          actor: actor(c.ownerId),
        });
      await expect(call(launchRow.id, { kind: 'unmatch' })).rejects.toMatchObject({
        code: 'launch_match',
      });
      const outsider = await user('m-outsider');
      await expect(call(row.id, { kind: 'pick', userId: outsider })).rejects.toMatchObject({
        code: 'not_a_student',
      });
      await expect(call(row.id, { kind: 'pick', userId: launched })).rejects.toMatchObject({
        code: 'already_matched',
      });
      const y = await course();
      await expect(call(row.id, { kind: 'confirm' }, y.classroomId)).rejects.toMatchObject({
        code: 'not_found',
        foreign: true,
      });
      // A student of Y cannot be picked for X's row.
      const yStudent = await user('y-student');
      await enrol(y.classroomId, yStudent);
      await expect(call(row.id, { kind: 'pick', userId: yStudent })).rejects.toMatchObject({
        code: 'not_a_student',
      });
    });

    describe('an LMS-only classroom: a learner who opened the class as a launch-only account', () => {
      /** Launch-only A paired with the row's key; staff-added B shares the LMS name: a conflict. */
      async function launchPairConflict() {
        const c = await course({ accounts: 'lms_only' });
        const asg = await assignment(c);
        const a = await user('lp-a', { name: `Ada Lovelace ${suite}`, launchOnly: true });
        await enrol(c.classroomId, a);
        await pairWith(c, a, 'lp-1');
        const b = await user('lp-b', { name: `Ada Lovelace ${suite}` });
        await enrol(c.classroomId, b);
        const lms = lmsFor([learner('lp-1', { name: `Ada Lovelace ${suite}` })]);
        await sync(c, lms);
        const [row] = await rosterRows(c);
        expect(row).toMatchObject({ match: 'conflict' });
        expect([...row!.candidate_user_ids].sort()).toEqual([a, b].sort());
        return { c, asg, a, b, lms, row: row! };
      }
      const pick = (c: Course, memberId: string, userId: string) =>
        gb.matchRosterMember({
          classroomId: c.classroomId,
          memberId,
          change: { kind: 'pick', userId },
          callerId: c.ownerId,
          actor: actor(c.ownerId),
        });

      it('staff picking that account stands across course syncs, with its column target', async () => {
        const { c, asg, a, lms, row } = await launchPairConflict();
        await pick(c, row.id, a);
        const confirmed = {
          match: 'confirmed',
          matched_user_id: a,
          confirmed_by: c.ownerId,
        };
        expect(await db.ltiRosterMember.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject(
          confirmed
        );
        const [t] = await columnTargets(c);
        expect(t).toMatchObject({ user_id: a, assignment_id: asg });

        // A second course sync keeps the pick and the target.
        const again = await sync(c, lms);
        expect(again.targetsDeleted).toBe(0);
        expect(await db.ltiRosterMember.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject(
          confirmed
        );
        expect((await columnTargets(c)).map(x => x.id)).toEqual([t!.id]);
        // Its sends are not refused as unmatched.
        const outcomes = await passback.syncGradePair(
          { assignmentId: asg, userId: a },
          { post: vi.fn(async () => ({ posted: true as const })) as never }
        );
        expect(outcomes).toEqual([{ targetId: t!.id, result: 'skipped', reason: 'unreleased' }]);
      });

      it('a pick of anyone else is refused, naming the account the learner opened the class as', async () => {
        const { c, b, row } = await launchPairConflict();
        const refused = pick(c, row.id, b);
        await expect(refused).rejects.toMatchObject({ code: 'launch_paired' });
        await expect(refused).rejects.toThrow(
          `opened the class from the LMS as Ada Lovelace ${suite}`
        );
        expect(await db.ltiRosterMember.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject(
          {
            match: 'conflict',
            matched_user_id: null,
            confirmed_at: null,
          }
        );
        expect(await columnTargets(c)).toHaveLength(0);
      });

      it('names no one when that account is no member of the classroom', async () => {
        const { c, a, b, row } = await launchPairConflict();
        await db.classroomMembership.deleteMany({
          where: { classroom_id: c.classroomId, user_id: a },
        });
        const refused = pick(c, row.id, b);
        await expect(refused).rejects.toMatchObject({
          code: 'launch_paired',
          message: new gb.LtiGradebookRefusal('launch_paired').message,
        });
        await expect(refused).rejects.not.toThrow(`Ada Lovelace ${suite}`);
      });
    });
  });

  // ─── Reads ─────────────────────────────────────────────────────────────────

  describe('reads', () => {
    it('only accepted OWNER and TEACHER read; only the OWNER gets the email', async () => {
      const c = await course();
      const teacher = await user('t');
      await enrol(c.classroomId, teacher, 'TEACHER');
      const pendingTeacher = await user('pt');
      await enrol(c.classroomId, pendingTeacher, 'TEACHER', false);
      const assistant = await user('as');
      await enrol(c.classroomId, assistant, 'ASSISTANT');
      expect(
        await gb.rosterViewer({
          classroomId: c.classroomId,
          userId: c.ownerId,
        })
      ).toEqual({
        role: 'OWNER',
        canRead: true,
        isOwner: true,
      });
      expect(await gb.rosterViewer({ classroomId: c.classroomId, userId: teacher })).toMatchObject({
        role: 'TEACHER',
        isOwner: false,
      });
      for (const id of [pendingTeacher, assistant]) {
        expect(await gb.rosterViewer({ classroomId: c.classroomId, userId: id })).toMatchObject({
          canRead: false,
        });
      }
      // A TEACHER of Y reads nothing of X.
      const y = await course();
      const yTeacher = await user('yt');
      await enrol(y.classroomId, yTeacher, 'TEACHER');
      expect(
        (
          await gb.rosterViewer({
            classroomId: c.classroomId,
            userId: yTeacher,
          })
        ).canRead
      ).toBe(false);

      await sync(c, lmsFor([learner('r-1', { name: 'Ro', email: `ro-${suite}@lms.test` })]));
      const asOwner = await gb.rosterForStaff({
        classroomId: c.classroomId,
        viewer: await gb.rosterViewer({
          classroomId: c.classroomId,
          userId: c.ownerId,
        }),
      });
      expect(asOwner.rows[0]).toMatchObject({
        lms_name: 'Ro',
        lms_email: `ro-${suite}@lms.test`,
      });
      const asTeacher = await gb.rosterForStaff({
        classroomId: c.classroomId,
        viewer: await gb.rosterViewer({
          classroomId: c.classroomId,
          userId: teacher,
        }),
      });
      expect(asTeacher.rows[0]).toMatchObject({ lms_name: 'Ro' });
      expect(JSON.stringify(asTeacher)).not.toContain('@');
      const asAssistant = await gb.rosterForStaff({
        classroomId: c.classroomId,
        viewer: await gb.rosterViewer({
          classroomId: c.classroomId,
          userId: assistant,
        }),
      });
      expect(asAssistant.rows).toHaveLength(0);
      // X's listing never holds Y's rows.
      await sync(y, lmsFor([learner('r-y', { name: 'Why' })]));
      const xRows = await gb.rosterForStaff({
        classroomId: c.classroomId,
        viewer: viewer('OWNER'),
      });
      expect(xRows.rows.map(r => r.lms_name)).toEqual(['Ro']);
    });

    it('same-named people carry what tells them apart: a login, and a masked email for the OWNER only', async () => {
      const c = await course();
      const withLogin = await user('twin-a', {
        name: 'Alan Turing',
        email: `alan-a-${suite}@school.test`,
      });
      await db.account.create({
        data: {
          user_id: withLogin,
          provider_id: 'github',
          account_id: `gh-${next()}`,
          username: `aturing-${suite}`,
        },
      });
      const noLogin = await user('twin-b', {
        name: 'Alan Turing',
        email: `alan-b-${suite}@school.test`,
      });
      await enrol(c.classroomId, withLogin);
      await enrol(c.classroomId, noLogin);
      await sync(c, lmsFor([learner('tw-1', { name: 'Alan Turing' })]));
      const [row] = await rosterRows(c);
      await db.ltiRosterMember.update({
        where: { id: row!.id },
        data: { match: 'conflict', candidate_user_ids: [withLogin, noLogin] },
      });

      const owner = await gb.rosterForStaff({
        classroomId: c.classroomId,
        viewer: viewer('OWNER'),
      });
      expect(owner.rows[0]!.candidates).toEqual([
        { id: withLogin, name: 'Alan Turing', login: `aturing-${suite}`, email: 'al…@school.test' },
        { id: noLogin, name: 'Alan Turing', login: null, email: 'al…@school.test' },
      ]);
      const teacher = await gb.rosterForStaff({
        classroomId: c.classroomId,
        viewer: viewer('TEACHER'),
      });
      expect(teacher.rows[0]!.candidates).toEqual([
        { id: withLogin, name: 'Alan Turing', login: `aturing-${suite}` },
        { id: noLogin, name: 'Alan Turing', login: null },
      ]);
      expect(JSON.stringify(teacher)).not.toContain('@');

      // The pick list carries the same.
      const forOwner = await gb.matchableStudents(c.classroomId, { withEmails: true });
      expect(forOwner.find(p => p.id === noLogin)).toEqual({
        id: noLogin,
        name: 'Alan Turing',
        login: null,
        email: 'al…@school.test',
      });
      const forTeacher = await gb.matchableStudents(c.classroomId);
      expect(forTeacher.find(p => p.id === withLogin)).toEqual({
        id: withLogin,
        name: 'Alan Turing',
        login: `aturing-${suite}`,
      });
      expect(JSON.stringify(forTeacher)).not.toContain('@');
    });

    it('a student with a pending invite is pickable, and the match says it sends once they accept', async () => {
      const c = await course();
      await assignment(c);
      const pending = await user('pend-a');
      await enrol(c.classroomId, pending, 'STUDENT', false);
      const accepted = await user('pend-b');
      await enrol(c.classroomId, accepted);
      await sync(c, lmsFor([learner('pe-a'), learner('pe-b')]));
      expect((await gb.matchableStudents(c.classroomId)).map(p => p.id)).toContain(pending);
      for (const [sub, userId] of [
        ['pe-a', pending],
        ['pe-b', accepted],
      ] as const) {
        const row = (await rosterRows(c)).find(r => r.lms_user_id === sub)!;
        await gb.matchRosterMember({
          classroomId: c.classroomId,
          memberId: row.id,
          change: { kind: 'pick', userId },
          callerId: c.ownerId,
          actor: actor(c.ownerId),
        });
      }
      const { rows } = await gb.rosterForStaff({
        classroomId: c.classroomId,
        viewer: viewer('TEACHER'),
      });
      const of = (userId: string) => rows.find(r => r.student?.id === userId)!;
      expect(of(pending)).toMatchObject({ match: 'confirmed', invite_pending: true });
      expect(of(accepted)).toMatchObject({ match: 'confirmed', invite_pending: false });
      // Nothing goes to the pending student's column until they accept.
      await sync(c, lmsFor([learner('pe-a'), learner('pe-b')]));
      expect((await columnTargets(c)).map(t => t.user_id)).toEqual([accepted]);
    });

    it('the sync state lists only current accepted students’ targets of this classroom', async () => {
      const c = await course();
      const asg = await assignment(c);
      const a = await user('st-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'st-a');
      const b = await user('st-b');
      await enrol(c.classroomId, b);
      await pairWith(c, b, 'st-b');
      await sync(c, lmsFor([learner('st-a'), learner('st-b')]));
      const targets = await columnTargets(c);
      await db.ltiGradeTarget.update({
        where: { id: targets.find(t => t.user_id === a)!.id },
        data: {
          refused_score: 40,
          refused_at: new Date(),
          last_score_sent: 30,
          last_sent_at: new Date(),
        },
      });
      // b leaves the class: their target is not listed.
      await db.classroomMembership.deleteMany({
        where: { classroom_id: c.classroomId, user_id: b },
      });
      const status = await gb.gradeSyncStatus({
        classroomId: c.classroomId,
        viewer: viewer('TEACHER'),
      });
      expect(status.rows).toHaveLength(1);
      expect(status.rows[0]).toMatchObject({
        source: 'column',
        assignment: { id: asg },
        student: { id: a },
        last_score_sent: 30,
        refused_score: 40,
      });
      const refused = await gb.gradeSyncStatus({
        classroomId: c.classroomId,
        viewer: viewer('OWNER'),
        refusedOnly: true,
      });
      expect(refused.rows).toHaveLength(1);
      const y = await course();
      // The course link filter applies to the rows.
      const byLink = (courseLinkId: string) =>
        gb
          .gradeSyncStatus({ classroomId: c.classroomId, viewer: viewer('OWNER'), courseLinkId })
          .then(r => r.rows.length);
      expect(await byLink(c.linkId)).toBe(1);
      expect(await byLink(y.linkId)).toBe(0);
      expect(
        (
          await gb.gradeSyncStatus({
            classroomId: y.classroomId,
            viewer: viewer('OWNER'),
          })
        ).rows
      ).toHaveLength(0);
      expect(
        (
          await gb.gradeSyncStatus({
            classroomId: c.classroomId,
            viewer: { role: null, canRead: false, isOwner: false },
          })
        ).rows
      ).toHaveLength(0);
    });
  });

  // ─── Sync now ──────────────────────────────────────────────────────────────

  describe('sync now', () => {
    it('refuses another classroom’s link and one that does not sync; one row once Trigger took it', async () => {
      const c = await course();
      const y = await course();
      const off = await course({ gradebook: false });
      const trigger = vi.fn(async () => ({}));
      const ask = (classroomId: string, courseLinkId: string) =>
        gb.requestCourseSync(
          { classroomId, courseLinkId, actor: actor(c.ownerId) },
          { trigger, configured: () => true }
        );
      await expect(ask(c.classroomId, y.linkId)).rejects.toMatchObject({
        foreign: true,
      });
      await expect(ask(off.classroomId, off.linkId)).rejects.toMatchObject({
        code: 'not_eligible',
      });
      expect(await ask(c.classroomId, c.linkId)).toMatchObject({
        requested: true,
      });
      expect(trigger).toHaveBeenCalledWith(
        { courseLinkId: c.linkId },
        { concurrencyKey: `lti-course:${c.linkId}` }
      );
      const rows = () =>
        db.auditLog.count({
          where: {
            classroom_id: c.classroomId,
            resource_type: 'LTI_ROSTER',
            resource_id: c.linkId,
          },
        });
      expect(await rows()).toBe(1);
    });

    it('a repeat within the minute starts nothing and writes no row; a failed start does not count', async () => {
      const c = await course();
      const failing = vi.fn(async () => {
        throw new Error('trigger down');
      });
      const trigger = vi.fn(async () => ({ id: 'run' }));
      const ask = (t: typeof trigger | typeof failing) =>
        gb.requestCourseSync(
          {
            classroomId: c.classroomId,
            courseLinkId: c.linkId,
            actor: actor(c.ownerId),
          },
          { trigger: t as never, configured: () => true }
        );
      await expect(ask(failing)).rejects.toMatchObject({
        name: 'CourseSyncNotStarted',
        cause: { message: 'trigger down' },
      });
      expect(await ask(trigger)).toMatchObject({ repeated: false });
      expect(await ask(trigger)).toMatchObject({ repeated: true });
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(
        await db.auditLog.count({
          where: {
            classroom_id: c.classroomId,
            resource_type: 'LTI_ROSTER',
            resource_id: c.linkId,
          },
        })
      ).toBe(1);
    });
  });

  describe('make a removed column again', () => {
    /** A syncing course with a REPO column the LMS removed, and one still there. */
    async function removedSetup() {
      const c = await course();
      const goneAsg = await assignment(c);
      const liveAsg = await assignment(c);
      const a = await user('remake-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'remake-a');
      const lms = lmsFor([learner('remake-a')]);
      await sync(c, lms);
      const cols = await db.ltiGradeColumn.findMany({ where: { course_link_id: c.linkId } });
      const gone = cols.find(col => col.assignment_id === goneAsg)!;
      const live = cols.find(col => col.assignment_id === liveAsg)!;
      await db.ltiGradeColumn.update({ where: { id: gone.id }, data: { gone_at: new Date() } });
      lms.removed = new Set([gone.lineitem_url]);
      return { c, a, lms, gone, live, goneAsg };
    }
    const remake = (
      c: Course,
      over: Partial<{ classroomId: string; courseLinkId: string; columnIds: string[] }> = {},
      trigger = vi.fn(async () => ({}))
    ) =>
      gb.remakeColumns(
        {
          classroomId: c.classroomId,
          courseLinkId: c.linkId,
          columnIds: [],
          actor: actor(c.ownerId),
          ...over,
        },
        { trigger, configured: () => true }
      );
    const linkRows = (c: Course) =>
      db.auditLog.findMany({
        where: { classroom_id: c.classroomId, resource_type: 'LTI_ROSTER', resource_id: c.linkId },
      });

    it('clears the removed column, starts a sync that makes a new one, one ids-only row', async () => {
      const { c, a, lms, gone, goneAsg } = await removedSetup();
      const before = (await linkRows(c)).length;
      const trigger = vi.fn(async () => ({}));
      expect(await remake(c, { columnIds: [gone.id] }, trigger)).toMatchObject({
        remade: 1,
        syncStarted: true,
      });
      expect(trigger).toHaveBeenCalledWith(
        { courseLinkId: c.linkId },
        { concurrencyKey: `lti-course:${c.linkId}` }
      );
      expect(await db.ltiGradeColumn.findUnique({ where: { id: gone.id } })).toBeNull();
      const rows = await linkRows(c);
      expect(rows).toHaveLength(before + 1);
      const row = rows.find(r => (r.data as { kind?: string }).kind === 'columns_remade')!;
      expect(row).toMatchObject({ action: 'UPDATE', user_id: c.ownerId });
      expect(row.data).toMatchObject({
        course_link_id: c.linkId,
        assignment_ids: [goneAsg],
        sync_started: true,
      });
      // The sync it started makes a new line item for the assignment, and its target.
      const posts = lms.posts.length;
      const report = await sync(c, lms);
      expect(report.columnsMade).toBe(1);
      expect(lms.posts).toHaveLength(posts + 1);
      const fresh = await db.ltiGradeColumn.findFirstOrThrow({
        where: { course_link_id: c.linkId, assignment_id: goneAsg },
      });
      expect(fresh.lineitem_url).not.toBe(gone.lineitem_url);
      expect(fresh.gone_at).toBeNull();
      expect(report.pairs).toContainEqual({ assignmentId: goneAsg, userId: a });
    });

    it('refuses before any change: a live column, another link’s or classroom’s, a link that does not sync', async () => {
      const { c, gone, live } = await removedSetup();
      const y = await removedSetup();
      const trigger = vi.fn(async () => ({}));
      const refusal = (over: Parameters<typeof remake>[1]) =>
        remake(c, over, trigger).catch((e: unknown) => e);
      expect(await refusal({ columnIds: [gone.id, live.id] })).toMatchObject({
        code: 'column_not_gone',
      });
      expect(await refusal({ columnIds: [y.gone.id] })).toMatchObject({
        code: 'not_found',
        foreign: true,
      });
      expect(await refusal({ columnIds: ['00000000-0000-4000-8000-000000000000'] })).toMatchObject({
        code: 'not_found',
        foreign: false,
      });
      expect(await refusal({ courseLinkId: y.c.linkId, columnIds: [y.gone.id] })).toMatchObject({
        code: 'not_found',
        foreign: true,
      });
      expect(await refusal({ columnIds: [] })).toMatchObject({ code: 'not_found' });
      // Another link of the same classroom.
      const other = await db.ltiCourseLink.create({
        data: {
          install_id: (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } }))
            .install_id,
          platform_id: c.platform.id,
          course_key: `other-${next()}`,
          classroom_id: c.classroomId,
          approved_at: new Date(),
          learner_accounts: 'lms_only',
          gradebook_sync: true,
        },
      });
      expect(await refusal({ courseLinkId: other.id, columnIds: [gone.id] })).toMatchObject({
        code: 'not_found',
        foreign: false,
      });
      await db.ltiCourseLink.update({ where: { id: c.linkId }, data: { gradebook_sync: false } });
      expect(await refusal({ columnIds: [gone.id] })).toMatchObject({ code: 'not_eligible' });
      // A class whose learners link Classmoji accounts syncs its roster without
      // gradebook sync: the refusal says to turn gradebook sync on.
      await db.classroom.update({
        where: { id: c.classroomId },
        data: { lti_learner_accounts: 'classmoji' },
      });
      const off = await refusal({ columnIds: [gone.id] });
      expect(off).toMatchObject({ code: 'gradebook_off' });
      expect((off as Error).message).toMatch(/turn it on/i);
      expect((off as Error).message).not.toMatch(/Classmoji accounts/i);
      await db.classroom.update({
        where: { id: c.classroomId },
        data: { lti_learner_accounts: 'lms_only' },
      });
      await db.ltiCourseLink.update({ where: { id: c.linkId }, data: { gradebook_sync: true } });
      // An assignment no longer shown to students gets no column again: refused.
      await db.assignment.update({
        where: { id: gone.assignment_id },
        data: { is_published: false },
      });
      expect(await refusal({ columnIds: [gone.id] })).toMatchObject({ code: 'column_not_made' });
      expect(trigger).not.toHaveBeenCalled();
      expect(
        await db.ltiGradeColumn.count({ where: { id: { in: [gone.id, live.id, y.gone.id] } } })
      ).toBe(3);
      expect(
        (await linkRows(c)).filter(r => (r.data as { kind?: string }).kind === 'columns_remade')
      ).toEqual([]);
    });

    it('starts its sync even after a sync this minute; one Trigger refused leaves the column cleared, the row says so', async () => {
      const { c, gone } = await removedSetup();
      const started = vi.fn(async () => ({}));
      await gb.requestCourseSync(
        { classroomId: c.classroomId, courseLinkId: c.linkId, actor: actor(c.ownerId) },
        { trigger: started, configured: () => true }
      );
      // That sync may have made its columns already: this one still starts.
      expect(await remake(c, { columnIds: [gone.id] }, started)).toMatchObject({
        remade: 1,
        syncStarted: true,
      });
      expect(started).toHaveBeenCalledTimes(2);
      expect(await db.ltiGradeColumn.findUnique({ where: { id: gone.id } })).toBeNull();

      const d = await removedSetup();
      const failing = vi.fn(async () => {
        throw new Error('trigger down');
      });
      expect(await remake(d.c, { columnIds: [d.gone.id] }, failing)).toMatchObject({
        remade: 1,
        syncStarted: false,
      });
      expect(await db.ltiGradeColumn.findUnique({ where: { id: d.gone.id } })).toBeNull();
      const row = (await linkRows(d.c)).find(
        r => (r.data as { kind?: string }).kind === 'columns_remade'
      )!;
      expect(row.data).toMatchObject({ sync_started: false });
      // It takes no turn of sync now.
      expect(
        await gb.requestCourseSync(
          { classroomId: d.c.classroomId, courseLinkId: d.c.linkId, actor: actor(d.c.ownerId) },
          { trigger: started, configured: () => true }
        )
      ).toMatchObject({ repeated: false });
    });

    it('the sync state lists the removed columns, with their ids, for each read', async () => {
      const { c, gone, goneAsg } = await removedSetup();
      const state = await gb.gradeSyncStatus({
        classroomId: c.classroomId,
        viewer: viewer('TEACHER'),
      });
      expect(state.removed_columns).toEqual([
        {
          id: gone.id,
          course_link_id: c.linkId,
          assignment: { id: goneAsg, title: expect.any(String) },
        },
      ]);
      expect(state.rows.find(r => r.column_id === gone.id)).toMatchObject({ column_gone: true });
      // Beside the first page only: a later page carries none.
      const later = await gb.gradeSyncStatus({
        classroomId: c.classroomId,
        viewer: viewer('TEACHER'),
        cursor: '00000000-0000-4000-8000-000000000000',
      });
      expect(later.removed_columns).toEqual([]);
      const y = await course();
      expect(
        (
          await gb.gradeSyncStatus({
            classroomId: y.classroomId,
            viewer: viewer('OWNER'),
          })
        ).removed_columns
      ).toEqual([]);
      expect(
        (
          await gb.gradeSyncStatus({
            classroomId: c.classroomId,
            viewer: viewer('OWNER'),
            assignmentId: '00000000-0000-4000-8000-000000000000',
          })
        ).removed_columns
      ).toEqual([]);
    });
  });

  describe('sync now, across a minute', () => {
    it("a start that fails after the minute turned gives back its own minute's turn, not the next", async () => {
      const c = await course();
      const minute = Math.floor(Date.now() / 60_000) * 60_000 + 60_000;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(minute + 59_000);
        const ask = (trigger: () => Promise<unknown>) =>
          gb.requestCourseSync(
            { classroomId: c.classroomId, courseLinkId: c.linkId, actor: actor(c.ownerId) },
            { trigger: trigger as never, configured: () => true }
          );
        const ok = vi.fn(async () => ({ id: 'run' }));
        // The first start fails late: by then the next minute's run has started.
        const late = vi.fn(async () => {
          vi.setSystemTime(minute + 61_000);
          expect(await ask(ok)).toMatchObject({ repeated: false });
          throw new Error('trigger down');
        });
        await expect(ask(late)).rejects.toBeInstanceOf(gb.CourseSyncNotStarted);
        // That minute's turn is taken: a third start in it is a repeat.
        expect(await ask(ok)).toMatchObject({ repeated: true });
        expect(ok).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ─── Edges ─────────────────────────────────────────────────────────────────

  describe('edges', () => {
    it('a learner first seen inactive is not kept; an unreadable member drops no one', async () => {
      const c = await course();
      const lms = lmsFor([learner('e-1', { name: 'One' }), learner('e-2', { status: 'Inactive' })]);
      await sync(c, lms);
      expect((await rosterRows(c)).map(r => r.lms_user_id)).toEqual(['e-1']);
      lms.members = [{ name: 'no user id', roles: [LEARNER] }];
      const report = await sync(c, lms);
      expect(report.complete).toBe(false);
      expect(report.roster.deleted).toBe(0);
      expect(await rosterRows(c)).toHaveLength(1);
    });

    it("a launch that pairs staff's LMS user with another student matches that student, and the targets follow", async () => {
      const c = await course();
      const asg = await assignment(c);
      const s = await user('cf-s');
      await enrol(c.classroomId, s);
      await sync(c, lmsFor([learner('cf-1', { name: 'Cee' })]));
      const [row] = await rosterRows(c);
      await gb.matchRosterMember({
        classroomId: c.classroomId,
        memberId: row!.id,
        change: { kind: 'pick', userId: s },
        callerId: c.ownerId,
        actor: actor(c.ownerId),
      });
      expect(await columnTargets(c)).toHaveLength(1);
      const other = await user('cf-other');
      await enrol(c.classroomId, other);
      await pairWith(c, other, 'cf-1');
      await sync(c, lmsFor([learner('cf-1', { name: 'Cee' })]));
      expect((await rosterRows(c))[0]).toMatchObject({
        match: 'launch',
        matched_user_id: other,
        confirmed_by: null,
      });
      expect((await columnTargets(c)).map(t => [t.user_id, t.assignment_id])).toEqual([
        [other, asg],
      ]);
    });

    it("staff's match is set aside, and stays so, once its student launches as another LMS user", async () => {
      const c = await course();
      const asg = await assignment(c);
      const u1 = await user('held-u1');
      await enrol(c.classroomId, u1);
      const lms = lmsFor([learner('k-1', { name: 'One' }), learner('k-2', { name: 'Two' })]);
      await sync(c, lms);
      const k1 = (await rosterRows(c)).find(r => r.lms_user_id === 'k-1')!;
      await gb.matchRosterMember({
        classroomId: c.classroomId,
        memberId: k1.id,
        change: { kind: 'pick', userId: u1 },
        callerId: c.ownerId,
        actor: actor(c.ownerId),
      });
      const [t1] = await columnTargets(c);
      expect(t1).toMatchObject({ user_id: u1, lms_user_id: 'k-1' });

      // u1 launches as k-2: before any sync, a score for u1 goes nowhere near k-1.
      await pairWith(c, u1, 'k-2');
      const post = vi.fn(async () => ({ posted: true as const }));
      const outcomes = await passback.syncGradePair(
        { assignmentId: asg, userId: u1 },
        { post: post as never, now: () => new Date() }
      );
      expect(outcomes).toEqual([{ targetId: t1!.id, result: 'skipped', reason: 'unmatched' }]);
      expect(post).not.toHaveBeenCalled();
      const reconciled = await passback.reconcileGradeTargets({
        batchTrigger: vi.fn(async () => ({})),
        classroomIds: [c.classroomId],
      });
      expect(reconciled.skipped).toMatchObject({ unmatched: 1 });

      for (let run = 0; run < 2; run++) {
        await sync(c, lms);
        const rows = await rosterRows(c);
        expect(rows.find(r => r.lms_user_id === 'k-1')).toMatchObject({
          match: 'conflict',
          matched_user_id: null,
          candidate_user_ids: [u1],
          confirmed_by: c.ownerId,
        });
        expect(rows.find(r => r.lms_user_id === 'k-2')).toMatchObject({
          match: 'launch',
          matched_user_id: u1,
        });
        expect((await columnTargets(c)).map(t => [t.user_id, t.lms_user_id])).toEqual([
          [u1, 'k-2'],
        ]);
      }
      const roster = await gb.rosterForStaff({
        classroomId: c.classroomId,
        viewer: viewer('OWNER'),
      });
      expect(roster.rows.find(r => r.id === k1.id)).toMatchObject({
        match: 'conflict',
      });
      expect(roster.rows.find(r => r.id === k1.id)!.confirmed_at).not.toBeNull();

      // Undo clears it; the next pull reads the row afresh.
      expect(
        (
          await gb.matchRosterMember({
            classroomId: c.classroomId,
            memberId: k1.id,
            change: { kind: 'unmatch' },
            callerId: c.ownerId,
            actor: actor(c.ownerId),
          })
        ).changed
      ).toBe(true);
      await sync(c, lms);
      expect((await rosterRows(c)).find(r => r.lms_user_id === 'k-1')).toMatchObject({
        match: 'none',
        confirmed_by: null,
      });
    });

    it("staff's match of someone no longer a STUDENT is set aside and its targets go", async () => {
      const c = await course();
      await assignment(c);
      const s = await user('gone-s');
      await enrol(c.classroomId, s);
      const lms = lmsFor([learner('ns-1', { name: 'Ness' })]);
      await sync(c, lms);
      const [row] = await rosterRows(c);
      await gb.matchRosterMember({
        classroomId: c.classroomId,
        memberId: row!.id,
        change: { kind: 'pick', userId: s },
        callerId: c.ownerId,
        actor: actor(c.ownerId),
      });
      expect(await columnTargets(c)).toHaveLength(1);
      await db.classroomMembership.updateMany({
        where: { classroom_id: c.classroomId, user_id: s },
        data: { role: 'TEACHER' },
      });
      await sync(c, lms);
      expect((await rosterRows(c))[0]).toMatchObject({
        match: 'conflict',
        matched_user_id: null,
        candidate_user_ids: [s],
        confirmed_by: c.ownerId,
      });
      expect(await columnTargets(c)).toHaveLength(0);
    });

    it('a person never matches their own account, whatever other role they hold', async () => {
      const c = await course();
      const teacher = await user('self-t');
      await enrol(c.classroomId, teacher, 'TEACHER');
      await enrol(c.classroomId, teacher, 'STUDENT');
      await sync(c, lmsFor([learner('self-1', { name: 'Self' })]));
      const [row] = await rosterRows(c);
      const as = (callerId: string, change: Parameters<typeof gb.matchRosterMember>[0]['change']) =>
        gb.matchRosterMember({
          classroomId: c.classroomId,
          memberId: row!.id,
          change,
          callerId,
          actor: actor(callerId, 'TEACHER'),
        });
      await expect(as(teacher, { kind: 'pick', userId: teacher })).rejects.toMatchObject({
        code: 'self',
      });
      // Matched by the owner, then undone by the person matched: refused too.
      await as(c.ownerId, { kind: 'pick', userId: teacher });
      await expect(as(teacher, { kind: 'unmatch' })).rejects.toMatchObject({
        code: 'self',
      });
      expect((await rosterRows(c))[0]).toMatchObject({
        match: 'confirmed',
        matched_user_id: teacher,
      });
    });

    it('a row that proposes a person, or holds them as a candidate, is not theirs to change', async () => {
      const c = await course();
      const teacher = await user('self-prop');
      await enrol(c.classroomId, teacher, 'TEACHER');
      await enrol(c.classroomId, teacher, 'STUDENT');
      const other = await user('self-prop-other');
      await enrol(c.classroomId, other);
      await sync(c, lmsFor([learner('sp-1', { name: 'One' })]));
      const [row] = await rosterRows(c);
      const set = (data: Record<string, unknown>) =>
        db.ltiRosterMember.update({ where: { id: row!.id }, data });
      const as = (callerId: string, change: Parameters<typeof gb.matchRosterMember>[0]['change']) =>
        gb.matchRosterMember({
          classroomId: c.classroomId,
          memberId: row!.id,
          change,
          callerId,
          actor: actor(callerId, 'TEACHER'),
        });
      const states = [
        { match: 'proposed', proposed_user_id: teacher, candidate_user_ids: [] },
        // In any place of the candidates, held or not.
        { match: 'conflict', proposed_user_id: null, candidate_user_ids: [other, teacher] },
      ];
      for (const state of states) {
        await set(state);
        for (const change of [
          { kind: 'confirm' as const },
          { kind: 'pick' as const, userId: other },
          { kind: 'unmatch' as const },
        ]) {
          await expect(as(teacher, change)).rejects.toMatchObject({ code: 'self' });
        }
        expect((await rosterRows(c))[0]).toMatchObject(state);
      }
      // Anyone else on the teaching team may.
      await as(c.ownerId, { kind: 'pick', userId: other });
      expect((await rosterRows(c))[0]).toMatchObject({ matched_user_id: other });
    });

    describe('a login a removal blocked for the student a row named', () => {
      /** An LMS user matched by the owner to `a`, who is then removed. */
      async function removedMatch() {
        const block = await import('../ltiBlock.service.ts');
        const c = await course({ accounts: 'classmoji' });
        const [a, b] = [await user('blk-a'), await user('blk-b')];
        await enrol(c.classroomId, a);
        await enrol(c.classroomId, b);
        const lms = lmsFor([learner('blk-1', { name: 'Kay' })]);
        await sync(c, lms);
        const row = (await rosterRows(c))[0]!;
        const match = (change: Parameters<typeof gb.matchRosterMember>[0]['change']) =>
          gb.matchRosterMember({
            classroomId: c.classroomId,
            memberId: row.id,
            change,
            callerId: c.ownerId,
            actor: actor(c.ownerId),
          });
        const remove = async (userId: string) => {
          const written = await block.writeBlockForRemoval(db, {
            classroomId: c.classroomId,
            userId,
            writtenBy: c.ownerId,
          });
          await db.classroomMembership.deleteMany({
            where: { classroom_id: c.classroomId, user_id: userId },
          });
          await sync(c, lms);
          return written;
        };
        const blocked = (over: { userId?: string; userKey?: string }) =>
          block.isBlocked(db, { classroomId: c.classroomId, ...over });
        const lift = (userId: string) =>
          block.liftBlock({ classroomId: c.classroomId, userId, actor: null });
        await match({ kind: 'pick', userId: a });
        expect(await remove(a)).toMatchObject({ keys: 1 });
        expect(await blocked({ userKey: row.user_key })).toBe(true);
        return { c, a, b, key: row.user_key, match, remove, blocked, lift };
      }

      it.each([
        ['another student', (b: string) => ({ kind: 'pick' as const, userId: b })],
        ['no one', () => ({ kind: 'unmatch' as const })],
      ])('is freed when staff correct the row to %s; the student stays blocked', async (_l, to) => {
        const { c, a, b, key, match, blocked } = await removedMatch();
        await match(to(b));
        expect(await blocked({ userKey: key })).toBe(false);
        expect(await blocked({ userId: a })).toBe(true);
        const rows = await db.auditLog.findMany({
          where: { classroom_id: c.classroomId, resource_type: 'LTI_ROSTER' },
          orderBy: { timestamp: 'desc' },
          take: 1,
        });
        expect(rows[0]!.data).toMatchObject({ key_blocks_cleared: 1 });
      });

      it('blocked for two people, it stays blocked until both are let back in', async () => {
        const { c, a, b, key, match, remove, blocked, lift } = await removedMatch();
        await match({ kind: 'pick', userId: b });
        // The first person's row still there (their own launch had proved the login).
        await db.ltiLaunchBlock.create({
          data: { classroom_id: c.classroomId, user_key: key, written_for: a },
        });
        expect(await remove(b)).toMatchObject({ written: 2, keys: 1 });
        await lift(a);
        expect(await blocked({ userKey: key })).toBe(true);
        await lift(b);
        expect(await blocked({ userKey: key })).toBe(false);
      });

      it('is freed when the row was removed and made again, once staff say whose it is', async () => {
        const { c, a, b, key, blocked } = await removedMatch();
        // The learner left the LMS course and came back: a new row, naming no one.
        await db.ltiRosterMember.deleteMany({ where: { user_key: key } });
        await sync(c, lmsFor([learner('blk-1', { name: 'Kay' })]));
        const row = (await rosterRows(c))[0]!;
        expect(row).toMatchObject({ user_key: key, match: 'none', candidate_user_ids: [] });
        expect(await blocked({ userKey: key })).toBe(true);
        await gb.matchRosterMember({
          classroomId: c.classroomId,
          memberId: row.id,
          change: { kind: 'pick', userId: b },
          callerId: c.ownerId,
          actor: actor(c.ownerId),
        });
        expect(await blocked({ userKey: key })).toBe(false);
        expect(await blocked({ userId: a })).toBe(true);
      });

      it('stays blocked while another course’s row still names the student', async () => {
        const { c, a, b, key, match, blocked } = await removedMatch();
        const link = await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } });
        const other = await db.ltiCourseLink.create({
          data: {
            install_id: link.install_id,
            platform_id: link.platform_id,
            tenant: link.tenant,
            course_key: `${link.course_key}-2`,
            classroom_id: c.classroomId,
            bound_by: c.ownerId,
            learner_accounts: 'classmoji',
          },
        });
        const second = await db.ltiRosterMember.create({
          data: {
            course_link_id: other.id,
            user_key: key,
            lms_user_id: 'blk-1',
            match: 'conflict',
            confirmed_at: new Date(),
            candidate_user_ids: [a],
          },
        });
        await match({ kind: 'pick', userId: b });
        expect(await blocked({ userKey: key })).toBe(true);
        await gb.matchRosterMember({
          classroomId: c.classroomId,
          memberId: second.id,
          change: { kind: 'unmatch' },
          callerId: c.ownerId,
          actor: actor(c.ownerId),
        });
        expect(await blocked({ userKey: key })).toBe(false);
      });

      it('is freed by picking the same student again, once no other row names the first', async () => {
        const { c, a, b, key, match, blocked } = await removedMatch();
        await match({ kind: 'pick', userId: b });
        // Left by another course's row, since gone with its sync.
        await db.ltiLaunchBlock.create({
          data: { classroom_id: c.classroomId, user_key: key, written_for: a },
        });
        expect(await match({ kind: 'pick', userId: b })).toMatchObject({ changed: true });
        expect(await blocked({ userKey: key })).toBe(false);
        const last = await db.auditLog.findFirst({
          where: { classroom_id: c.classroomId, resource_type: 'LTI_ROSTER' },
          orderBy: { timestamp: 'desc' },
        });
        expect(last!.data).toMatchObject({ key_blocks_cleared: 1 });
        // With nothing to free, a pick again changes nothing.
        expect(await match({ kind: 'pick', userId: b })).toMatchObject({ changed: false });
      });

      it('is not freed while the student’s own account holds the link a launch made elsewhere', async () => {
        const { a, b, key, match, blocked } = await removedMatch();
        await db.account.create({
          data: { user_id: a, provider_id: 'lti-linked', account_id: key },
        });
        await match({ kind: 'pick', userId: b });
        expect(await blocked({ userKey: key })).toBe(true);
      });

      it('is not freed when a launch had linked it here, though the link was since undone', async () => {
        const { c, b, key, blocked } = await removedMatch();
        await db.ltiRosterMember.deleteMany({ where: { user_key: key } });
        await db.ltiClassroomIdentity.create({
          data: { classroom_id: c.classroomId, user_id: null, user_key: key },
        });
        await sync(c, lmsFor([learner('blk-1', { name: 'Kay' })]));
        await gb.matchRosterMember({
          classroomId: c.classroomId,
          memberId: (await rosterRows(c))[0]!.id,
          change: { kind: 'pick', userId: b },
          callerId: c.ownerId,
          actor: actor(c.ownerId),
        });
        expect(await blocked({ userKey: key })).toBe(true);
      });

      it('is blocked again by a second removal, once the sync set the match aside', async () => {
        const { c, a, key, remove, blocked, lift } = await removedMatch();
        expect((await rosterRows(c))[0]).toMatchObject({ match: 'conflict' });
        await lift(a);
        expect(await blocked({ userKey: key })).toBe(false);
        await enrol(c.classroomId, a);
        expect(await remove(a)).toMatchObject({ written: 2, keys: 1 });
        expect(await blocked({ userKey: key })).toBe(true);
      });

      it('is not blocked for a student who launched here as another LMS user', async () => {
        const { c, a, key, remove, blocked, lift } = await removedMatch();
        await lift(a);
        await enrol(c.classroomId, a);
        await db.ltiClassroomIdentity.create({
          data: { classroom_id: c.classroomId, user_id: a, user_key: `own-${key}` },
        });
        expect(await remove(a)).toMatchObject({ keys: 1 });
        expect(await blocked({ userKey: `own-${key}` })).toBe(true);
        expect(await blocked({ userKey: key })).toBe(false);
      });

      it('is not blocked when it is linked to someone else’s account', async () => {
        const { c, a, b, key, remove, blocked, lift } = await removedMatch();
        await lift(a);
        await enrol(c.classroomId, a);
        await db.account.create({
          data: { user_id: b, provider_id: 'lti-linked', account_id: key },
        });
        expect(await remove(a)).toMatchObject({ keys: 0 });
        expect(await blocked({ userKey: key })).toBe(false);
      });
    });

    it('picking yourself answers self before any other check', async () => {
      const c = await course();
      const teacher = await user('self-first');
      await enrol(c.classroomId, teacher, 'TEACHER');
      await enrol(c.classroomId, teacher, 'STUDENT');
      await sync(c, lmsFor([learner('sf-1', { name: 'One' }), learner('sf-2', { name: 'Two' })]));
      const rows = await rosterRows(c);
      const pick = (memberId: string, callerId: string, userId: string) =>
        gb.matchRosterMember({
          classroomId: c.classroomId,
          memberId,
          change: { kind: 'pick', userId },
          callerId,
          actor: actor(callerId, 'TEACHER'),
        });
      // The OWNER is no STUDENT here: still `self`, not `not_a_student`.
      await expect(pick(rows[0]!.id, c.ownerId, c.ownerId)).rejects.toMatchObject({
        code: 'self',
      });
      // Matched on another row: still `self`, not `already_matched`.
      await pick(rows[0]!.id, c.ownerId, teacher);
      await expect(pick(rows[1]!.id, teacher, teacher)).rejects.toMatchObject({ code: 'self' });
    });

    it('a held row names the student set aside: undo and a pick record them; they cannot act on it', async () => {
      const c = await course();
      await assignment(c);
      const teacher = await user('held-self');
      await enrol(c.classroomId, teacher, 'TEACHER');
      await enrol(c.classroomId, teacher, 'STUDENT');
      const other = await user('held-other');
      await enrol(c.classroomId, other);
      const lms = lmsFor([learner('hs-1', { name: 'One' }), learner('hs-2', { name: 'Two' })]);
      await sync(c, lms);
      const row = (await rosterRows(c)).find(r => r.lms_user_id === 'hs-1')!;
      const change = (
        callerId: string,
        kind: Parameters<typeof gb.matchRosterMember>[0]['change']
      ) =>
        gb.matchRosterMember({
          classroomId: c.classroomId,
          memberId: row.id,
          change: kind,
          callerId,
          actor: actor(callerId),
        });
      await change(c.ownerId, { kind: 'pick', userId: teacher });
      // The teacher launches as hs-2: the owner's match of hs-1 is set aside.
      await pairWith(c, teacher, 'hs-2');
      await sync(c, lms);
      expect((await rosterRows(c)).find(r => r.id === row.id)).toMatchObject({
        match: 'conflict',
        matched_user_id: null,
        candidate_user_ids: [teacher],
      });

      // The person set aside can neither undo it nor pick another for it.
      await expect(change(teacher, { kind: 'unmatch' })).rejects.toMatchObject({ code: 'self' });
      await expect(change(teacher, { kind: 'pick', userId: other })).rejects.toMatchObject({
        code: 'self',
      });

      const rowOf = (resourceId: string, kind: string) =>
        db.auditLog.findMany({
          where: {
            classroom_id: c.classroomId,
            resource_type: 'LTI_ROSTER',
            resource_id: resourceId,
            data: { path: ['change'], equals: kind },
          },
        });
      // A pick that replaces them names them as the previous student.
      await change(c.ownerId, { kind: 'pick', userId: other });
      expect((await rowOf(other, 'pick')).map(r => r.data)).toEqual([
        expect.objectContaining({ member_id: row.id, previous_user_id: teacher }),
      ]);

      // Held again: `other` is no longer a STUDENT here.
      await db.classroomMembership.updateMany({
        where: { classroom_id: c.classroomId, user_id: other, role: 'STUDENT' },
        data: { role: 'ASSISTANT' },
      });
      await sync(c, lms);
      expect((await rosterRows(c)).find(r => r.id === row.id)).toMatchObject({
        match: 'conflict',
        candidate_user_ids: [other],
      });
      // An undo names the student it set aside.
      expect((await change(c.ownerId, { kind: 'unmatch' })).changed).toBe(true);
      expect((await rowOf(other, 'unmatch')).map(r => r.data)).toEqual([
        expect.objectContaining({ member_id: row.id, previous_user_id: other }),
      ]);
    });

    it('an undo made while a sync writes its targets holds: the targets are written under the roster lock', async () => {
      const c = await course();
      const s = await user('race-s');
      await enrol(c.classroomId, s);
      const lms = lmsFor([learner('r-1', { name: 'Race' })]);
      await sync(c, lms);
      const [row] = await rosterRows(c);
      const change = (kind: 'pick' | 'unmatch') =>
        gb.matchRosterMember({
          classroomId: c.classroomId,
          memberId: row!.id,
          change: kind === 'pick' ? { kind, userId: s } : { kind },
          callerId: c.ownerId,
          actor: actor(c.ownerId),
        });
      await change('pick');
      // A new assignment: this run makes its column, then reads s as matched.
      await assignment(c);
      let undo: Promise<unknown> | null = null;
      await gb.syncCourseLink(c.linkId, {
        agsSeams: fakeLms(c, lms) as never,
        __testOnly: {
          afterTargetRead: async () => {
            undo = change('unmatch');
            // Give the undo its chance to run before the sync writes.
            await new Promise(resolve => setTimeout(resolve, 300));
          },
        },
      });
      await undo;
      expect((await rosterRows(c))[0]).toMatchObject({
        match: 'none',
        matched_user_id: null,
      });
      expect(await columnTargets(c)).toHaveLength(0);
    });

    it('no column for an assignment students may not see; a scheduled one gets one', async () => {
      const c = await course();
      const hiddenRepo = await assignment(c);
      const asg = await db.assignment.findUniqueOrThrow({
        where: { id: hiddenRepo },
      });
      await db.repository.update({
        where: { id: asg.repository_id! },
        data: { is_published: false },
      });
      const quiz = await assignment(c, { type: 'QUIZ' });
      const scheduled = await assignment(c);
      await db.assignment.update({
        where: { id: scheduled },
        data: { release_at: new Date(Date.now() + 7 * 24 * 3600 * 1000) },
      });
      quizzes.visible = false;
      await sync(c, lmsFor());
      const columns = (
        await db.ltiGradeColumn.findMany({
          where: { course_link_id: c.linkId },
        })
      ).map(col => col.assignment_id);
      expect(columns).toEqual([scheduled]);
      expect(columns).not.toContain(quiz);
    });

    it('a class that is not open does not sync, and its LMS emails are cleared', async () => {
      for (const data of [
        { status: 'LOCKED' as const },
        { is_archived: true },
        { is_example: true },
      ]) {
        const c = await course();
        await sync(c, lmsFor([learner('cl-1', { email: `cl-${next()}@school.test` })]));
        expect((await rosterRows(c))[0]!.email).not.toBeNull();
        await db.classroom.update({ where: { id: c.classroomId }, data });
        expect((await sync(c, lmsFor([learner('cl-1')]))).skipped).toBe('class_not_open');
        expect(await gb.eligibleCourseLinkIds()).not.toContain(c.linkId);
        await gb.clearIdleRosterEmails({ linkIds: [c.linkId] });
        expect((await rosterRows(c))[0]!.email).toBeNull();
      }
    });

    it('lists the course links with whether each syncs, a switched-off platform included', async () => {
      const c = await course();
      expect(await gb.courseLinksForStaff(c.classroomId)).toEqual([
        expect.objectContaining({
          id: c.linkId,
          canvas: true,
          gradebook_sync: true,
          syncs: true,
          not_syncing: null,
          column_blocks: [],
          sync_blocks: [],
        }),
      ]);
      await db.ltiPlatform.update({
        where: { id: c.platform.id },
        data: { disabled_at: new Date() },
      });
      expect((await gb.courseLinksForStaff(c.classroomId))[0]).toMatchObject({
        syncs: false,
        not_syncing: 'not_set_up',
        column_blocks: ['not_set_up'],
      });
      // Every reason columns cannot be made is named, not only the first.
      await db.ltiCourseLink.update({ where: { id: c.linkId }, data: { gradebook_sync: false } });
      await db.classroom.update({ where: { id: c.classroomId }, data: { status: 'LOCKED' } });
      expect((await gb.courseLinksForStaff(c.classroomId))[0]).toMatchObject({
        not_syncing: 'class_not_open',
        column_blocks: ['class_not_open', 'not_set_up', 'gradebook_off'],
        sync_blocks: ['class_not_open', 'not_set_up', 'gradebook_off'],
      });
      // A class whose learners use Classmoji accounts syncs its roster with
      // gradebook sync off: that is not a reason it does not sync.
      await db.classroom.update({
        where: { id: c.classroomId },
        data: { lti_learner_accounts: 'classmoji' },
      });
      expect((await gb.courseLinksForStaff(c.classroomId))[0]).toMatchObject({
        column_blocks: ['class_not_open', 'not_set_up', 'gradebook_off'],
        sync_blocks: ['class_not_open', 'not_set_up'],
      });
    });

    it('the pick list is the classroom’s STUDENTs only, ids, names and logins, X vs Y', async () => {
      const x = await course();
      const y = await course();
      const ada = await user('ada', { name: 'Ada' });
      const bo = await user('bo', { name: 'Bo' });
      const teacher = await user('teacher');
      await enrol(x.classroomId, bo);
      await enrol(x.classroomId, ada, 'STUDENT', false);
      await enrol(x.classroomId, teacher, 'TEACHER');
      await enrol(y.classroomId, await user('other'));
      expect(await gb.matchableStudents(x.classroomId)).toEqual([
        { id: ada, name: 'Ada', login: null },
        { id: bo, name: 'Bo', login: null },
      ]);
    });

    it('both reads page by id', async () => {
      const c = await course();
      const asg = await assignment(c);
      const ids: string[] = [];
      for (const sub of ['pg-1', 'pg-2', 'pg-3']) {
        const id = await user(sub);
        await enrol(c.classroomId, id);
        await pairWith(c, id, sub);
        ids.push(id);
      }
      await sync(c, lmsFor(['pg-1', 'pg-2', 'pg-3'].map(sub => learner(sub))));
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await gb.rosterForStaff({
          classroomId: c.classroomId,
          viewer: viewer('OWNER'),
          cursor,
          limit: 2,
        });
        expect(page.count).toBe(3);
        seen.push(...page.rows.map(r => r.id));
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      expect(new Set(seen).size).toBe(3);
      const targets: string[] = [];
      cursor = undefined;
      do {
        const page = await gb.gradeSyncStatus({
          classroomId: c.classroomId,
          viewer: viewer('TEACHER'),
          assignmentId: asg,
          cursor,
          limit: 1,
        });
        targets.push(...page.rows.map(r => r.student.id));
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      expect(targets.sort()).toEqual([...ids].sort());
    });

    it('switching off in an LMS-only class clears the kept LMS emails', async () => {
      const c = await course();
      await sync(c, lmsFor([learner('em-1', { email: `em-${suite}@lms.test` })]));
      expect((await rosterRows(c))[0]!.email).not.toBeNull();
      await gb.setCourseLinkGradebookSync(
        {
          linkId: c.linkId,
          classroomId: c.classroomId,
          on: false,
          actor: null,
        },
        { trigger: vi.fn(), configured: () => true }
      );
      expect((await rosterRows(c))[0]!.email).toBeNull();
    });

    it('the switch stands and its row is written when clearing the kept LMS emails fails', async () => {
      const c = await course();
      await sync(c, lmsFor([learner('ef-1', { email: `ef-${suite}@lms.test` })]));
      // The database refuses this link's roster updates.
      const fn = `refuse_upd_${suite}`;
      await db.$executeRawUnsafe(
        `CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN
           IF NEW.course_link_id = '${c.linkId}' THEN RAISE EXCEPTION 'refused'; END IF;
           RETURN NEW; END $$ LANGUAGE plpgsql`
      );
      await db.$executeRawUnsafe(
        `CREATE TRIGGER ${fn} BEFORE UPDATE ON lti_roster_members
           FOR EACH ROW EXECUTE FUNCTION ${fn}()`
      );
      let result;
      try {
        result = await gb.setCourseLinkGradebookSync(
          {
            linkId: c.linkId,
            classroomId: c.classroomId,
            on: false,
            actor: actor(c.ownerId),
          },
          { trigger: vi.fn(), configured: () => true }
        );
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER ${fn} ON lti_roster_members`);
        await db.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
      }
      expect(result).toMatchObject({ changed: true });
      // The clear failed: the daily run clears it later.
      expect((await rosterRows(c))[0]!.email).not.toBeNull();
      expect(
        (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: c.linkId } })).gradebook_sync
      ).toBe(false);
      expect(
        await db.auditLog.count({
          where: {
            classroom_id: c.classroomId,
            resource_type: 'LTI_CONNECTION',
            resource_id: c.linkId,
          },
        })
      ).toBe(1);
    });

    it('the daily run queues one sync per syncing link and clears idle LMS emails', async () => {
      const syncing = await course();
      const idle = await course();
      await sync(idle, lmsFor([learner('id-1', { email: `idle-${suite}@lms.test` })]));
      await db.ltiCourseLink.update({
        where: { id: idle.linkId },
        data: { disabled_at: new Date() },
      });
      const batchTrigger = vi.fn(async (_id: string, _items: unknown[]) => ({}));
      const result = await gb.queueDailyCourseSyncs(batchTrigger);
      const items = batchTrigger.mock.calls.flatMap(call => call[1]) as {
        payload: { courseLinkId: string };
        options: Record<string, unknown>;
      }[];
      expect(batchTrigger.mock.calls.every(call => call[0] === gb.LTI_COURSE_SYNC_TASK_ID)).toBe(
        true
      );
      const mine = items.find(i => i.payload.courseLinkId === syncing.linkId);
      expect(mine?.options).toEqual({
        concurrencyKey: `lti-course:${syncing.linkId}`,
      });
      expect(items.some(i => i.payload.courseLinkId === idle.linkId)).toBe(false);
      expect(result.emailsCleared).toBeGreaterThanOrEqual(1);
      expect((await rosterRows(idle))[0]!.email).toBeNull();
    });

    it('queues a run’s pairs in batches of 500 with the grade sync’s options', async () => {
      const batchTrigger = vi.fn(async (_id: string, _items: unknown[]) => ({}));
      const pairs = Array.from({ length: 1001 }, (_, i) => ({
        assignmentId: 'a',
        userId: `u${i}`,
      }));
      await gb.queueCoursePairs(pairs, batchTrigger);
      expect(batchTrigger.mock.calls.map(call => (call[1] as unknown[]).length)).toEqual([
        500, 500, 1,
      ]);
      expect(batchTrigger.mock.calls[0]![0]).toBe('lti-grade-sync');
    });
  });

  // ─── The passback's runs and column targets ────────────────────────────────

  describe('the reconcile and deadline runs', () => {
    /** A released REPO assignment past its deadline, with an open submission of `studentId`. */
    async function missingWork(c: Course, studentId: string) {
      const asg = await assignment(c);
      const row = await db.assignment.update({
        where: { id: asg },
        data: {
          grades_released: true,
          student_deadline: new Date(Date.now() - 3_600_000),
        },
      });
      const gitRepo = await db.gitRepo.create({
        data: {
          provider: 'GITHUB',
          provider_id: `gr-${next()}`,
          name: `repo-${next()}`,
          classroom_id: c.classroomId,
          repository_id: row.repository_id!,
          student_id: studentId,
        },
      });
      await db.gitRepoAssignment.create({
        data: {
          provider: 'GITHUB',
          git_repo_id: gitRepo.id,
          assignment_id: asg,
          status: 'OPEN',
        },
      });
      return asg;
    }

    async function columnSetup() {
      const c = await course();
      const a = await user('run-a');
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'run-a');
      const asg = await missingWork(c, a);
      await sync(c, lmsFor([learner('run-a')]));
      const [t] = await columnTargets(c);
      return { c, a, asg, t: t! };
    }

    const deadlineRun = (c: Course) => {
      const batchTrigger = vi.fn(async () => ({}));
      return passback
        .queueDeadlineSyncs({ batchTrigger, classroomIds: [c.classroomId] })
        .then(r => ({ ...r, batchTrigger }));
    };
    const reconcile = (c: Course) =>
      passback.reconcileGradeTargets({
        batchTrigger: vi.fn(async () => ({})),
        classroomIds: [c.classroomId],
      });

    it('a match undone while a score is being worked out is checked again just before the post', async () => {
      const { c, a, asg, t } = await columnSetup();
      const post = vi.fn(async () => ({ posted: true as const }));
      // The roster row loses its match after the first check (as the score's
      // reads run), before the post.
      let undone = false;
      const real = db.classroomMembership;
      const racing = new Proxy(db, {
        get(target, prop) {
          if (prop === 'classroomMembership') {
            return {
              findMany: async (args: never) => {
                if (!undone) {
                  undone = true;
                  await db.ltiRosterMember.updateMany({
                    where: { course_link_id: c.linkId, user_key: t.user_key },
                    data: { match: 'none', matched_user_id: null },
                  });
                }
                return real.findMany(args);
              },
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const outcomes = await passback.syncGradePair(
        { assignmentId: asg, userId: a },
        { db: racing as never, post: post as never, now: () => new Date() }
      );
      expect(undone).toBe(true);
      expect(outcomes).toEqual([{ targetId: t.id, result: 'skipped', reason: 'unmatched' }]);
      expect(post).not.toHaveBeenCalled();
    });

    it('a switch turned off or a column marked gone while a score is worked out sends nothing', async () => {
      for (const [change, reason] of [
        ['off', 'sync_off'],
        ['gone', 'column_gone'],
      ] as const) {
        const { c, a, asg, t } = await columnSetup();
        const post = vi.fn(async () => ({ posted: true as const }));
        // The change lands after the first check (as the score's reads run), before the post.
        let changed = false;
        const real = db.classroomMembership;
        const racing = new Proxy(db, {
          get(target, prop) {
            if (prop === 'classroomMembership') {
              return {
                findMany: async (args: never) => {
                  if (!changed) {
                    changed = true;
                    if (change === 'off') {
                      await db.ltiCourseLink.update({
                        where: { id: c.linkId },
                        data: { gradebook_sync: false },
                      });
                    } else {
                      await db.ltiGradeColumn.update({
                        where: { id: t.column_id! },
                        data: { gone_at: new Date() },
                      });
                    }
                  }
                  return real.findMany(args);
                },
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const outcomes = await passback.syncGradePair(
          { assignmentId: asg, userId: a },
          { db: racing as never, post: post as never, now: () => new Date() }
        );
        expect(changed).toBe(true);
        expect(outcomes).toEqual([{ targetId: t.id, result: 'skipped', reason }]);
        expect(post).not.toHaveBeenCalled();
      }
    });

    it('a launch target whose link is turned off, or deleted, while a score is worked out gets nothing', async () => {
      for (const [change, reason] of [
        ['off', 'not_set_up'],
        ['deleted', 'stale'],
      ] as const) {
        const { c, a, asg } = await columnSetup();
        await db.ltiGradeTarget.deleteMany({ where: { course_link_id: c.linkId } });
        const t = await db.ltiGradeTarget.create({
          data: {
            course_link_id: c.linkId,
            resource_link_id: `rl-${next()}`,
            assignment_id: asg,
            user_key: keyOf(c, 'run-a'),
            user_id: a,
            lms_user_id: 'run-a',
            lineitem_url: `${c.origin}/api/lti/courses/1/line_items/launched`,
          },
        });
        const post = vi.fn(async () => ({ posted: true as const }));
        const outcomes = await passback.syncGradePair(
          { assignmentId: asg, userId: a },
          {
            post: post as never,
            // The change lands after the first check, before the post.
            db: new Proxy(db, {
              get(target, prop) {
                if (prop === 'classroomMembership') {
                  return {
                    findMany: async (args: never) => {
                      if (change === 'off') {
                        await db.ltiCourseLink.update({
                          where: { id: c.linkId },
                          data: { disabled_at: new Date() },
                        });
                      } else await db.ltiCourseLink.deleteMany({ where: { id: c.linkId } });
                      return db.classroomMembership.findMany(args);
                    },
                  };
                }
                const value = Reflect.get(target, prop, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }) as never,
          }
        );
        expect(outcomes).toEqual([{ targetId: t.id, result: 'skipped', reason }]);
        expect(post).not.toHaveBeenCalled();
      }
    });

    it('column_gone: a column whose line item a read confirms gone is marked, and neither run sends to it', async () => {
      const { c, a, asg, t } = await columnSetup();
      const post = vi.fn(async () => ({
        posted: false as const,
        refused: 'http_error',
        status: 404,
      }));
      const pair = { assignmentId: asg, userId: a };
      const goneAt = async () =>
        (
          await db.ltiGradeColumn.findUniqueOrThrow({
            where: { id: t.column_id! },
          })
        ).gone_at;
      // The line item is still there (a 404 about something else): not gone.
      await passback.syncGradePair(pair, {
        post: post as never,
        lineItemExists: vi.fn(async () => true),
      });
      expect(post).toHaveBeenCalledTimes(1);
      expect(await goneAt()).toBeNull();
      // A read that fails marks nothing.
      await db.ltiGradeTarget.update({
        where: { id: t.id },
        data: { refused_at: null, refused_score: null },
      });
      await passback.syncGradePair(pair, {
        post: post as never,
        lineItemExists: vi.fn(async () => {
          throw new ags.AgsError('lineitem_unreachable', { retry: true });
        }),
      });
      expect(await goneAt()).toBeNull();
      // The run that finds it gone ends without a retry.
      await expect(
        passback.syncGradePair(pair, {
          post: post as never,
          lineItemExists: vi.fn(async () => false),
        })
      ).resolves.toBeDefined();
      expect(await goneAt()).not.toBeNull();
      // Staff see the column removed, not a refused score.
      const status = await gb.gradeSyncStatus({
        classroomId: c.classroomId,
        viewer: viewer('OWNER'),
      });
      expect(status.rows).toEqual([
        expect.objectContaining({
          id: t.id,
          column_gone: true,
          refused_score: null,
          refused_at: null,
        }),
      ]);
      expect(
        (
          await gb.gradeSyncStatus({
            classroomId: c.classroomId,
            viewer: viewer('OWNER'),
            refusedOnly: true,
          })
        ).rows
      ).toEqual([]);
      post.mockClear();
      expect(await passback.syncGradePair(pair, { post: post as never })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'column_gone' },
      ]);
      expect(post).not.toHaveBeenCalled();
      expect((await reconcile(c)).skipped).toMatchObject({ column_gone: 1 });
      await db.ltiGradeTarget.update({
        where: { id: t.id },
        data: { deadline_handled_for: null },
      });
      expect((await deadlineRun(c)).handled).toBe(0);
      // The column stays, and no second one is made.
      expect((await sync(c, lmsFor([learner('run-a')]))).columnsMade).toBe(0);
    });

    it('a score the LMS refuses as unpublished keeps that reason, shown so, until a send succeeds', async () => {
      const { c, a, asg, t } = await columnSetup();
      const pair = { assignmentId: asg, userId: a };
      const refusedBy = (refused: string) =>
        vi.fn(async () => ({ posted: false as const, refused, status: 422 }));
      const lineItemExists = vi.fn(async () => true);
      const stored = () => db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } });
      const shown = async () =>
        (
          await gb.gradeSyncStatus({ classroomId: c.classroomId, viewer: viewer('TEACHER') })
        ).rows.find(r => r.id === t.id)!;

      await passback.syncGradePair(pair, {
        post: refusedBy('unpublished') as never,
        lineItemExists,
      });
      expect(await stored()).toMatchObject({ refused_reason: 'unpublished' });
      expect(await shown()).toMatchObject({ refused_reason: 'unpublished' });
      expect(await shown()).toHaveProperty('refused_at', expect.any(Date));

      // Another 422 is a plain refusal: the reason goes.
      await db.ltiGradeTarget.update({ where: { id: t.id }, data: { refused_at: null } });
      await passback.syncGradePair(pair, {
        post: refusedBy('http_error') as never,
        lineItemExists,
      });
      expect(await stored()).toMatchObject({ refused_reason: null });
      expect((await stored()).refused_at).not.toBeNull();

      // A send that succeeds clears the refusal and its reason.
      await db.ltiGradeTarget.update({
        where: { id: t.id },
        data: { refused_at: null, refused_reason: 'unpublished' },
      });
      await passback.syncGradePair(pair, {
        post: vi.fn(async () => ({ posted: true as const })) as never,
      });
      expect(await stored()).toMatchObject({
        refused_reason: null,
        refused_at: null,
        refused_score: null,
      });
    });

    // Canvas answers a score for a deleted assignment's line item with the
    // same 422 as an unpublished one's; only a read of the item tells them apart.
    it.each([
      ['deleted: marked gone, sent nothing more', true],
      ['there: unpublished, and not gone', false],
    ])('a 422 saying unpublished whose line item is %s', async (_label, removed) => {
      const { c, a, asg, t } = await columnSetup();
      const lms = lmsFor();
      if (!removed) {
        lms.items.push({ id: t.lineitem_url, resourceId: asg, tag: 'classmoji' });
      }
      const real = fakeLms(c, lms);
      const seams: typeof real = {
        ...real,
        send: async (url, pinned, init) =>
          url.pathname.endsWith('/scores')
            ? {
                status: 422,
                headers: {},
                chunks: (async function* () {
                  yield JSON.stringify({
                    errors: {
                      type: 'unprocessable_entity',
                      message: 'This assignment is still unpublished',
                    },
                  });
                })(),
                destroy() {},
              }
            : real.send(url, pinned, init),
      };
      const pair = { assignmentId: asg, userId: a };
      expect(await passback.syncGradePair(pair, { agsSeams: seams as never })).toEqual([
        { targetId: t.id, result: 'refused', reason: 'unpublished', status: 422 },
      ]);
      // One read of that line item, and nothing else changed there.
      expect(lms.itemReads).toEqual([t.lineitem_url]);
      expect(lms.posts).toEqual([]);
      const column = await db.ltiGradeColumn.findUniqueOrThrow({ where: { id: t.column_id! } });
      const target = await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } });
      expect(column.gone_at !== null).toBe(removed);
      expect(target.refused_reason).toBe(removed ? null : 'unpublished');
      const post = vi.fn(async () => ({ posted: true as const }));
      expect(await passback.syncGradePair(pair, { post: post as never })).toEqual([
        removed
          ? { targetId: t.id, result: 'skipped', reason: 'column_gone' }
          : { targetId: t.id, result: 'posted' },
      ]);
      expect(post).toHaveBeenCalledTimes(removed ? 0 : 1);
    });

    it('unmatched: once the student launches as another LMS user, neither run sends to the old one', async () => {
      const { c, a, t } = await columnSetup();
      // A launch as run-a-2 in the course.
      await db.ltiCourseIdentity.updateMany({
        where: { course_link_id: c.linkId, user_id: a },
        data: { user_key: keyOf(c, 'run-a-2') },
      });
      expect((await reconcile(c)).skipped).toMatchObject({ unmatched: 1 });
      await db.ltiGradeTarget.update({
        where: { id: t.id },
        data: { deadline_handled_for: null },
      });
      expect((await deadlineRun(c)).handled).toBe(0);
    });

    it.each([
      [
        'its roster row dropped',
        async ({ c }: { c: Course }) =>
          db.ltiRosterMember.updateMany({
            where: { course_link_id: c.linkId },
            data: { dropped_at: new Date() },
          }),
      ],
      [
        'its roster row naming another LMS user id',
        async ({ c }: { c: Course }) =>
          db.ltiRosterMember.updateMany({
            where: { course_link_id: c.linkId },
            data: { lms_user_id: 'run-a-other' },
          }),
      ],
      [
        'its roster row held as a conflict',
        async ({ c }: { c: Course }) =>
          db.ltiRosterMember.updateMany({
            where: { course_link_id: c.linkId },
            data: { match: 'conflict' },
          }),
      ],
      [
        'its LMS user paired in the class with another student',
        async ({ c, a }: { c: Course; a: string }) => {
          const other = await user('run-other');
          await enrol(c.classroomId, other);
          await db.ltiClassroomIdentity.updateMany({
            where: { classroom_id: c.classroomId, user_id: a },
            data: { user_id: other },
          });
        },
      ],
    ])(
      'unmatched at send time, the deadline run leaves a column target alone: %s',
      async (_, change) => {
        const { c, a, t } = await columnSetup();
        await change({ c, a });
        expect((await deadlineRun(c)).handled).toBe(0);
        expect(
          (await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } })).deadline_handled_for
        ).toBeNull();
      }
    );

    it('the deadline run reads what students can see: no repository published, no quiz released', async () => {
      const { c, asg, t } = await columnSetup();
      const { repository_id } = await db.assignment.findUniqueOrThrow({ where: { id: asg } });
      await db.repository.update({ where: { id: repository_id! }, data: { is_published: false } });
      expect((await deadlineRun(c)).handled).toBe(0);
      expect(
        (await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } })).deadline_handled_for
      ).toBeNull();
      // The same rule the sync reads.
      expect(
        await passback.pairScore({ assignmentId: asg, userId: t.user_id }, c.classroomId)
      ).toEqual({ skip: 'unpublished' });

      const quiz = await assignment(c, { type: 'QUIZ' });
      await db.assignment.update({
        where: { id: quiz },
        data: {
          student_deadline: new Date(Date.now() - 3_600_000),
          release_at: new Date(Date.now() + 3_600_000),
        },
      });
      const target = await db.ltiGradeTarget.create({
        data: {
          user_id: t.user_id,
          user_key: t.user_key,
          lms_user_id: t.lms_user_id,
          course_link_id: c.linkId,
          resource_link_id: `rl-${next()}`,
          lineitem_url: `${c.origin}/api/lti/courses/1/line_items/scheduled`,
          assignment_id: quiz,
        },
      });
      expect((await deadlineRun(c)).handled).toBe(0);
      expect(
        (await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: target.id } }))
          .deadline_handled_for
      ).toBeNull();
    });

    it('a column target is handled by the deadline run while gradebook sync is on', async () => {
      const { c, t } = await columnSetup();
      expect((await deadlineRun(c)).queued).toBe(1);
      expect(
        (await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } })).deadline_handled_for
      ).not.toBeNull();
    });

    it('sync_off: neither run touches a column target while gradebook sync is off', async () => {
      const { c, t } = await columnSetup();
      await db.ltiCourseLink.update({
        where: { id: c.linkId },
        data: { gradebook_sync: false },
      });
      expect((await deadlineRun(c)).handled).toBe(0);
      expect(
        (await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } })).deadline_handled_for
      ).toBeNull();
      expect((await reconcile(c)).skipped).toMatchObject({ sync_off: 1 });
    });

    it('placed_item: a launch target for the same assignment wins in both runs', async () => {
      const { c, a, asg, t } = await columnSetup();
      const launch = await db.ltiGradeTarget.create({
        data: {
          user_id: a,
          user_key: keyOf(c, 'run-a'),
          lms_user_id: 'run-a',
          course_link_id: c.linkId,
          resource_link_id: `rl-${next()}`,
          lineitem_url: `${c.origin}/api/lti/courses/1/line_items/launched`,
          assignment_id: asg,
        },
      });
      const run = await deadlineRun(c);
      expect(run.handled).toBe(1);
      const marked = await db.ltiGradeTarget.findMany({
        where: { id: { in: [t.id, launch.id] } },
        select: { id: true, deadline_handled_for: true },
      });
      expect(marked.find(m => m.id === launch.id)!.deadline_handled_for).not.toBeNull();
      expect(marked.find(m => m.id === t.id)!.deadline_handled_for).toBeNull();
      expect((await reconcile(c)).skipped).toMatchObject({ placed_item: 1 });
    });

    it('a launch target whose line item is gone places nothing in either run: the column target is handled', async () => {
      const { c, a, asg, t } = await columnSetup();
      const launch = await db.ltiGradeTarget.create({
        data: {
          user_id: a,
          user_key: keyOf(c, 'run-a'),
          lms_user_id: 'run-a',
          course_link_id: c.linkId,
          resource_link_id: `rl-${next()}`,
          lineitem_url: `${c.origin}/api/lti/courses/1/line_items/launched`,
          assignment_id: asg,
          refused_score: 0,
          refused_at: new Date(),
          refused_reason: 'gone',
        },
      });
      const run = await deadlineRun(c);
      expect(run.handled).toBe(1);
      const marked = await db.ltiGradeTarget.findMany({
        where: { id: { in: [t.id, launch.id] } },
        select: { id: true, deadline_handled_for: true },
      });
      expect(marked.find(m => m.id === t.id)!.deadline_handled_for).not.toBeNull();
      expect(marked.find(m => m.id === launch.id)!.deadline_handled_for).toBeNull();
      expect((await reconcile(c)).skipped).not.toHaveProperty('placed_item');
    });
  });

  // ─── Undo ──────────────────────────────────────────────────────────────────

  describe('an undo', () => {
    it('clears the user’s and the key’s roster matches; the next pull matches again', async () => {
      const c = await course({ accounts: 'classmoji' });
      const email = `undo-a-${suite}@example.test`;
      const a = await user('undo-a', { email });
      await enrol(c.classroomId, a);
      await pairWith(c, a, 'u-a');
      const lms = lmsFor([learner('u-a', { email, name: `undo-a ${suite}` })]);
      await sync(c, lms);
      expect((await rosterRows(c))[0]).toMatchObject({
        match: 'launch',
        matched_user_id: a,
      });
      await pairing.undoPairing({
        classroomId: c.classroomId,
        userId: a,
        actor: actor(c.ownerId),
      });
      expect((await rosterRows(c))[0]).toMatchObject({
        match: 'none',
        matched_user_id: null,
      });
      expect(await columnTargets(c)).toHaveLength(0);
      // The next pull reads the row afresh: no launch proves it now, its email proposes the student.
      await sync(c, lms);
      expect((await rosterRows(c))[0]).toMatchObject({
        match: 'proposed',
        proposed_user_id: a,
        matched_user_id: null,
      });
    });

    it('clears a held conflict that set the user aside', async () => {
      const c = await course({ accounts: 'classmoji' });
      await assignment(c);
      const u1 = await user('undo-held');
      await enrol(c.classroomId, u1);
      const lms = lmsFor([learner('uh-1'), learner('uh-2')]);
      await sync(c, lms);
      const row1 = (await rosterRows(c)).find(r => r.lms_user_id === 'uh-1')!;
      await gb.matchRosterMember({
        classroomId: c.classroomId,
        memberId: row1.id,
        change: { kind: 'pick', userId: u1 },
        callerId: c.ownerId,
        actor: actor(c.ownerId),
      });
      // u1 launches as the other LMS user: staff's match is set aside (held).
      await pairWith(c, u1, 'uh-2');
      await sync(c, lms);
      expect((await rosterRows(c)).find(r => r.lms_user_id === 'uh-1')).toMatchObject({
        match: 'conflict',
        candidate_user_ids: [u1],
        confirmed_by: c.ownerId,
      });
      await pairing.undoPairing({
        classroomId: c.classroomId,
        userId: u1,
        actor: actor(c.ownerId),
      });
      const rows = await rosterRows(c);
      for (const lmsUserId of ['uh-1', 'uh-2']) {
        expect(rows.find(r => r.lms_user_id === lmsUserId)).toMatchObject({
          match: 'none',
          matched_user_id: null,
          candidate_user_ids: [],
          confirmed_by: null,
          confirmed_at: null,
        });
      }
    });
  });
});

/**
 * The LMS grade passback on a real database (ltiPassback.service.ts):
 *   - REPO: the gradebook number (emoji scale, late penalty, one decimal) once
 *     grades are released and the assignment published; nothing before
 *     release; unreleasing after a post posts nothing and keeps what was sent;
 *   - QUIZ: as soon as the counting attempt is graded, while quizzes are
 *     visible (Trigger configured, Pro, `quizzes_enabled`);
 *   - FORM: never;
 *   - pages: 100 when complete (a body read with no check targets, or every
 *     target ticked by that student), else nothing, or a clear once a score
 *     was sent; a draft page, or one whose body cannot be read, posts nothing;
 *   - with a score goes when its work was handed in (the submission's close,
 *     the counting attempt's completion, the last tick, the first launch), and
 *     none with a missed deadline's 0 or work graded while still open;
 *   - an equal score is not posted again; a newer stored send makes a run
 *     stale, and the conditional write never lets an older computation win;
 *   - a removed grade after a post clears it; a student with no submission
 *     row gets nothing, and a deleted team or repo clears what was sent;
 *   - the per-target gates: link, install and platform approved and on; the
 *     line item on the API origin; the user an accepted STUDENT of the link's
 *     classroom; the item in the link's classroom (X vs Y);
 *   - A vs B, and a team grade reaching every member's target;
 *   - an LMS refusal is `refused`, not thrown, with no score stored or
 *     audited; a refusal of the score itself (a 4xx but 401 and 403) is kept
 *     on the target, a permission answer or a refusal with no HTTP status is
 *     not; a retryable failure throws after the other targets were tried;
 *   - one system audit row per posted score, none otherwise;
 *   - the queue's reads on the same rows (distinct pairs, team expansion);
 *   - the hourly deadline run: missing work (an open submission, a quiz
 *     with no completed attempt) queued once its deadline (plus bought hours)
 *     passed, never before, never twice, at most `limit` a run, a REPO pair left to its release,
 *     a target behind a closed gate left unmarked until it opens, marks put
 *     back when queueing fails, A vs B and X vs Y;
 *   - a refused score stored on its target, cleared by the next stored one;
 *     a launch target's 404 that a read of its line item confirms stored as
 *     `gone`, and skipped by every run until a relaunch moves it;
 *   - the daily reconcile run: queues what the sync would post (a score that
 *     moved with nothing queued), never a gated target or a refused score,
 *     each pair once, from any start id, within its budget, past an item it
 *     cannot score, A vs B, X vs Y.
 *
 * Runs only against a local database that is not the shared dev one. Every
 * row carries the suite's suffix and is deleted in afterAll.
 */

import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const H = 60 * 60 * 1000;

/** The classrooms `quizzesVisible` was asked about (the real answer is kept). */
const visibilityAsked = vi.hoisted(() => [] as string[]);
vi.mock('../entitlement.service.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../entitlement.service.ts')>();
  return {
    ...real,
    quizzesVisible: async (classroomId: string) => {
      visibilityAsked.push(classroomId);
      return real.quizzesVisible(classroomId);
    },
  };
});

describe.skipIf(!RUN)('LMS grade passback (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const passback = await import('../ltiPassback.service.ts');
  const queue = await import('../ltiGradeQueue.ts');
  const ags = await import('../ltiAgs.ts');
  const { sealPrivateJwk } = await import('../ltiToolKeySeal.ts');
  const db = getPrisma();
  const suite = `pb${randomBytes(4).toString('hex')}`;
  const made = {
    users: [] as string[],
    platforms: [] as string[],
    org: '',
    toolKey: '',
  };
  let classX = '';
  let classY = '';
  let ownerX = '';
  let ownerY = '';
  let moduleX = '';
  let moduleY = '';
  /** The shared course: one platform and install, a link to X and a link to Y. */
  let base: Awaited<ReturnType<typeof course>>;
  let linkY = '';

  // ─── Fixtures ──────────────────────────────────────────────────────────────

  let serial = 0;
  const next = () => `${suite}-${++serial}`;

  const user = async (tag: string) => {
    const row = await db.user.create({
      data: { name: `${tag} ${suite}`, email: `${tag}-${next()}@example.test` },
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

  const student = async (tag: string, classrooms: string[] = [classX]) => {
    const id = await user(tag);
    for (const c of classrooms) await enrol(c, id);
    return id;
  };

  /** A platform, install and course link to `classroomId` (approved and on unless told otherwise). */
  async function course(
    classroomId: string,
    over: {
      platform?: Record<string, unknown>;
      install?: Record<string, unknown>;
      link?: Record<string, unknown>;
    } = {}
  ) {
    const tag = next();
    const issuer = `https://${tag}.lms.example.com`;
    const platform = await db.ltiPlatform.create({
      data: {
        name: `LMS ${tag}`,
        issuer,
        auth_url: `${issuer}/auth`,
        keys_url: `${issuer}/jwks`,
        api_origin: issuer,
        token_url: `${issuer}/token`,
        kind: 'coursera',
        multi_tenant: false,
        ...over.platform,
      },
    });
    made.platforms.push(platform.id);
    const install = await db.ltiInstall.create({
      data: {
        platform_id: platform.id,
        client_id: `client-${tag}`,
        deployment_id: `dep-${tag}`,
        registered_by: ownerX,
        proven_at: new Date(),
        approved_at: new Date(),
        ...over.install,
      },
    });
    const link = await db.ltiCourseLink.create({
      data: {
        install_id: install.id,
        platform_id: platform.id,
        course_key: `course-${tag}`,
        classroom_id: classroomId,
        approved_at: new Date(),
        learner_accounts: 'lms_only',
        ...over.link,
      },
    });
    return { issuer, platformId: platform.id, installId: install.id, linkId: link.id };
  }

  const linkTo = async (classroomId: string) =>
    (
      await db.ltiCourseLink.create({
        data: {
          install_id: base.installId,
          platform_id: base.platformId,
          course_key: `course-${next()}`,
          classroom_id: classroomId,
          approved_at: new Date(),
          learner_accounts: 'lms_only',
        },
      })
    ).id;

  type Item = { assignmentId: string } | { pageId: string };
  /** A grade target for `userId` on `item`, through `linkId` (the shared X link by default). */
  async function target(
    userId: string,
    item: Item,
    over: {
      linkId?: string;
      lineitem?: string;
      last_score_sent?: number | null;
      last_sent_at?: Date | null;
      created_at?: Date;
    } = {}
  ) {
    const tag = next();
    return db.ltiGradeTarget.create({
      data: {
        user_id: userId,
        user_key: `key-${tag}`,
        lms_user_id: `sub-${tag}`,
        course_link_id: over.linkId ?? base.linkId,
        resource_link_id: `rl-${tag}`,
        lineitem_url: over.lineitem ?? `${base.issuer}/api/lti/courses/1/line_items/${tag}`,
        assignment_id: 'assignmentId' in item ? item.assignmentId : null,
        page_id: 'pageId' in item ? item.pageId : null,
        last_score_sent: over.last_score_sent ?? null,
        last_sent_at: over.last_sent_at ?? null,
        ...(over.created_at ? { created_at: over.created_at } : {}),
      },
    });
  }

  /** A REPO assignment with its repository, in X unless told otherwise. */
  async function repoAssignment(
    over: {
      released?: boolean;
      published?: boolean;
      deadline?: Date | null;
      group?: boolean;
      moduleId?: string;
      classroomId?: string;
    } = {}
  ) {
    const tag = next();
    const repository = await db.repository.create({
      data: {
        classroom_id: over.classroomId ?? classX,
        title: `lab-${tag}`,
        template: 'org/template',
        type: over.group ? 'GROUP' : 'INDIVIDUAL',
        is_published: true,
      },
    });
    const assignment = await db.assignment.create({
      data: {
        module_id: over.moduleId ?? moduleX,
        type: 'REPO',
        repository_id: repository.id,
        title: `Lab ${tag}`,
        slug: `lab-${tag}`,
        weight: 10,
        is_published: over.published ?? true,
        grades_released: over.released ?? true,
        // Ahead by default: not late, and never a missing-work zero.
        student_deadline:
          over.deadline === undefined ? new Date(Date.now() + 7 * 24 * H) : over.deadline,
      },
    });
    return { assignmentId: assignment.id, repositoryId: repository.id };
  }

  /** A submission of `owner` (a student or a team) with `emojis` as its grades. */
  async function submission(
    lab: { assignmentId: string; repositoryId: string },
    owner: { studentId?: string; teamId?: string },
    emojis: string[],
    over: { closedAt?: Date; classroomId?: string; id?: string; createdAt?: Date } = {}
  ) {
    const tag = next();
    const gitRepo = await db.gitRepo.create({
      data: {
        provider: 'GITHUB',
        provider_id: `gr-${tag}`,
        name: `repo-${tag}`,
        classroom_id: over.classroomId ?? classX,
        repository_id: lab.repositoryId,
        student_id: owner.studentId ?? null,
        team_id: owner.teamId ?? null,
      },
    });
    const sub = await db.gitRepoAssignment.create({
      data: {
        provider: 'GITHUB',
        git_repo_id: gitRepo.id,
        assignment_id: lab.assignmentId,
        closed_at: over.closedAt ?? null,
        status: over.closedAt ? 'CLOSED' : 'OPEN',
        ...(over.id ? { id: over.id } : {}),
        ...(over.createdAt ? { created_at: over.createdAt } : {}),
      },
    });
    for (const emoji of emojis) {
      await db.assignmentGrade.create({ data: { git_repo_assignment_id: sub.id, emoji } });
    }
    return sub.id;
  }

  async function page(over: { draft?: boolean; classroomId?: string } = {}) {
    const tag = next();
    const row = await db.page.create({
      data: {
        classroom_id: over.classroomId ?? classX,
        title: `Page ${tag}`,
        slug: `page-${tag}`,
        content_path: `pages/${tag}`,
        created_by: ownerX,
        is_draft: over.draft ?? false,
      },
    });
    return row.id;
  }

  // ─── Seams ─────────────────────────────────────────────────────────────────

  const blocksByPage = new Map<string, unknown>();
  const loadBlocks = vi.fn(async (p: { id: string }) => blocksByPage.get(p.id) ?? []);
  type PostArgs = Parameters<typeof ags.postScore>[0];
  let post = vi.fn(async (_args: PostArgs, _options?: unknown) => ({ posted: true as const }));
  /** The read of a line item after a 404 (`lineItemExists`): there, unless a case says otherwise. */
  type ReadArgs = Parameters<typeof ags.lineItemExists>[0];
  let lineItemExists = vi.fn(async (_args: ReadArgs, _options?: unknown) => true);
  const run = (pair: Parameters<typeof passback.syncGradePair>[0], deps = {}) =>
    passback.syncGradePair(pair, {
      post: post as never,
      lineItemExists: lineItemExists as never,
      loadBlocks: loadBlocks as never,
      ...deps,
    });
  const stored = async (id: string) =>
    db.ltiGradeTarget.findUniqueOrThrow({
      where: { id },
      select: { last_score_sent: true, last_sent_at: true },
    });
  const auditRows = (targetId: string) =>
    db.auditLog.findMany({
      where: { resource_type: 'LTI_GRADE', data: { path: ['target_id'], equals: targetId } },
    });
  const posted = () => post.mock.calls.map(c => c[0]);

  beforeEach(() => {
    post = vi.fn(async (_args: PostArgs, _options?: unknown) => ({ posted: true as const }));
    lineItemExists = vi.fn(async (_args: ReadArgs, _options?: unknown) => true);
    loadBlocks.mockClear();
  });

  beforeAll(async () => {
    made.org = (
      await db.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: suite, login: `org-${suite}` },
      })
    ).id;
    const classroom = async (tag: string) =>
      (
        await db.classroom.create({
          data: {
            slug: `${tag}-${suite}`,
            git_org_id: made.org,
            name: `${tag} ${suite}`,
            content_namespace: `${tag}-${suite}`,
            content_repo: `content-${tag}-${suite}`,
          },
        })
      ).id;
    classX = await classroom('x');
    classY = await classroom('y');
    ownerX = await user('owner-x');
    ownerY = await user('owner-y');
    await enrol(classX, ownerX, 'OWNER');
    await enrol(classY, ownerY, 'OWNER');
    await db.classroomSettings.create({
      data: { classroom_id: classX, late_penalty_points_per_hour: 2 },
    });
    await db.classroomSettings.create({
      data: { classroom_id: classY, late_penalty_points_per_hour: 0 },
    });
    await db.emojiMapping.createMany({
      data: [
        { classroom_id: classX, emoji: '🔥', grade: 100 },
        { classroom_id: classX, emoji: '👍', grade: 80 },
        { classroom_id: classX, emoji: '😐', grade: 50 },
        { classroom_id: classY, emoji: '🔥', grade: 100 },
      ],
    });
    moduleX = (await db.module.create({ data: { classroom_id: classX, title: `M ${suite}` } })).id;
    moduleY = (await db.module.create({ data: { classroom_id: classY, title: `M ${suite}` } })).id;
    base = await course(classX);
    linkY = await linkTo(classY);
  });

  afterAll(async () => {
    if (made.toolKey) await db.ltiToolKey.deleteMany({ where: { id: made.toolKey } });
    // Grade targets, course links, audit rows, pages, assignments and repos go with the classrooms.
    await db.classroom.deleteMany({ where: { id: { in: [classX, classY].filter(Boolean) } } });
    await db.ltiCourseLink.deleteMany({ where: { platform_id: { in: made.platforms } } });
    await db.ltiInstall.deleteMany({ where: { platform_id: { in: made.platforms } } });
    await db.ltiPlatform.deleteMany({ where: { id: { in: made.platforms } } });
    if (made.org) await db.gitOrganization.deleteMany({ where: { id: made.org } });
    await db.user.deleteMany({ where: { id: { in: made.users } } });
  });

  type OwnClassroom = Awaited<ReturnType<typeof classroomWithLink>>;
  /** A classroom of its own (Pro, no late penalty, 👍 = 80) with a course link on the shared install. */
  async function classroomWithLink(tag: string) {
    const classroomId = (
      await db.classroom.create({
        data: {
          slug: `${tag}-${suite}`,
          git_org_id: made.org,
          name: `${tag} ${suite}`,
          content_namespace: `${tag}-${suite}`,
          content_repo: `content-${tag}-${suite}`,
        },
      })
    ).id;
    const owner = await user(`owner-${tag}`);
    await enrol(classroomId, owner, 'OWNER');
    await db.subscription.create({ data: { user_id: owner, tier: 'PRO' } });
    await db.classroomSettings.create({
      data: { classroom_id: classroomId, late_penalty_points_per_hour: 0 },
    });
    await db.emojiMapping.create({ data: { classroom_id: classroomId, emoji: '👍', grade: 80 } });
    const moduleId = (await db.module.create({ data: { classroom_id: classroomId, title: tag } }))
      .id;
    return { classroomId, moduleId, linkId: await linkTo(classroomId) };
  }

  // ─── REPO ──────────────────────────────────────────────────────────────────

  describe('a REPO assignment', () => {
    it('posts the gradebook number (emoji scale, one decimal, out of 100) once released', async () => {
      const lab = await repoAssignment();
      const a = await student('repo-a');
      await submission(lab, { studentId: a }, ['🔥', '👍', '👍']);
      const t = await target(a, lab);
      const outcomes = await run({ assignmentId: lab.assignmentId, userId: a });
      expect(outcomes).toEqual([{ targetId: t.id, result: 'posted' }]);
      expect(post).toHaveBeenCalledTimes(1);
      const platform = await db.ltiPlatform.findUniqueOrThrow({
        where: { id: base.platformId },
        select: { updated_at: true },
      });
      expect(posted()[0]).toMatchObject({
        score: 86.7,
        lmsUserId: t.lms_user_id,
        lineitemUrl: t.lineitem_url,
        apiOrigin: base.issuer,
        // The token cache is kept under the platform's stamp.
        install: {
          id: base.installId,
          token_url: `${base.issuer}/token`,
          stamp: platform.updated_at.getTime(),
        },
      });
      expect((await stored(t.id)).last_score_sent).toBe(86.7);
    });

    it('posts at most 100: an emoji mapped above 100 sends the maximum', async () => {
      await db.emojiMapping.create({ data: { classroom_id: classX, emoji: '🌟', grade: 120 } });
      const lab = await repoAssignment();
      const a = await student('repo-over');
      await submission(lab, { studentId: a }, ['🌟']);
      await target(a, lab);
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect(posted()[0]).toMatchObject({ score: 100 });
    });

    it('applies the late penalty (hours late × points per hour), then rounds', async () => {
      const deadline = new Date(Date.now() - 10 * H);
      const lab = await repoAssignment({ deadline });
      const a = await student('repo-late');
      await submission(lab, { studentId: a }, ['🔥', '👍', '👍'], {
        closedAt: new Date(deadline.getTime() + 3 * H),
      });
      const t = await target(a, lab);
      await run({ assignmentId: lab.assignmentId, userId: a });
      // 86.67 − 3 h × 2 = 80.67
      expect(posted()[0]!.score).toBe(80.7);
      // The hours late are counted from the hand-in, so that is what is sent.
      expect(posted()[0]!.handedInAt).toEqual(new Date(deadline.getTime() + 3 * H));
      expect((await stored(t.id)).last_score_sent).toBe(80.7);
    });

    it('work graded while still open has no hand-in time, and a clear has none', async () => {
      const lab = await repoAssignment();
      const a = await student('repo-open');
      const subId = await submission(lab, { studentId: a }, ['👍']);
      await target(a, lab);
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect(posted()[0]).toMatchObject({ score: 80, handedInAt: null });

      await db.gitRepoAssignment.update({
        where: { id: subId },
        data: { status: 'CLOSED', closed_at: new Date() },
      });
      await db.assignmentGrade.deleteMany({ where: { git_repo_assignment_id: subId } });
      post.mockClear();
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect(posted()[0]).toMatchObject({ score: null, handedInAt: null });
    });

    it('says whether the platform is Canvas', async () => {
      const canvas = await course(classX, { platform: { kind: 'canvas' } });
      const lab = await repoAssignment();
      const a = await student('repo-kinds');
      await submission(lab, { studentId: a }, ['👍']);
      const viaCanvas = await target(a, lab, {
        linkId: canvas.linkId,
        lineitem: `${canvas.issuer}/api/lti/courses/1/line_items/1`,
      });
      const viaCoursera = await target(a, lab);
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect(new Map(posted().map(p => [p.lmsUserId, p.canvas]))).toEqual(
        new Map([
          [viaCanvas.lms_user_id, true],
          [viaCoursera.lms_user_id, false],
        ])
      );
    });

    it('before release posts nothing (unreleased)', async () => {
      const lab = await repoAssignment({ released: false });
      const a = await student('repo-unrel');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab);
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'unreleased' },
      ]);
      expect(post).not.toHaveBeenCalled();
      expect(await stored(t.id)).toEqual({ last_score_sent: null, last_sent_at: null });
      expect(await auditRows(t.id)).toHaveLength(0);
    });

    it('unreleasing after a post posts nothing, and keeps what was sent', async () => {
      const lab = await repoAssignment();
      const a = await student('repo-rerel');
      await submission(lab, { studentId: a }, ['👍']);
      const t = await target(a, lab);
      await run({ assignmentId: lab.assignmentId, userId: a });
      const sent = await stored(t.id);
      expect(sent.last_score_sent).toBe(80);
      await db.assignment.update({
        where: { id: lab.assignmentId },
        data: { grades_released: false },
      });
      post.mockClear();
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'unreleased' },
      ]);
      expect(post).not.toHaveBeenCalled();
      expect(await stored(t.id)).toEqual(sent);
    });

    it('an unpublished assignment posts nothing', async () => {
      const lab = await repoAssignment({ published: false });
      const a = await student('repo-unpub');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab);
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'unpublished' },
      ]);
      expect(post).not.toHaveBeenCalled();
    });

    it('an assignment whose repository is unpublished posts nothing (students cannot see it)', async () => {
      const lab = await repoAssignment();
      const a = await student('repo-hidden');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab);
      await db.repository.update({
        where: { id: lab.repositoryId },
        data: { is_published: false },
      });
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'unpublished' },
      ]);
      expect(post).not.toHaveBeenCalled();
    });

    it('a removed grade after a post posts a clear and stores null', async () => {
      const lab = await repoAssignment();
      const a = await student('repo-clear');
      const sub = await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab);
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect((await stored(t.id)).last_score_sent).toBe(100);
      await db.assignmentGrade.deleteMany({ where: { git_repo_assignment_id: sub } });
      post.mockClear();
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'posted' },
      ]);
      expect(posted()[0]!.score).toBeNull();
      const after = await stored(t.id);
      expect(after.last_score_sent).toBeNull();
      expect(after.last_sent_at).not.toBeNull();
      const rows = await auditRows(t.id);
      expect(rows).toHaveLength(2);
      expect(rows.map(r => r.data).find(d => (d as { cleared?: boolean }).cleared)).toMatchObject({
        cleared: true,
      });
    });

    it('no grade and nothing ever sent: null equals null, nothing posted', async () => {
      const lab = await repoAssignment();
      const a = await student('repo-none');
      await submission(lab, { studentId: a }, []);
      const t = await target(a, lab);
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'same_score' },
      ]);
      expect(post).not.toHaveBeenCalled();
    });
  });

  // ─── Equal score, latest wins ─────────────────────────────────────────────

  describe('equal scores and the latest computation', () => {
    it('a score equal to the last one sent is not posted again', async () => {
      const lab = await repoAssignment();
      const a = await student('same');
      const subId = await submission(lab, { studentId: a }, ['👍']);
      const t = await target(a, lab);
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect(post).toHaveBeenCalledTimes(1);
      post.mockClear();
      // Handed in since, with the same score: a new time alone is not sent.
      await db.gitRepoAssignment.update({
        where: { id: subId },
        data: { status: 'CLOSED', closed_at: new Date() },
      });
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'same_score' },
      ]);
      expect(post).not.toHaveBeenCalled();
      expect(await auditRows(t.id)).toHaveLength(1);
    });

    it('a stored send at or after this computation makes the run stale', async () => {
      const lab = await repoAssignment();
      const a = await student('stale');
      await submission(lab, { studentId: a }, ['🔥']);
      const T = new Date('2026-12-14T12:00:00Z');
      const equal = await target(a, lab, { last_score_sent: 50, last_sent_at: T });
      const later = await target(a, lab, {
        last_score_sent: 50,
        last_sent_at: new Date(T.getTime() + 1000),
      });
      const outcomes = await run({ assignmentId: lab.assignmentId, userId: a }, { now: () => T });
      expect(outcomes).toEqual(
        expect.arrayContaining([
          { targetId: equal.id, result: 'skipped', reason: 'stale' },
          { targetId: later.id, result: 'skipped', reason: 'stale' },
        ])
      );
      expect(post).not.toHaveBeenCalled();
      expect((await stored(equal.id)).last_score_sent).toBe(50);
    });

    it('the conditional write never lets an older computation overwrite a newer send', async () => {
      const lab = await repoAssignment();
      const a = await student('cond');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab, { last_score_sent: 50 });
      const T = new Date('2026-12-14T12:00:00Z');
      const newer = new Date(T.getTime() + H);
      // A run that computed later stores its send while this one is posting.
      post = vi.fn(async (_args: PostArgs) => {
        await db.ltiGradeTarget.update({
          where: { id: t.id },
          data: { last_score_sent: 99, last_sent_at: newer },
        });
        return { posted: true as const };
      });
      const outcomes = await run({ assignmentId: lab.assignmentId, userId: a }, { now: () => T });
      expect(outcomes).toEqual([{ targetId: t.id, result: 'posted' }]);
      expect(await stored(t.id)).toEqual({ last_score_sent: 99, last_sent_at: newer });
      expect(await auditRows(t.id)).toHaveLength(0);
    });

    it('the score is read when the run runs, not when it was queued', async () => {
      const lab = await repoAssignment();
      const a = await student('latest');
      const sub = await submission(lab, { studentId: a }, ['😐']);
      const t = await target(a, lab);
      await db.assignmentGrade.create({ data: { git_repo_assignment_id: sub, emoji: '🔥' } });
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect(posted()[0]!.score).toBe(75);
      expect((await stored(t.id)).last_score_sent).toBe(75);
    });
  });

  // ─── QUIZ ──────────────────────────────────────────────────────────────────

  describe('a QUIZ assignment', () => {
    const savedKey = process.env.TRIGGER_SECRET_KEY;
    const savedToken = process.env.TRIGGER_ACCESS_TOKEN;
    let quizLab = '';
    let quizA = '';
    const completedAt = new Date(Date.now() - H / 2);
    let subId = '';

    beforeAll(async () => {
      process.env.TRIGGER_SECRET_KEY = 'tr_dev_passback_test';
      delete process.env.TRIGGER_ACCESS_TOKEN;
      subId = (await db.subscription.create({ data: { user_id: ownerX, tier: 'PRO' } })).id;
      const quiz = await db.quiz.create({
        data: { classroom_id: classX, name: `Quiz ${suite}`, rubric_prompt: 'r' },
      });
      quizLab = (
        await db.assignment.create({
          data: {
            module_id: moduleX,
            type: 'QUIZ',
            quiz_id: quiz.id,
            title: `Quiz ${suite}`,
            weight: 10,
            is_published: true,
            grades_released: false,
            student_deadline: null,
          },
        })
      ).id;
      quizA = await student('quiz-a');
      await db.quizAttempt.create({
        data: {
          quiz_id: quiz.id,
          user_id: quizA,
          started_at: new Date(Date.now() - H),
          completed_at: completedAt,
          partial_credit_percentage: 75,
        },
      });
    });

    // Each case makes its own target on the one quiz.
    afterEach(async () => {
      await db.ltiGradeTarget.deleteMany({ where: { assignment_id: quizLab } });
    });

    afterAll(() => {
      if (savedKey === undefined) delete process.env.TRIGGER_SECRET_KEY;
      else process.env.TRIGGER_SECRET_KEY = savedKey;
      if (savedToken !== undefined) process.env.TRIGGER_ACCESS_TOKEN = savedToken;
    });

    it('posts the counting attempt’s grade with no release', async () => {
      const t = await target(quizA, { assignmentId: quizLab });
      expect(await run({ assignmentId: quizLab, userId: quizA })).toEqual([
        { targetId: t.id, result: 'posted' },
      ]);
      expect(posted()[0]).toMatchObject({ score: 75, handedInAt: completedAt });
    });

    it('posts nothing while the quiz runtime is not configured', async () => {
      const t = await target(quizA, { assignmentId: quizLab });
      delete process.env.TRIGGER_SECRET_KEY;
      try {
        expect(await run({ assignmentId: quizLab, userId: quizA })).toEqual([
          { targetId: t.id, result: 'skipped', reason: 'quizzes_hidden' },
        ]);
      } finally {
        process.env.TRIGGER_SECRET_KEY = 'tr_dev_passback_test';
      }
      expect(post).not.toHaveBeenCalled();
    });

    it('posts nothing when the classroom is not Pro', async () => {
      const t = await target(quizA, { assignmentId: quizLab });
      await db.subscription.update({
        where: { id: subId },
        data: { ends_at: new Date(Date.now() - H) },
      });
      try {
        expect(await run({ assignmentId: quizLab, userId: quizA })).toEqual([
          { targetId: t.id, result: 'skipped', reason: 'quizzes_hidden' },
        ]);
      } finally {
        await db.subscription.update({ where: { id: subId }, data: { ends_at: null } });
      }
      expect(post).not.toHaveBeenCalled();
    });

    it('posts nothing while the quiz is scheduled (not released to students yet)', async () => {
      const t = await target(quizA, { assignmentId: quizLab });
      await db.assignment.update({
        where: { id: quizLab },
        data: { release_at: new Date(Date.now() + 24 * H) },
      });
      try {
        expect(await run({ assignmentId: quizLab, userId: quizA })).toEqual([
          { targetId: t.id, result: 'skipped', reason: 'unpublished' },
        ]);
      } finally {
        await db.assignment.update({ where: { id: quizLab }, data: { release_at: null } });
      }
      expect(post).not.toHaveBeenCalled();
    });

    it('posts nothing when quizzes are switched off in the class', async () => {
      const t = await target(quizA, { assignmentId: quizLab });
      await db.classroomSettings.update({
        where: { classroom_id: classX },
        data: { quizzes_enabled: false },
      });
      try {
        expect(await run({ assignmentId: quizLab, userId: quizA })).toEqual([
          { targetId: t.id, result: 'skipped', reason: 'quizzes_hidden' },
        ]);
      } finally {
        await db.classroomSettings.update({
          where: { classroom_id: classX },
          data: { quizzes_enabled: true },
        });
      }
      expect(post).not.toHaveBeenCalled();
    });
  });

  // ─── FORM ──────────────────────────────────────────────────────────────────

  it('a FORM assignment never posts', async () => {
    const form = await db.form.create({
      data: {
        classroom_id: classX,
        title: `Form ${suite}`,
        slug: `form-${next()}`,
        access: 'CLASSROOM',
        status: 'OPEN',
        created_by: ownerX,
      },
    });
    const formLab = await db.assignment.create({
      data: {
        module_id: moduleX,
        type: 'FORM',
        form_id: form.id,
        title: `Form ${suite}`,
        weight: 10,
        is_published: true,
        grades_released: true,
      },
    });
    const a = await student('form');
    const t = await target(a, { assignmentId: formLab.id });
    expect(await run({ assignmentId: formLab.id, userId: a })).toEqual([
      { targetId: t.id, result: 'skipped', reason: 'no_grade' },
    ]);
    expect(post).not.toHaveBeenCalled();
  });

  // ─── Pages ─────────────────────────────────────────────────────────────────

  describe('a page', () => {
    it('with no check targets: 100 (complete once opened)', async () => {
      const p = await page();
      blocksByPage.set(p, [
        { id: 'para', type: 'paragraph', props: {}, content: [] },
        { id: 'plain-check', type: 'checkListItem', props: { personal: false } },
        { id: 'plain-heading', type: 'heading', props: { level: 2 } },
      ]);
      const a = await student('page-none');
      const firstOpened = new Date(Date.now() - 5 * H);
      const t = await target(a, { pageId: p }, { created_at: firstOpened });
      // Opened from a second link later: the first launch stands.
      const again = await target(a, { pageId: p }, { created_at: new Date(Date.now() - H) });
      // Another student's earlier launch is not this one's.
      const b = await student('page-none-b');
      await target(b, { pageId: p }, { created_at: new Date(Date.now() - 9 * H) });
      expect(await run({ pageId: p, userId: a })).toEqual([
        { targetId: t.id, result: 'posted' },
        { targetId: again.id, result: 'posted' },
      ]);
      expect(posted().map(s => [s.score, s.handedInAt])).toEqual([
        [100, firstOpened],
        [100, firstOpened],
      ]);
      expect(loadBlocks).toHaveBeenCalled();
    });

    it('with check targets: complete only once that student ticked every one', async () => {
      const p = await page();
      blocksByPage.set(p, [
        { id: 'h-1', type: 'heading', props: { level: 2, checkable: true }, children: [] },
        {
          id: 'col',
          type: 'paragraph',
          children: [{ id: 'c-1', type: 'checkListItem', props: { personal: true } }],
        },
        { id: 'c-shared', type: 'checkListItem', props: { personal: false } },
      ]);
      const a = await student('page-a');
      const b = await student('page-b');
      const ta = await target(a, { pageId: p });
      const hoursAgo = (n: number) => new Date(Date.now() - n * H);
      // B ticked everything; that never completes A's page.
      await db.pageSectionCheck.createMany({
        data: [
          { page_id: p, user_id: b, block_id: 'h-1' },
          { page_id: p, user_id: b, block_id: 'c-1' },
        ],
      });
      expect(await run({ pageId: p, userId: a })).toEqual([
        { targetId: ta.id, result: 'skipped', reason: 'same_score' },
      ]);
      await db.pageSectionCheck.create({
        data: { page_id: p, user_id: a, block_id: 'h-1', checked_at: hoursAgo(3) },
      });
      expect(await run({ pageId: p, userId: a })).toEqual([
        { targetId: ta.id, result: 'skipped', reason: 'same_score' },
      ]);
      expect(post).not.toHaveBeenCalled();
      const lastTick = hoursAgo(2);
      await db.pageSectionCheck.create({
        data: { page_id: p, user_id: a, block_id: 'c-1', checked_at: lastTick },
      });
      // A tick on a block that is no longer a target completes nothing.
      await db.pageSectionCheck.create({ data: { page_id: p, user_id: a, block_id: 'gone' } });
      expect(await run({ pageId: p, userId: a })).toEqual([{ targetId: ta.id, result: 'posted' }]);
      expect(posted()[0]).toMatchObject({ score: 100, handedInAt: lastTick });
      // Unticked again: a score had been sent, so it is cleared.
      await db.pageSectionCheck.deleteMany({ where: { page_id: p, user_id: a, block_id: 'c-1' } });
      post.mockClear();
      expect(await run({ pageId: p, userId: a })).toEqual([{ targetId: ta.id, result: 'posted' }]);
      expect(posted()[0]!.score).toBeNull();
      expect((await stored(ta.id)).last_score_sent).toBeNull();
    });

    it('a page with no body posts nothing, never complete; a failed read throws for a retry', async () => {
      const p = await page();
      const a = await student('page-unreadable');
      const t = await target(a, { pageId: p });
      // No JSON body (no file, or only a legacy HTML one).
      const none = vi.fn(async () => null);
      expect(await run({ pageId: p, userId: a }, { loadBlocks: none })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'unreadable' },
      ]);
      // A read that fails (a 5xx, a body that is not JSON) throws, so the
      // task's retry reads it again.
      const failing = vi.fn(async () => {
        throw new Error('GitHub answered 502');
      });
      await expect(run({ pageId: p, userId: a }, { loadBlocks: failing })).rejects.toBeInstanceOf(
        passback.PageReadError
      );
      expect(post).not.toHaveBeenCalled();
      expect((await stored(t.id)).last_score_sent).toBeNull();
    });

    it('a draft page posts nothing', async () => {
      const p = await page({ draft: true });
      const a = await student('page-draft');
      const t = await target(a, { pageId: p });
      expect(await run({ pageId: p, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'unpublished' },
      ]);
      expect(post).not.toHaveBeenCalled();
    });
  });

  // ─── Gates per target ──────────────────────────────────────────────────────

  describe('each target’s gates', () => {
    it.each([
      ['the course link not approved', { link: { approved_at: null } }],
      ['the course link switched off', { link: { disabled_at: new Date() } }],
      ['the install not approved', { install: { approved_at: null } }],
      ['the install switched off', { install: { disabled_at: new Date() } }],
      ['the platform switched off', { platform: { disabled_at: new Date() } }],
    ])('%s → not_set_up', async (_label, over) => {
      const c = await course(classX, over);
      const lab = await repoAssignment();
      const a = await student('gate');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab, {
        linkId: c.linkId,
        lineitem: `${c.issuer}/lineitems/1`,
      });
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'not_set_up' },
      ]);
      expect(post).not.toHaveBeenCalled();
    });

    it('a line item off the install’s API origin → off_origin', async () => {
      const lab = await repoAssignment();
      const a = await student('off-origin');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab, { lineitem: 'https://elsewhere.example.net/lineitems/1' });
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'off_origin' },
      ]);
      expect(post).not.toHaveBeenCalled();
    });

    it('the install’s own API origin wins over the platform’s', async () => {
      const c = await course(classX, { install: { api_origin: 'https://tenant.lms.example.org' } });
      const lab = await repoAssignment();
      const a = await student('install-origin');
      await submission(lab, { studentId: a }, ['🔥']);
      const onPlatform = await target(a, lab, {
        linkId: c.linkId,
        lineitem: `${c.issuer}/lineitems/1`,
      });
      const onInstall = await target(a, lab, {
        linkId: c.linkId,
        lineitem: 'https://tenant.lms.example.org/lineitems/1',
      });
      const outcomes = await run({ assignmentId: lab.assignmentId, userId: a });
      expect(outcomes).toEqual(
        expect.arrayContaining([
          { targetId: onPlatform.id, result: 'skipped', reason: 'off_origin' },
          { targetId: onInstall.id, result: 'posted' },
        ])
      );
      expect(posted()[0]!.apiOrigin).toBe('https://tenant.lms.example.org');
    });

    /** A course on a hosted Canvas platform (`https://*.instructure.com`) whose install holds `apiOrigin`. */
    const hostedCanvas = (apiOrigin: string, kind = 'canvas') =>
      course(classX, {
        platform: { kind, multi_tenant: true, api_origin: 'https://*.instructure.com' },
        install: { api_origin: apiOrigin },
      });

    it('a Canvas school on its own address: scores go to it or to an instructure.com host, nowhere else', async () => {
      const c = await hostedCanvas('https://canvas.school.example');
      const lab = await repoAssignment();
      const a = await student('own-address');
      await submission(lab, { studentId: a }, ['🔥']);
      const on = (lineitem: string) => target(a, lab, { linkId: c.linkId, lineitem });
      const own = await on('https://canvas.school.example/api/lti/courses/1/line_items/1');
      const primary = await on('https://school.instructure.com/api/lti/courses/1/line_items/2');
      const elsewhere = await on('https://elsewhere.example.net/api/lti/courses/1/line_items/3');
      const port = await on('https://school.instructure.com:8443/api/lti/courses/1/line_items/4');
      const outcomes = await run({ assignmentId: lab.assignmentId, userId: a });
      expect(outcomes).toEqual(
        expect.arrayContaining([
          { targetId: own.id, result: 'posted' },
          { targetId: primary.id, result: 'posted' },
          { targetId: elsewhere.id, result: 'skipped', reason: 'off_origin' },
          { targetId: port.id, result: 'skipped', reason: 'off_origin' },
        ])
      );
      // Each score's bearer goes to the host its line item is on.
      expect(posted().map(args => [args.lineitemUrl, args.apiOrigin])).toEqual(
        expect.arrayContaining([
          [own.lineitem_url, 'https://canvas.school.example'],
          [primary.lineitem_url, 'https://school.instructure.com'],
        ])
      );
      expect(posted()).toHaveLength(2);
    });

    it.each([
      ['a Canvas school on an instructure.com address', 'https://school.instructure.com', 'canvas'],
      ['another kind of platform', 'https://lms.school.example', 'coursera'],
    ])(
      '%s: a line item on another instructure.com host → off_origin',
      async (_label, origin, kind) => {
        const c = await hostedCanvas(origin, kind);
        const lab = await repoAssignment();
        const a = await student(`other-tenant-${kind}`);
        await submission(lab, { studentId: a }, ['🔥']);
        const t = await target(a, lab, {
          linkId: c.linkId,
          lineitem: 'https://other.instructure.com/api/lti/courses/1/line_items/1',
        });
        expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
          { targetId: t.id, result: 'skipped', reason: 'off_origin' },
        ]);
        expect(post).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['a pending student (invite not accepted)', 'pending'],
      ['an assistant', 'assistant'],
      ['a teacher', 'teacher'],
      ['a removed student (no membership left)', 'removed'],
      ['a student of the other classroom only', 'other'],
    ])('%s → not_student', async (_label, kind) => {
      const lab = await repoAssignment();
      const u = await user(`ns-${kind}`);
      if (kind === 'pending') await enrol(classX, u, 'STUDENT', false);
      if (kind === 'assistant') await enrol(classX, u, 'ASSISTANT');
      if (kind === 'teacher') await enrol(classX, u, 'TEACHER');
      if (kind === 'other') await enrol(classY, u);
      // The repo and its released grade are still there.
      await submission(lab, { studentId: u }, ['🔥']);
      const t = await target(u, lab, { last_score_sent: 50 });
      expect(await run({ assignmentId: lab.assignmentId, userId: u })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'not_student' },
      ]);
      expect(post).not.toHaveBeenCalled();
      expect((await stored(t.id)).last_score_sent).toBe(50);
    });

    it('X vs Y: a link of Y naming an assignment of X posts nothing', async () => {
      const lab = await repoAssignment();
      const a = await student('xy-repo', [classX, classY]);
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab, { linkId: linkY, last_score_sent: 50 });
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'other_classroom' },
      ]);
      expect(post).not.toHaveBeenCalled();
      expect((await stored(t.id)).last_score_sent).toBe(50);
    });

    it('X vs Y: a link of Y naming a page of X posts nothing, while X’s own link posts', async () => {
      const p = await page();
      blocksByPage.set(p, []);
      const a = await student('xy-page', [classX, classY]);
      const viaY = await target(a, { pageId: p }, { linkId: linkY });
      const viaX = await target(a, { pageId: p });
      const outcomes = await run({ pageId: p, userId: a });
      expect(outcomes).toEqual(
        expect.arrayContaining([
          { targetId: viaY.id, result: 'skipped', reason: 'other_classroom' },
          { targetId: viaX.id, result: 'posted' },
        ])
      );
      expect(post).toHaveBeenCalledTimes(1);
      expect(posted()[0]!.lmsUserId).toBe(viaX.lms_user_id);
      expect((await stored(viaY.id)).last_score_sent).toBeNull();
    });

    it('pairScore reads only the classroom it is given', async () => {
      const lab = await repoAssignment();
      const a = await student('ps', [classX, classY]);
      await submission(lab, { studentId: a }, ['🔥']);
      expect(
        await passback.pairScore({ assignmentId: lab.assignmentId, userId: a }, classY)
      ).toEqual({ skip: 'item_gone' });
      expect(
        await passback.pairScore({ assignmentId: lab.assignmentId, userId: a }, classX)
      ).toEqual({ score: 100, handedInAt: null });
    });
  });

  // ─── A vs B, teams ─────────────────────────────────────────────────────────

  describe('who gets which score', () => {
    it('A vs B: each target gets its own student’s score, never the other’s', async () => {
      const lab = await repoAssignment();
      const a = await student('ab-a');
      const b = await student('ab-b');
      await submission(lab, { studentId: a }, ['🔥']);
      await submission(lab, { studentId: b }, ['😐']);
      const ta = await target(a, lab);
      const tb = await target(b, lab);
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: ta.id, result: 'posted' },
      ]);
      expect(posted()).toHaveLength(1);
      expect(posted()[0]).toMatchObject({ lmsUserId: ta.lms_user_id, score: 100 });
      expect((await stored(tb.id)).last_score_sent).toBeNull();
      post.mockClear();
      await run({ assignmentId: lab.assignmentId, userId: b });
      expect(posted()).toEqual([expect.objectContaining({ lmsUserId: tb.lms_user_id, score: 50 })]);
      expect((await stored(ta.id)).last_score_sent).toBe(100);
      expect((await stored(tb.id)).last_score_sent).toBe(50);
    });

    it('a team repo’s grade reaches every team member’s target', async () => {
      const lab = await repoAssignment({ group: true });
      const t1 = await student('team-1');
      const t2 = await student('team-2');
      const outsider = await student('team-out');
      const team = await db.team.create({
        data: {
          classroom_id: classX,
          name: `Team ${suite}`,
          slug: `team-${next()}`,
          memberships: { create: [{ user_id: t1 }, { user_id: t2 }] },
        },
      });
      const sub = await submission(lab, { teamId: team.id }, ['👍']);
      const target1 = await target(t1, lab);
      const target2 = await target(t2, lab);
      const targetOut = await target(outsider, lab);
      await run({ assignmentId: lab.assignmentId, userId: t1 });
      await run({ assignmentId: lab.assignmentId, userId: t2 });
      await run({ assignmentId: lab.assignmentId, userId: outsider });
      expect((await stored(target1.id)).last_score_sent).toBe(80);
      expect((await stored(target2.id)).last_score_sent).toBe(80);
      expect((await stored(targetOut.id)).last_score_sent).toBeNull();

      // The queue expands the team's submission to every member.
      expect(await queue.submissionScopes([sub])).toEqual([
        { assignmentId: lab.assignmentId, userIds: expect.arrayContaining([t1, t2]) },
      ]);
    });
  });

  // ─── LMS refusals and retries ──────────────────────────────────────────────

  describe('LMS answers', () => {
    it.each([
      ['a 400', 'http_error', 400],
      ['a 404', 'http_error', 404],
      ['a 422', 'http_error', 422],
    ] as const)(
      '%s refusing the score is refused, not thrown; no score stored or audited, the refused score kept',
      async (_label, refused, status) => {
        const lab = await repoAssignment();
        const a = await student('refused');
        await submission(lab, { studentId: a }, ['🔥']);
        const t = await target(a, lab, { last_score_sent: 50 });
        post = vi.fn(async (_args: PostArgs) => ({
          posted: false as const,
          refused,
          status,
        })) as never;
        expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
          { targetId: t.id, result: 'refused', reason: refused, status },
        ]);
        expect(await stored(t.id)).toEqual({ last_score_sent: 50, last_sent_at: null });
        expect(await auditRows(t.id)).toHaveLength(0);
        const row = await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } });
        expect(row.refused_score).toBe(100);
        expect(row.refused_at).not.toBeNull();

        // Accepted later: the score is stored and the refusal forgotten.
        post = vi.fn(async (_args: PostArgs) => ({ posted: true as const })) as never;
        expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
          { targetId: t.id, result: 'posted' },
        ]);
        expect(await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({
          last_score_sent: 100,
          refused_score: null,
          refused_at: null,
        });
      }
    );

    it.each([
      ['a 403 (a permission answer)', { refused: 'http_error', status: 403 }],
      ['a refusal with no HTTP status (the line item URL)', { refused: 'bad_url' }],
    ] as const)('%s is refused, and not stored as a refusal of the score', async (_l, answer) => {
      const lab = await repoAssignment();
      const a = await student('refused-not-kept');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab);
      post = vi.fn(async (_args: PostArgs) => ({ posted: false as const, ...answer })) as never;
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        {
          targetId: t.id,
          result: 'refused',
          reason: answer.refused,
          ...('status' in answer ? { status: answer.status } : {}),
        },
      ]);
      expect(
        await db.ltiGradeTarget.findUniqueOrThrow({
          where: { id: t.id },
          select: { refused_score: true, refused_at: true, last_score_sent: true },
        })
      ).toEqual({ refused_score: null, refused_at: null, last_score_sent: null });
    });

    it('a token refusal is not remembered as the target’s refusal', async () => {
      const lab = await repoAssignment();
      const a = await student('token-refused');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab);
      post = vi.fn(async () => {
        throw new ags.AgsError('token_refused', { status: 400, retry: false });
      }) as never;
      expect(await run({ assignmentId: lab.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'refused', reason: 'token_refused', status: 400 },
      ]);
      expect(
        await db.ltiGradeTarget.findUniqueOrThrow({
          where: { id: t.id },
          select: { refused_score: true, refused_at: true },
        })
      ).toEqual({ refused_score: null, refused_at: null });
    });

    it('a retryable failure throws after the other targets were tried; nothing stored for it', async () => {
      const lab = await repoAssignment();
      const a = await student('retry');
      await submission(lab, { studentId: a }, ['🔥']);
      const failing = await target(a, lab, { created_at: new Date(Date.now() - 2000) });
      const fine = await target(a, lab, { created_at: new Date(Date.now() - 1000) });
      post = vi.fn(async (args: PostArgs) => {
        if (args.lineitemUrl === failing.lineitem_url) {
          throw new ags.AgsError('score_http_error', { status: 503, retry: true });
        }
        return { posted: true as const };
      }) as never;
      const error = await run({ assignmentId: lab.assignmentId, userId: a }).catch(e => e);
      expect(error).toBeInstanceOf(ags.AgsError);
      expect(error).toMatchObject({ retry: true, status: 503 });
      expect(post).toHaveBeenCalledTimes(2);
      expect(await stored(failing.id)).toEqual({ last_score_sent: null, last_sent_at: null });
      expect((await stored(fine.id)).last_score_sent).toBe(100);
      expect(await auditRows(failing.id)).toHaveLength(0);
      expect(await auditRows(fine.id)).toHaveLength(1);
    });

    it('no tool key throws AgsError retry false', async () => {
      const lab = await repoAssignment();
      const a = await student('nokey');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab);
      post = vi.fn(async () => {
        throw new ags.AgsError('no_tool_key', { retry: false });
      }) as never;
      await expect(run({ assignmentId: lab.assignmentId, userId: a })).rejects.toMatchObject({
        code: 'no_tool_key',
        retry: false,
      });
      expect(await stored(t.id)).toEqual({ last_score_sent: null, last_sent_at: null });
    });
  });

  // ─── Audit ─────────────────────────────────────────────────────────────────

  describe('audit', () => {
    it('one system row per posted score, with ids and the score only', async () => {
      const lab = await repoAssignment();
      const a = await student('audit');
      await submission(lab, { studentId: a }, ['👍']);
      const t = await target(a, lab);
      await run({ assignmentId: lab.assignmentId, userId: a });
      const rows = await auditRows(t.id);
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row).toMatchObject({
        user_id: null,
        role: null,
        classroom_id: classX,
        resource_type: 'LTI_GRADE',
        resource_id: a,
        action: 'UPDATE',
      });
      expect(row!.data).toEqual({
        target_id: t.id,
        course_link_id: base.linkId,
        assignment_id: lab.assignmentId,
        score: 80,
        actor: 'system',
        tool: 'lti-grade-sync',
      });
    });

    it('a page’s row names the page', async () => {
      const p = await page();
      const a = await student('audit-page');
      const t = await target(a, { pageId: p });
      await run({ pageId: p, userId: a });
      const [row] = await auditRows(t.id);
      expect(row!.data).toEqual({
        target_id: t.id,
        course_link_id: base.linkId,
        page_id: p,
        score: 100,
        actor: 'system',
        tool: 'lti-grade-sync',
      });
    });

    it('no row when nothing was posted', async () => {
      const lab = await repoAssignment({ released: false });
      const a = await student('audit-none');
      await submission(lab, { studentId: a }, ['👍']);
      const t = await target(a, lab);
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect(await auditRows(t.id)).toHaveLength(0);
    });
  });

  // ─── The real AGS call ─────────────────────────────────────────────────────

  describe('through the real AGS client (fake LMS behind ltiFetch’s seams)', () => {
    const lms = (scoreStatus: number) => {
      const requests: { url: string; body?: string; headers: Record<string, string> }[] = [];
      const agsSeams = {
        resolveAll: async () => [{ address: '93.184.216.34', family: 4 as const }],
        send: async (
          url: URL,
          _pinned: unknown,
          init: { headers: Record<string, string>; body?: string }
        ) => {
          requests.push({ url: url.toString(), body: init.body, headers: init.headers });
          const isToken = url.pathname === '/token';
          const status = isToken ? 200 : scoreStatus;
          const body = isToken ? JSON.stringify({ access_token: 'tok', expires_in: 3600 }) : '';
          return {
            status,
            headers: {},
            chunks: (async function* () {
              if (body) yield body;
            })(),
            destroy() {},
          };
        },
      };
      return { agsSeams, requests };
    };

    beforeAll(async () => {
      const { generateKeyPairSync } = await import('node:crypto');
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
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
    beforeEach(() => ags.clearTokenCache());

    it('a 403 from the LMS is refused: no throw, nothing stored, no audit row, no refusal kept', async () => {
      const lab = await repoAssignment();
      const a = await student('real-403');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab, { last_score_sent: 50 });
      const { agsSeams, requests } = lms(403);
      const outcomes = await passback.syncGradePair(
        { assignmentId: lab.assignmentId, userId: a },
        { agsSeams: agsSeams as never, loadBlocks: loadBlocks as never }
      );
      expect(outcomes).toEqual([
        { targetId: t.id, result: 'refused', reason: 'http_error', status: 403 },
      ]);
      expect(requests.some(r => r.url.endsWith('/scores'))).toBe(true);
      expect(await stored(t.id)).toEqual({ last_score_sent: 50, last_sent_at: null });
      expect(await auditRows(t.id)).toHaveLength(0);
      // A permission answer is not a refusal of the score: the next run tries again.
      expect(
        (await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } })).refused_score
      ).toBeNull();
    });

    it('a 404 read with the read-only line-item scope; an install not granted it marks nothing gone, sent again the next day', async () => {
      const lab = await repoAssignment();
      const a = await student('real-noscope');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab);
      const asked: string[] = [];
      const reads: string[] = [];
      const agsSeams = {
        resolveAll: async () => [{ address: '93.184.216.34', family: 4 as const }],
        send: async (url: URL, _pinned: unknown, init: { method: string; body?: string }) => {
          const answer = (status: number, body?: unknown) => ({
            status,
            headers: {},
            chunks: (async function* () {
              if (body !== undefined) yield JSON.stringify(body);
            })(),
            destroy() {},
          });
          if (url.pathname === '/token') {
            const scope = new URLSearchParams(init.body).get('scope') ?? '';
            asked.push(scope);
            // The install was granted the score scope only.
            return scope === ags.AGS_LINEITEM_READ_SCOPE
              ? answer(400, { error: 'invalid_scope' })
              : answer(200, { access_token: 'tok', expires_in: 3600 });
          }
          if (init.method === 'GET') reads.push(url.toString());
          return answer(404);
        },
      };
      const pair = { assignmentId: lab.assignmentId, userId: a };
      expect(
        await passback.syncGradePair(pair, {
          agsSeams: agsSeams as never,
          loadBlocks: loadBlocks as never,
        })
      ).toEqual([{ targetId: t.id, result: 'refused', reason: 'http_error', status: 404 }]);
      // The read after the 404 asked for the read-only line-item scope, was
      // refused its token, and so never read the line item.
      expect(asked).toEqual([ags.AGS_SCORE_SCOPE, ags.AGS_LINEITEM_READ_SCOPE]);
      expect(reads).toEqual([]);
      // A plain refusal, not a removed line item: the next day's run sends it again.
      expect(
        await db.ltiGradeTarget.findUniqueOrThrow({
          where: { id: t.id },
          select: { refused_score: true, refused_reason: true },
        })
      ).toEqual({ refused_score: 100, refused_reason: null });
      const queuedNow: unknown[] = [];
      await passback.reconcileGradeTargets({
        batchTrigger: async (_id, items) => {
          queuedNow.push(...items.map(i => i.payload));
        },
        classroomIds: [classX],
        loadBlocks: loadBlocks as never,
      });
      expect(queuedNow).toContainEqual(pair);
    });

    it('a 422 from the LMS is refused and kept as the refused score', async () => {
      const lab = await repoAssignment();
      const a = await student('real-422');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab);
      const { agsSeams } = lms(422);
      expect(
        await passback.syncGradePair(
          { assignmentId: lab.assignmentId, userId: a },
          { agsSeams: agsSeams as never, loadBlocks: loadBlocks as never }
        )
      ).toEqual([{ targetId: t.id, result: 'refused', reason: 'http_error', status: 422 }]);
      expect(
        (await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } })).refused_score
      ).toBe(100);
    });

    it('a 200 posts the score body to the line item’s scores for that LMS user', async () => {
      const lab = await repoAssignment();
      const a = await student('real-200');
      await submission(lab, { studentId: a }, ['🔥', '👍', '👍']);
      const t = await target(a, lab);
      const { agsSeams, requests } = lms(200);
      const outcomes = await passback.syncGradePair(
        { assignmentId: lab.assignmentId, userId: a },
        { agsSeams: agsSeams as never, loadBlocks: loadBlocks as never }
      );
      expect(outcomes).toEqual([{ targetId: t.id, result: 'posted' }]);
      const score = requests.find(r => r.url === `${t.lineitem_url}/scores`)!;
      expect(score.headers.authorization).toBe('Bearer tok');
      expect(JSON.parse(score.body!)).toMatchObject({
        userId: t.lms_user_id,
        scoreGiven: 86.7,
        scoreMaximum: 100,
        gradingProgress: 'FullyGraded',
      });
      expect((await stored(t.id)).last_score_sent).toBe(86.7);
      expect(await auditRows(t.id)).toHaveLength(1);
    });

    // The fake platform script (scripts/lti-fake-platform.mjs) over real http
    // on localhost: it checks the client assertion against the published tool
    // keys and lists the score it received.
    it('posts through the fake platform script: a verified token, the score received', async () => {
      const { request } = await import('node:http');
      const script = new URL('../../../../../scripts/lti-fake-platform.mjs', import.meta.url);
      const { serve } = await import(script.href);
      const keys = await db.ltiToolKey.findMany({ select: { kid: true, public_jwk: true } });
      const install = await db.ltiInstall.findUniqueOrThrow({ where: { id: base.installId } });
      const received: Record<string, unknown>[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const server = await serve(
        {
          tool: 'https://tool.example.test',
          public: base.issuer,
          port: 0,
          client: install.client_id,
        },
        {
          toolJwks: {
            keys: keys.map(k => ({ ...(k.public_jwk as object), kid: k.kid, alg: 'RS256' })),
          },
          scores: received,
        }
      );
      try {
        const port = (server.address() as { port: number }).port;
        const agsSeams = {
          resolveAll: async () => [{ address: '93.184.216.34', family: 4 as const }],
          send: (
            url: URL,
            _pinned: unknown,
            init: { method: string; headers: Record<string, string>; body?: string }
          ) =>
            new Promise((resolve, reject) => {
              const req = request(
                {
                  host: '127.0.0.1',
                  port,
                  method: init.method,
                  path: url.pathname + url.search,
                  headers: init.headers,
                },
                res =>
                  resolve({
                    status: res.statusCode ?? 0,
                    headers: res.headers,
                    chunks: res,
                    destroy: () => res.destroy(),
                  })
              );
              req.on('error', reject);
              if (init.body) req.write(init.body);
              req.end();
            }),
        };
        const lab = await repoAssignment();
        const a = await student('fake-platform');
        await submission(lab, { studentId: a }, ['🔥', '👍', '👍']);
        const t = await target(a, lab);
        const outcomes = await passback.syncGradePair(
          { assignmentId: lab.assignmentId, userId: a },
          { agsSeams: agsSeams as never, loadBlocks: loadBlocks as never }
        );
        expect(outcomes).toEqual([{ targetId: t.id, result: 'posted' }]);
        expect(received).toMatchObject([
          { lineitem: t.lineitem_url, userId: t.lms_user_id, scoreGiven: 86.7, status: 200 },
        ]);
        expect((await stored(t.id)).last_score_sent).toBe(86.7);
      } finally {
        log.mockRestore();
        await new Promise(resolve => server.close(resolve));
      }
    });

    // One LMS refusing Classmoji's token request is that LMS's refusal: the
    // pair's targets on other LMSs are still posted.
    it('a token refusal from one LMS does not stop the targets on another', async () => {
      const refusing = await course(classX);
      const lab = await repoAssignment();
      const a = await student('real-token-400');
      await submission(lab, { studentId: a }, ['🔥']);
      const onRefusing = await target(a, lab, {
        linkId: refusing.linkId,
        lineitem: `${refusing.issuer}/lineitems/1`,
        created_at: new Date(Date.now() - 2000),
      });
      const onBase = await target(a, lab, { created_at: new Date(Date.now() - 1000) });
      const refusingHost = new URL(refusing.issuer).host;
      const agsSeams = {
        resolveAll: async () => [{ address: '93.184.216.34', family: 4 as const }],
        send: async (url: URL) => {
          const isToken = url.pathname === '/token';
          const status = isToken && url.host === refusingHost ? 400 : 200;
          const body =
            isToken && status === 200
              ? JSON.stringify({ access_token: 'tok', expires_in: 3600 })
              : '';
          return {
            status,
            headers: {},
            chunks: (async function* () {
              if (body) yield body;
            })(),
            destroy() {},
          };
        },
      };
      const outcomes = await passback.syncGradePair(
        { assignmentId: lab.assignmentId, userId: a },
        { agsSeams: agsSeams as never, loadBlocks: loadBlocks as never }
      );
      expect(outcomes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ targetId: onRefusing.id, result: 'refused' }),
          { targetId: onBase.id, result: 'posted' },
        ])
      );
      expect((await stored(onBase.id)).last_score_sent).toBe(100);
    });

    it('a 503 throws a retryable AgsError and stores nothing', async () => {
      const lab = await repoAssignment();
      const a = await student('real-503');
      await submission(lab, { studentId: a }, ['🔥']);
      const t = await target(a, lab);
      const { agsSeams } = lms(503);
      await expect(
        passback.syncGradePair(
          { assignmentId: lab.assignmentId, userId: a },
          { agsSeams: agsSeams as never, loadBlocks: loadBlocks as never }
        )
      ).rejects.toMatchObject({ name: 'AgsError', retry: true, status: 503 });
      expect(await stored(t.id)).toEqual({ last_score_sent: null, last_sent_at: null });
    });
  });

  // ─── The queue on the same rows ────────────────────────────────────────────

  // ─── Missing work at a passed deadline ─────────────────────────────────────

  describe('missing work at a passed deadline (the hourly deadline run)', () => {
    const savedKey = process.env.TRIGGER_SECRET_KEY;
    const savedToken = process.env.TRIGGER_ACCESS_TOKEN;
    /** Classrooms of their own, so other cases' targets never reach these runs. */
    let z: OwnClassroom;
    let w: OwnClassroom;
    const ago = (hours: number) => new Date(Date.now() - hours * H);

    const lab = (c: typeof z, over: Parameters<typeof repoAssignment>[0] = {}) =>
      repoAssignment({ moduleId: c.moduleId, classroomId: c.classroomId, ...over });
    const openSub = (
      c: typeof z,
      l: { assignmentId: string; repositoryId: string },
      studentId: string
    ) => submission(l, { studentId }, [], { classroomId: c.classroomId });

    async function quizLab(c: typeof z, deadline: Date | null) {
      const quiz = await db.quiz.create({
        data: { classroom_id: c.classroomId, name: `DQ ${next()}`, rubric_prompt: 'r' },
      });
      const row = await db.assignment.create({
        data: {
          module_id: c.moduleId,
          type: 'QUIZ',
          quiz_id: quiz.id,
          title: `DQ ${next()}`,
          weight: 10,
          is_published: true,
          student_deadline: deadline,
        },
      });
      return { assignmentId: row.id, quizId: quiz.id };
    }

    let batches: { id: string; items: { payload: { assignmentId: string; userId: string } }[] }[];
    const batchTrigger = vi.fn(async (id: string, items: unknown[]) => {
      batches.push({ id, items: items as (typeof batches)[number]['items'] });
    });
    const deadlineRun = (over: Partial<Parameters<typeof passback.queueDeadlineSyncs>[0]> = {}) =>
      passback.queueDeadlineSyncs({
        batchTrigger,
        classroomIds: [z.classroomId, w.classroomId],
        ...over,
      });
    const queuedPairs = () =>
      batches.flatMap(b => b.items.map(i => `${i.payload.assignmentId}:${i.payload.userId}`));
    const marked = async (targetId: string) =>
      (
        await db.ltiGradeTarget.findUniqueOrThrow({
          where: { id: targetId },
          select: { deadline_handled_for: true },
        })
      ).deadline_handled_for;

    beforeAll(async () => {
      process.env.TRIGGER_SECRET_KEY = 'tr_dev_passback_test';
      delete process.env.TRIGGER_ACCESS_TOKEN;
      z = await classroomWithLink('dz');
      w = await classroomWithLink('dw');
    });

    beforeEach(() => {
      batches = [];
      batchTrigger.mockClear();
    });

    afterAll(async () => {
      await db.classroom.deleteMany({
        where: { id: { in: [z?.classroomId, w?.classroomId].filter(Boolean) as string[] } },
      });
      if (savedKey === undefined) delete process.env.TRIGGER_SECRET_KEY;
      else process.env.TRIGGER_SECRET_KEY = savedKey;
      if (savedToken !== undefined) process.env.TRIGGER_ACCESS_TOKEN = savedToken;
    });

    it('after the deadline: queues each student with no submission, and the sync posts the 0', async () => {
      const repo = await lab(z, { deadline: ago(2) });
      const quiz = await quizLab(z, ago(2));
      const a = await student('dl-a', [z.classroomId]);
      await openSub(z, repo, a);
      const tRepo = await target(a, repo, { linkId: z.linkId });
      const tQuiz = await target(a, quiz, { linkId: z.linkId });

      expect(await deadlineRun()).toEqual({ handled: 2, queued: 2 });
      expect(batches.every(b => b.id === queue.LTI_GRADE_SYNC_TASK_ID)).toBe(true);
      expect(new Set(queuedPairs())).toEqual(
        new Set([`${repo.assignmentId}:${a}`, `${quiz.assignmentId}:${a}`])
      );
      expect(batches[0]!.items[0]).toMatchObject({
        options: { concurrencyKey: expect.any(String), debounce: expect.any(Object) },
      });
      // The sync of each queued pair posts the gradebook's 0.
      await run({ assignmentId: repo.assignmentId, userId: a });
      await run({ assignmentId: quiz.assignmentId, userId: a });
      expect(posted().map(p => p.score)).toEqual([0, 0]);
      // MUTATION: send the deadline as the time → the LMS shows a hand-in.
      expect(posted().map(p => p.handedInAt)).toEqual([null, null]);
      expect((await stored(tRepo.id)).last_score_sent).toBe(0);
      expect((await stored(tQuiz.id)).last_score_sent).toBe(0);
    });

    it('before the deadline: queues and marks nothing', async () => {
      const repo = await lab(z, { deadline: new Date(Date.now() + H) });
      const quiz = await quizLab(z, new Date(Date.now() + H));
      const a = await student('dl-before', [z.classroomId]);
      await openSub(z, repo, a);
      const t1 = await target(a, repo, { linkId: z.linkId });
      const t2 = await target(a, quiz, { linkId: z.linkId });
      await deadlineRun();
      expect(queuedPairs().filter(k => k.endsWith(`:${a}`))).toEqual([]);
      expect(await marked(t1.id)).toBeNull();
      expect(await marked(t2.id)).toBeNull();
    });

    it('bought hours delay it, for a repo and a quiz, until the extended deadline passes', async () => {
      const repo = await lab(z, { deadline: ago(2) });
      const quiz = await quizLab(z, ago(2));
      const a = await student('dl-ext', [z.classroomId]);
      const subId = await openSub(z, repo, a);
      await db.tokenTransaction.create({
        data: {
          classroom_id: z.classroomId,
          student_id: a,
          git_repo_assignment_id: subId,
          amount: -3,
          type: 'PURCHASE',
          hours_purchased: 3,
          balance_after: 0,
        },
      });
      await db.tokenTransaction.create({
        data: {
          classroom_id: z.classroomId,
          student_id: a,
          assignment_id: quiz.assignmentId,
          amount: -3,
          type: 'PURCHASE',
          hours_purchased: 3,
          balance_after: 0,
        },
      });
      const tRepo = await target(a, repo, { linkId: z.linkId });
      const tQuiz = await target(a, quiz, { linkId: z.linkId });
      // Deadline two hours ago plus three bought: an hour still to go.
      await deadlineRun();
      expect(queuedPairs().filter(k => k.endsWith(`:${a}`))).toEqual([]);
      expect(await marked(tRepo.id)).toBeNull();
      // Two hours on, the extended deadline has passed (other cases' later
      // deadlines may pass too: only this student's pairs are checked).
      await deadlineRun({ now: new Date(Date.now() + 2 * H) });
      expect(new Set(queuedPairs().filter(k => k.endsWith(`:${a}`)))).toEqual(
        new Set([`${repo.assignmentId}:${a}`, `${quiz.assignmentId}:${a}`])
      );
      const repoDeadline = await db.assignment.findUniqueOrThrow({
        where: { id: repo.assignmentId },
        select: { student_deadline: true },
      });
      expect((await marked(tRepo.id))?.getTime()).toBe(
        repoDeadline.student_deadline!.getTime() + 3 * H
      );
      expect(await marked(tQuiz.id)).not.toBeNull();
    });

    it('a later submission replaces the 0; a re-run queues nothing new', async () => {
      const repo = await lab(z, { deadline: ago(2) });
      const a = await student('dl-later', [z.classroomId]);
      const subId = await openSub(z, repo, a);
      const t = await target(a, repo, { linkId: z.linkId });
      await deadlineRun();
      await run({ assignmentId: repo.assignmentId, userId: a });
      expect((await stored(t.id)).last_score_sent).toBe(0);

      // Submitted late and graded: the submission's own sync posts its grade.
      await db.gitRepoAssignment.update({
        where: { id: subId },
        data: { status: 'CLOSED', closed_at: new Date() },
      });
      await db.assignmentGrade.create({ data: { git_repo_assignment_id: subId, emoji: '👍' } });
      post.mockClear();
      await run({ assignmentId: repo.assignmentId, userId: a });
      expect(posted().map(p => p.score)).toEqual([80]);
      expect((await stored(t.id)).last_score_sent).toBe(80);

      batches = [];
      expect(await deadlineRun()).toEqual({ handled: 0, queued: 0 });
    });

    it('a later extension replaces the 0 (a clear), and its new deadline queues once more', async () => {
      const repo = await lab(z, { deadline: ago(2) });
      const a = await student('dl-later-ext', [z.classroomId]);
      const subId = await openSub(z, repo, a);
      const t = await target(a, repo, { linkId: z.linkId });
      await deadlineRun();
      await run({ assignmentId: repo.assignmentId, userId: a });
      expect((await stored(t.id)).last_score_sent).toBe(0);

      // Hours bought after the 0 went out: the purchase's own sync clears it.
      await db.tokenTransaction.create({
        data: {
          classroom_id: z.classroomId,
          student_id: a,
          git_repo_assignment_id: subId,
          amount: -5,
          type: 'PURCHASE',
          hours_purchased: 5,
          balance_after: 0,
        },
      });
      post.mockClear();
      await run({ assignmentId: repo.assignmentId, userId: a });
      expect(posted().map(p => p.score)).toEqual([null]);

      batches = [];
      await deadlineRun();
      expect(queuedPairs()).toEqual([]);
      await deadlineRun({ now: new Date(Date.now() + 4 * H) });
      expect(queuedPairs().filter(k => k.endsWith(`:${a}`))).toEqual([`${repo.assignmentId}:${a}`]);
    });

    it('a REPO 0 waits for release: the run queues nothing, the release queues the pair', async () => {
      const repo = await lab(z, { deadline: ago(2), released: false });
      const a = await student('dl-unrel', [z.classroomId]);
      await openSub(z, repo, a);
      const t = await target(a, repo, { linkId: z.linkId });
      expect(await deadlineRun()).toEqual({ handled: 1, queued: 0 });
      expect(await marked(t.id)).not.toBeNull();
      expect(await run({ assignmentId: repo.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'unreleased' },
      ]);

      await db.assignment.update({
        where: { id: repo.assignmentId },
        data: { grades_released: true },
      });
      const trigger = vi.fn(async (..._args: unknown[]) => undefined);
      await queue.queueGradeSync(
        { assignmentId: repo.assignmentId },
        { configured: () => true, trigger }
      );
      expect(trigger.mock.calls.map(c => c[1])).toEqual([
        { assignmentId: repo.assignmentId, userId: a },
      ]);
      await run({ assignmentId: repo.assignmentId, userId: a });
      expect((await stored(t.id)).last_score_sent).toBe(0);
    });

    it('re-runs never queue a deadline twice, run one after another or at once', async () => {
      const repo = await lab(z, { deadline: ago(3) });
      const students = [
        await student('dl-rr-1', [z.classroomId]),
        await student('dl-rr-2', [z.classroomId]),
        await student('dl-rr-3', [z.classroomId]),
      ];
      for (const s of students) {
        await openSub(z, repo, s);
        await target(s, repo, { linkId: z.linkId });
      }
      const [first, second] = await Promise.all([deadlineRun(), deadlineRun()]);
      expect(first!.queued + second!.queued).toBe(3);
      expect(queuedPairs().sort()).toEqual(students.map(s => `${repo.assignmentId}:${s}`).sort());
      batches = [];
      expect(await deadlineRun()).toEqual({ handled: 0, queued: 0 });
      expect(batches).toEqual([]);
    });

    it('two runs that pick the same targets before either marks them queue each pair once', async () => {
      const repo = await lab(z, { deadline: ago(3) });
      const pupils = [
        await student('dl-race-1', [z.classroomId]),
        await student('dl-race-2', [z.classroomId]),
      ];
      const ids: string[] = [];
      for (const s of pupils) {
        await openSub(z, repo, s);
        ids.push((await target(s, repo, { linkId: z.linkId })).id);
      }
      // Hold the rows: both runs read them as unmarked, then wait on the lock.
      let runs: Promise<Awaited<ReturnType<typeof deadlineRun>>[]> | undefined;
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM lti_grade_targets WHERE id = ANY(${ids}) FOR UPDATE`;
        runs = Promise.all([deadlineRun(), deadlineRun()]);
        await new Promise(resolve => setTimeout(resolve, 500));
      });
      const results = await runs!;
      expect(results.reduce((sum, r) => sum + r.queued, 0)).toBe(2);
      expect(queuedPairs().sort()).toEqual(pupils.map(s => `${repo.assignmentId}:${s}`).sort());
    });

    it('two targets of one pair queue one sync; a moved deadline is a new one', async () => {
      const repo = await lab(z, { deadline: ago(3) });
      const a = await student('dl-two', [z.classroomId]);
      await openSub(z, repo, a);
      await target(a, repo, { linkId: z.linkId });
      await target(a, repo, { linkId: z.linkId });
      expect(await deadlineRun()).toEqual({ handled: 2, queued: 1 });

      await db.assignment.update({
        where: { id: repo.assignmentId },
        data: { student_deadline: ago(1) },
      });
      batches = [];
      expect(await deadlineRun()).toEqual({ handled: 2, queued: 1 });
    });

    it('handles at most `limit` targets a run, oldest deadline first; the rest wait', async () => {
      const older = await lab(z, { deadline: ago(5) });
      const newer = await lab(z, { deadline: ago(1) });
      const a = await student('dl-limit', [z.classroomId]);
      await openSub(z, older, a);
      await openSub(z, newer, a);
      await target(a, older, { linkId: z.linkId });
      await target(a, newer, { linkId: z.linkId });
      expect(await deadlineRun({ limit: 1 })).toEqual({ handled: 1, queued: 1 });
      expect(queuedPairs()).toEqual([`${older.assignmentId}:${a}`]);
      batches = [];
      expect(await deadlineRun({ limit: 1 })).toEqual({ handled: 1, queued: 1 });
      expect(queuedPairs()).toEqual([`${newer.assignmentId}:${a}`]);
      expect(await deadlineRun({ limit: 1 })).toEqual({ handled: 0, queued: 0 });
    });

    it('a failed queue leaves no mark, so the next run queues them', async () => {
      const repo = await lab(z, { deadline: ago(2) });
      const a = await student('dl-fail', [z.classroomId]);
      await openSub(z, repo, a);
      const t = await target(a, repo, { linkId: z.linkId });
      const failing = vi.fn(async () => {
        throw new Error('Trigger.dev unreachable');
      });
      await expect(deadlineRun({ batchTrigger: failing })).rejects.toThrow('unreachable');
      expect(await marked(t.id)).toBeNull();
      expect(await deadlineRun()).toEqual({ handled: 1, queued: 1 });
    });

    it('a batch that fails keeps the batches before it, and leaves its own and later ones to the next run', async () => {
      const older = await lab(z, { deadline: ago(4) });
      const middle = await lab(z, { deadline: ago(3) });
      const newer = await lab(z, { deadline: ago(2) });
      const a = await student('dl-batches', [z.classroomId]);
      for (const repo of [older, middle, newer]) await openSub(z, repo, a);
      const tOlder = await target(a, older, { linkId: z.linkId });
      const tMiddle = await target(a, middle, { linkId: z.linkId });
      const tNewer = await target(a, newer, { linkId: z.linkId });
      let calls = 0;
      const secondFails = vi.fn(async (id: string, items: unknown[]) => {
        calls += 1;
        if (calls === 2) throw new Error('Trigger.dev unreachable');
        await batchTrigger(id, items);
      });
      await expect(deadlineRun({ batchTrigger: secondFails, batchSize: 1 })).rejects.toThrow(
        'unreachable'
      );
      expect(queuedPairs()).toEqual([`${older.assignmentId}:${a}`]);
      expect(await marked(tOlder.id)).not.toBeNull();
      expect(await marked(tMiddle.id)).toBeNull();
      expect(await marked(tNewer.id)).toBeNull();

      batches = [];
      expect(await deadlineRun({ batchSize: 1 })).toEqual({ handled: 2, queued: 2 });
      expect(queuedPairs()).toEqual([`${middle.assignmentId}:${a}`, `${newer.assignmentId}:${a}`]);
    });

    it('a team repo: the team’s hours move every member’s deadline; work submitted in another classroom counts for nothing', async () => {
      const repo = await lab(z, { deadline: ago(2), group: true });
      const m1 = await student('dl-team-1', [z.classroomId]);
      const m2 = await student('dl-team-2', [z.classroomId]);
      const elsewhere = await student('dl-team-w', [z.classroomId, w.classroomId]);
      const team = await db.team.create({
        data: {
          classroom_id: z.classroomId,
          name: `DT ${next()}`,
          slug: `dt-${next()}`,
          memberships: { create: [{ user_id: m1 }, { user_id: m2 }] },
        },
      });
      const subId = await submission(repo, { teamId: team.id }, [], {
        classroomId: z.classroomId,
      });
      await db.tokenTransaction.create({
        data: {
          classroom_id: z.classroomId,
          student_id: m1,
          git_repo_assignment_id: subId,
          amount: -3,
          type: 'PURCHASE',
          hours_purchased: 3,
          balance_after: 0,
        },
      });
      // Work submitted in W (a team's and their own, older than the student's
      // own open one in Z) never counts as Z's work.
      const teamW = await db.team.create({
        data: {
          classroom_id: w.classroomId,
          name: `DTW ${next()}`,
          slug: `dtw-${next()}`,
          memberships: { create: [{ user_id: elsewhere }] },
        },
      });
      await submission(repo, { teamId: teamW.id }, [], {
        classroomId: w.classroomId,
        closedAt: ago(3),
      });
      await submission(repo, { studentId: elsewhere }, [], {
        classroomId: w.classroomId,
        closedAt: ago(3),
      });
      await new Promise(resolve => setTimeout(resolve, 5));
      await openSub(z, repo, elsewhere);
      const t1 = await target(m1, repo, { linkId: z.linkId });
      const t2 = await target(m2, repo, { linkId: z.linkId });
      await target(elsewhere, repo, { linkId: z.linkId });
      const mine = () =>
        new Set(queuedPairs().filter(k => [m1, m2, elsewhere].some(id => k.endsWith(`:${id}`))));

      // Two hours past the deadline, with three bought: only the outsider is due.
      await deadlineRun();
      expect(mine()).toEqual(new Set([`${repo.assignmentId}:${elsewhere}`]));
      expect(await marked(t1.id)).toBeNull();
      expect(await marked(t2.id)).toBeNull();

      batches = [];
      await deadlineRun({ now: new Date(Date.now() + 2 * H) });
      expect(mine()).toEqual(new Set([`${repo.assignmentId}:${m1}`, `${repo.assignmentId}:${m2}`]));
    });

    it('two submissions made at the same moment: the deadline run reads the one the sync scores (lowest id)', async () => {
      const repo = await lab(z, { deadline: ago(2) });
      const a = await student('dl-tie', [z.classroomId]);
      const team = await db.team.create({
        data: {
          classroom_id: z.classroomId,
          name: `DTT ${next()}`,
          slug: `dtt-${next()}`,
          memberships: { create: [{ user_id: a }] },
        },
      });
      const hex = () => randomBytes(6).toString('hex');
      const at = ago(5);
      // Written first, highest id: the team's open one. Then the student's own,
      // submitted, with the lowest id: the one `itemScores` reads.
      await submission(repo, { teamId: team.id }, [], {
        classroomId: z.classroomId,
        id: `ffffffff-ffff-4fff-bfff-${hex()}`,
        createdAt: at,
      });
      await submission(repo, { studentId: a }, [], {
        classroomId: z.classroomId,
        id: `00000000-0000-4000-8000-${hex()}`,
        createdAt: at,
        closedAt: ago(3),
      });
      const t = await target(a, repo, { linkId: z.linkId });
      expect(await deadlineRun()).toEqual({ handled: 1, queued: 0 });
      expect(await marked(t.id)).not.toBeNull();
    });

    it('a student with no submission row (no repo made) gets nothing, as the gradebook shows "–"; once a row appears, the next run queues its 0', async () => {
      const repo = await lab(z, { deadline: ago(2) });
      const a = await student('dl-norow', [z.classroomId]);
      const t = await target(a, repo, { linkId: z.linkId });
      expect(await deadlineRun()).toEqual({ handled: 0, queued: 0 });
      expect(await marked(t.id)).toBeNull();
      expect(await run({ assignmentId: repo.assignmentId, userId: a })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'same_score' },
      ]);
      expect(post).not.toHaveBeenCalled();

      // A repo made for them after the deadline: its open submission is missing work.
      await openSub(z, repo, a);
      expect(await deadlineRun()).toEqual({ handled: 1, queued: 1 });
      expect(queuedPairs()).toEqual([`${repo.assignmentId}:${a}`]);
      await run({ assignmentId: repo.assignmentId, userId: a });
      expect(posted().map(p => p.score)).toEqual([0]);
      expect((await stored(t.id)).last_score_sent).toBe(0);
    });

    it('a team repo’s student on no team gets nothing past the deadline: not queued, nothing posted', async () => {
      const repo = await lab(z, { deadline: ago(2), group: true });
      const loner = await student('dl-noteam', [z.classroomId]);
      const t = await target(loner, repo, { linkId: z.linkId });
      await deadlineRun();
      expect(queuedPairs().filter(k => k.endsWith(`:${loner}`))).toEqual([]);
      expect(await run({ assignmentId: repo.assignmentId, userId: loner })).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'same_score' },
      ]);
      expect(post).not.toHaveBeenCalled();
    });

    it('a deleted team or repo past the deadline clears the 0 it was sent', async () => {
      const teamLab = await lab(z, { deadline: ago(2), group: true });
      const soloLab = await lab(z, { deadline: ago(2) });
      const m = await student('dl-del-team', [z.classroomId]);
      const solo = await student('dl-del-repo', [z.classroomId]);
      const team = await db.team.create({
        data: {
          classroom_id: z.classroomId,
          name: `DD ${next()}`,
          slug: `dd-${next()}`,
          memberships: { create: [{ user_id: m }] },
        },
      });
      await submission(teamLab, { teamId: team.id }, [], { classroomId: z.classroomId });
      const soloSub = await openSub(z, soloLab, solo);
      const tTeam = await target(m, teamLab, { linkId: z.linkId });
      const tSolo = await target(solo, soloLab, { linkId: z.linkId });
      await run({ assignmentId: teamLab.assignmentId, userId: m });
      await run({ assignmentId: soloLab.assignmentId, userId: solo });
      expect(posted().map(p => p.score)).toEqual([0, 0]);

      await db.team.delete({ where: { id: team.id } });
      const soloRepo = await db.gitRepoAssignment.findUniqueOrThrow({
        where: { id: soloSub },
        select: { git_repo_id: true },
      });
      await db.gitRepo.delete({ where: { id: soloRepo.git_repo_id } });
      post.mockClear();
      await run({ assignmentId: teamLab.assignmentId, userId: m });
      await run({ assignmentId: soloLab.assignmentId, userId: solo });
      expect(posted().map(p => p.score)).toEqual([null, null]);
      expect((await stored(tTeam.id)).last_score_sent).toBeNull();
      expect((await stored(tSolo.id)).last_score_sent).toBeNull();
    });

    it('with no submission row, nothing posts before the deadline or before release', async () => {
      const ahead = await lab(z, { deadline: new Date(Date.now() + H) });
      const unreleased = await lab(z, { deadline: ago(2), released: false });
      const a = await student('dl-norow-wait', [z.classroomId]);
      const t1 = await target(a, ahead, { linkId: z.linkId });
      const t2 = await target(a, unreleased, { linkId: z.linkId });
      await deadlineRun();
      expect(queuedPairs().filter(k => k.endsWith(`:${a}`))).toEqual([]);
      expect(await marked(t1.id)).toBeNull();
      expect(await run({ assignmentId: ahead.assignmentId, userId: a })).toEqual([
        { targetId: t1.id, result: 'skipped', reason: 'same_score' },
      ]);
      expect(await run({ assignmentId: unreleased.assignmentId, userId: a })).toEqual([
        { targetId: t2.id, result: 'skipped', reason: 'unreleased' },
      ]);
      expect(post).not.toHaveBeenCalled();
    });

    it('a student no longer enrolled is neither queued nor marked; enrolled again, the next run queues the 0', async () => {
      const repo = await lab(z, { deadline: ago(2) });
      const gone = await student('dl-gone', [z.classroomId]);
      const t = await target(gone, repo, { linkId: z.linkId });
      await openSub(z, repo, gone);
      await db.classroomMembership.deleteMany({
        where: { classroom_id: z.classroomId, user_id: gone },
      });
      await deadlineRun();
      expect(queuedPairs()).not.toContain(`${repo.assignmentId}:${gone}`);
      expect(await marked(t.id)).toBeNull();

      await enrol(z.classroomId, gone);
      batches = [];
      await deadlineRun();
      expect(queuedPairs()).toContain(`${repo.assignmentId}:${gone}`);
      await run({ assignmentId: repo.assignmentId, userId: gone });
      expect((await stored(t.id)).last_score_sent).toBe(0);
    });

    it.each([
      ['the course link switched off', { link: { disabled_at: new Date() } }, 'link'],
      ['the course link not approved', { link: { approved_at: null } }, 'link'],
      ['the install switched off', { install: { disabled_at: new Date() } }, 'install'],
      ['the install not approved', { install: { approved_at: null } }, 'install'],
      ['the platform switched off', { platform: { disabled_at: new Date() } }, 'platform'],
    ] as const)(
      '%s at the deadline: not marked; switched back on, the next run queues the 0',
      async (_label, over, row) => {
        const c = await course(z.classroomId, over);
        const repo = await lab(z, { deadline: ago(2) });
        const a = await student('dl-gate', [z.classroomId]);
        await openSub(z, repo, a);
        const t = await target(a, repo, {
          linkId: c.linkId,
          lineitem: `${c.issuer}/lineitems/1`,
        });
        await deadlineRun();
        expect(queuedPairs().filter(k => k.endsWith(`:${a}`))).toEqual([]);
        expect(await marked(t.id)).toBeNull();

        const on = { disabled_at: null, approved_at: new Date() };
        if (row === 'link') await db.ltiCourseLink.update({ where: { id: c.linkId }, data: on });
        if (row === 'install') await db.ltiInstall.update({ where: { id: c.installId }, data: on });
        if (row === 'platform')
          await db.ltiPlatform.update({
            where: { id: c.platformId },
            data: { disabled_at: null },
          });
        batches = [];
        await deadlineRun();
        expect(queuedPairs()).toEqual([`${repo.assignmentId}:${a}`]);
        expect(await marked(t.id)).not.toBeNull();
      }
    );

    it('quizzes hidden in the class at the deadline: not marked; shown again, the next run queues the 0', async () => {
      const quiz = await quizLab(z, ago(2));
      const a = await student('dl-quiz-off', [z.classroomId]);
      const t = await target(a, quiz, { linkId: z.linkId });
      await db.classroomSettings.update({
        where: { classroom_id: z.classroomId },
        data: { quizzes_enabled: false },
      });
      try {
        await deadlineRun();
        expect(queuedPairs().filter(k => k.endsWith(`:${a}`))).toEqual([]);
        expect(await marked(t.id)).toBeNull();
      } finally {
        await db.classroomSettings.update({
          where: { classroom_id: z.classroomId },
          data: { quizzes_enabled: true },
        });
      }
      batches = [];
      await deadlineRun();
      expect(queuedPairs()).toEqual([`${quiz.assignmentId}:${a}`]);
      await run({ assignmentId: quiz.assignmentId, userId: a });
      expect((await stored(t.id)).last_score_sent).toBe(0);
    });

    it('asks whether quizzes show only for a class with a quiz target still to handle', async () => {
      const quiz = await quizLab(z, ago(2));
      const a = await student('dl-quiz-ask', [z.classroomId]);
      await target(a, quiz, { linkId: z.linkId });
      visibilityAsked.length = 0;
      await deadlineRun();
      expect(visibilityAsked).toContain(z.classroomId);
      // Handled: the next run has no quiz target of Z to decide, so it does not ask.
      visibilityAsked.length = 0;
      await deadlineRun();
      expect(visibilityAsked).not.toContain(z.classroomId);
    });

    it('A vs B: only the student with no submission is queued; one’s hours never move the other’s deadline', async () => {
      const repo = await lab(z, { deadline: ago(2) });
      const quiz = await quizLab(z, ago(2));
      const a = await student('dl-ab-a', [z.classroomId]);
      const b = await student('dl-ab-b', [z.classroomId]);
      // A submitted the repo and finished the quiz; B did neither.
      await submission(repo, { studentId: a }, [], {
        classroomId: z.classroomId,
        closedAt: ago(3),
      });
      await db.quizAttempt.create({
        data: {
          quiz_id: quiz.quizId,
          user_id: a,
          started_at: ago(4),
          completed_at: ago(3),
          partial_credit_percentage: 90,
        },
      });
      const subB = await openSub(z, repo, b);
      // A bought hours on the quiz: B's deadline stays.
      await db.tokenTransaction.create({
        data: {
          classroom_id: z.classroomId,
          student_id: a,
          assignment_id: quiz.assignmentId,
          amount: -9,
          type: 'PURCHASE',
          hours_purchased: 9,
          balance_after: 0,
        },
      });
      for (const s of [a, b]) {
        await target(s, repo, { linkId: z.linkId });
        await target(s, quiz, { linkId: z.linkId });
      }
      await deadlineRun();
      expect(new Set(queuedPairs())).toEqual(
        new Set([`${repo.assignmentId}:${b}`, `${quiz.assignmentId}:${b}`])
      );
      expect(subB).toBeTruthy();
    });

    it('a launch target whose line item the LMS removed is neither queued nor marked', async () => {
      const repo = await lab(z, { deadline: ago(2) });
      const a = await student('dl-item-gone', [z.classroomId]);
      await openSub(z, repo, a);
      const t = await target(a, repo, { linkId: z.linkId });
      await db.ltiGradeTarget.update({
        where: { id: t.id },
        data: { refused_score: 0, refused_at: ago(1), refused_reason: 'gone' },
      });
      expect(await deadlineRun()).toEqual({ handled: 0, queued: 0 });
      expect(await marked(t.id)).toBeNull();
    });

    it('X vs Y: a target through another classroom’s link is never handled, and one run is scoped to its classrooms', async () => {
      const repoZ = await lab(z, { deadline: ago(2) });
      const repoW = await lab(w, { deadline: ago(2) });
      const a = await student('dl-xy', [z.classroomId, w.classroomId]);
      await openSub(z, repoZ, a);
      await openSub(w, repoW, a);
      // Z's assignment through W's link: the link's classroom is not the item's.
      const stray = await target(a, repoZ, { linkId: w.linkId });
      const tW = await target(a, repoW, { linkId: w.linkId });

      await deadlineRun({ classroomIds: [z.classroomId] });
      expect(queuedPairs()).toEqual([]);
      expect(await marked(stray.id)).toBeNull();
      expect(await marked(tW.id)).toBeNull();

      await deadlineRun({ classroomIds: [w.classroomId] });
      expect(queuedPairs()).toEqual([`${repoW.assignmentId}:${a}`]);
      expect(await marked(stray.id)).toBeNull();
    });
  });

  // ─── The daily reconcile run ───────────────────────────────────────────────

  describe('the daily reconcile run', () => {
    const savedKey = process.env.TRIGGER_SECRET_KEY;
    const savedToken = process.env.TRIGGER_ACCESS_TOKEN;
    /** Classrooms of their own, so other cases' targets never reach these runs. */
    let r: OwnClassroom;
    let q: OwnClassroom;
    let batches: { id: string; items: { payload: Record<string, string> }[] }[];
    const batchTrigger = vi.fn(async (id: string, items: unknown[]) => {
      batches.push({ id, items: items as (typeof batches)[number]['items'] });
    });
    const sweep = (over: Partial<Parameters<typeof passback.reconcileGradeTargets>[0]> = {}) =>
      passback.reconcileGradeTargets({
        batchTrigger,
        classroomIds: [r.classroomId, q.classroomId],
        loadBlocks: loadBlocks as never,
        ...over,
      });
    const queuedPairs = () =>
      batches.flatMap(b =>
        b.items.map(i => `${i.payload.assignmentId ?? i.payload.pageId}:${i.payload.userId}`)
      );
    /** A graded, released REPO assignment in `c` with A's submission graded 👍 (80). */
    async function gradedLab(c: OwnClassroom, studentId: string) {
      const lab = await repoAssignment({ moduleId: c.moduleId, classroomId: c.classroomId });
      await submission(lab, { studentId }, ['👍'], { classroomId: c.classroomId });
      return lab;
    }

    beforeAll(async () => {
      process.env.TRIGGER_SECRET_KEY = 'tr_dev_passback_test';
      delete process.env.TRIGGER_ACCESS_TOKEN;
      r = await classroomWithLink('rr');
      q = await classroomWithLink('rq');
    });

    beforeEach(async () => {
      batches = [];
      batchTrigger.mockClear();
      // Each case starts from no targets in these classrooms.
      await db.ltiGradeTarget.deleteMany({
        where: { course_link: { classroom_id: { in: [r.classroomId, q.classroomId] } } },
      });
    });

    afterAll(async () => {
      await db.classroom.deleteMany({
        where: { id: { in: [r?.classroomId, q?.classroomId].filter(Boolean) as string[] } },
      });
      if (savedKey === undefined) delete process.env.TRIGGER_SECRET_KEY;
      else process.env.TRIGGER_SECRET_KEY = savedKey;
      if (savedToken !== undefined) process.env.TRIGGER_ACCESS_TOKEN = savedToken;
    });

    it('queues a target whose score differs from the last one sent, and the sync posts it; an equal one is left', async () => {
      const a = await student('rc-a', [r.classroomId]);
      const b = await student('rc-b', [r.classroomId]);
      const lab = await gradedLab(r, a);
      await submission(lab, { studentId: b }, ['👍'], { classroomId: r.classroomId });
      const ta = await target(a, lab, { linkId: r.linkId });
      await target(b, lab, { linkId: r.linkId, last_score_sent: 80 });

      expect(await sweep()).toEqual({
        checked: 2,
        queued: 1,
        skipped: { same_score: 1 },
        complete: true,
      });
      expect(batches.map(x => x.id)).toEqual([queue.LTI_GRADE_SYNC_TASK_ID]);
      expect(queuedPairs()).toEqual([`${lab.assignmentId}:${a}`]);
      expect(batches[0]!.items[0]).toMatchObject({
        options: { concurrencyKey: expect.any(String), debounce: expect.any(Object) },
      });
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect((await stored(ta.id)).last_score_sent).toBe(80);
      batches = [];
      expect((await sweep()).queued).toBe(0);
    });

    it('a score that went away after a send queues its clear', async () => {
      const a = await student('rc-clear', [r.classroomId]);
      const lab = await repoAssignment({ moduleId: r.moduleId, classroomId: r.classroomId });
      await submission(lab, { studentId: a }, [], { classroomId: r.classroomId });
      await target(a, lab, { linkId: r.linkId, last_score_sent: 80 });
      expect((await sweep()).queued).toBe(1);
      expect(queuedPairs()).toEqual([`${lab.assignmentId}:${a}`]);
    });

    it('catches what moved with nothing queued: a page published, a link switched back on, a student added back', async () => {
      const a = await student('rc-moved', [r.classroomId]);
      const p = await page({ draft: true, classroomId: r.classroomId });
      blocksByPage.set(p, []);
      const tp = await target(a, { pageId: p }, { linkId: r.linkId });
      const c = await course(r.classroomId, { link: { disabled_at: new Date() } });
      const lab = await gradedLab(r, a);
      const tl = await target(a, lab, { linkId: c.linkId, lineitem: `${c.issuer}/lineitems/1` });
      const gone = await student('rc-gone', [r.classroomId]);
      const labGone = await gradedLab(r, gone);
      await target(gone, labGone, { linkId: r.linkId });
      await db.classroomMembership.deleteMany({
        where: { classroom_id: r.classroomId, user_id: gone },
      });

      expect(await sweep()).toMatchObject({
        checked: 3,
        queued: 0,
        skipped: { unpublished: 1, not_set_up: 1, not_student: 1 },
      });

      await db.page.update({ where: { id: p }, data: { is_draft: false } });
      await db.ltiCourseLink.update({ where: { id: c.linkId }, data: { disabled_at: null } });
      await enrol(r.classroomId, gone);
      batches = [];
      expect((await sweep()).queued).toBe(3);
      expect(new Set(queuedPairs())).toEqual(
        new Set([`${p}:${a}`, `${lab.assignmentId}:${a}`, `${labGone.assignmentId}:${gone}`])
      );
      await run({ pageId: p, userId: a });
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect((await stored(tp.id)).last_score_sent).toBe(100);
      expect((await stored(tl.id)).last_score_sent).toBe(80);
    });

    it('a deadline 0 whose gate was closed is queued once the gate opens', async () => {
      const a = await student('rc-deadline', [r.classroomId]);
      const c = await course(r.classroomId, { install: { disabled_at: new Date() } });
      const lab = await repoAssignment({
        moduleId: r.moduleId,
        classroomId: r.classroomId,
        deadline: new Date(Date.now() - 2 * H),
      });
      await submission(lab, { studentId: a }, [], { classroomId: r.classroomId });
      const t = await target(a, lab, { linkId: c.linkId, lineitem: `${c.issuer}/lineitems/1` });
      expect((await sweep()).queued).toBe(0);
      await db.ltiInstall.update({ where: { id: c.installId }, data: { disabled_at: null } });
      expect((await sweep()).queued).toBe(1);
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect((await stored(t.id)).last_score_sent).toBe(0);
    });

    it('a score the LMS refused is queued again by the next day’s run', async () => {
      const a = await student('rc-refused', [r.classroomId]);
      const lab = await gradedLab(r, a);
      const t = await target(a, lab, { linkId: r.linkId });
      // A permission answer is not kept: the next run queues the score again.
      post = vi.fn(async (_args: PostArgs) => ({
        posted: false as const,
        refused: 'http_error',
        status: 403,
      })) as never;
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect((await sweep()).queued).toBe(1);
      batches = [];
      // A refusal of the score itself is kept on the target, and the same
      // score is queued again the next day.
      post = vi.fn(async (_args: PostArgs) => ({
        posted: false as const,
        refused: 'http_error',
        status: 422,
      })) as never;
      await run({ assignmentId: lab.assignmentId, userId: a });
      const refused = await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } });
      expect(refused.refused_score).toBe(80);
      const DAY = 24 * H;
      expect(
        await sweep({ now: () => new Date(refused.refused_at!.getTime() + DAY) })
      ).toMatchObject({ queued: 1, skipped: {} });
    });

    it('an unpublished refusal is sent again the next day and clears once it goes through', async () => {
      const a = await student('rc-unpublished', [r.classroomId]);
      const lab = await gradedLab(r, a);
      const t = await target(a, lab, { linkId: r.linkId });
      post = vi.fn(async (_args: PostArgs) => ({
        posted: false as const,
        refused: 'unpublished',
        status: 422,
      })) as never;
      await run({ assignmentId: lab.assignmentId, userId: a });
      const refused = await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } });
      expect(refused).toMatchObject({ refused_score: 80, refused_reason: 'unpublished' });
      // The teacher publishes the assignment in the LMS: the next run sends it.
      const DAY = 24 * H;
      expect(
        (await sweep({ now: () => new Date(refused.refused_at!.getTime() + DAY) })).queued
      ).toBe(1);
      post = vi.fn(async (_args: PostArgs) => ({ posted: true as const })) as never;
      await run({ assignmentId: lab.assignmentId, userId: a });
      expect(
        await db.ltiGradeTarget.findUniqueOrThrow({
          where: { id: t.id },
          select: {
            last_score_sent: true,
            refused_score: true,
            refused_at: true,
            refused_reason: true,
          },
        })
      ).toEqual({
        last_score_sent: 80,
        refused_score: null,
        refused_at: null,
        refused_reason: null,
      });
    });

    it('never queues a target behind a gate: off origin, another classroom’s item', async () => {
      const a = await student('rc-gates', [r.classroomId, q.classroomId]);
      const lab = await gradedLab(r, a);
      await target(a, lab, { linkId: r.linkId, lineitem: 'https://elsewhere.example.net/li/1' });
      // R's assignment through Q's link: the link's classroom is not the item's.
      await target(a, lab, { linkId: q.linkId });
      expect(await sweep()).toMatchObject({
        checked: 2,
        queued: 0,
        skipped: { off_origin: 1, other_classroom: 1 },
      });
    });

    it('A vs B: each target is scored for its own student', async () => {
      const a = await student('rc-ab-a', [r.classroomId]);
      const b = await student('rc-ab-b', [r.classroomId]);
      const lab = await gradedLab(r, a);
      await target(a, lab, { linkId: r.linkId, last_score_sent: 80 });
      // B has no submission and the deadline is ahead: nothing to send.
      await target(b, lab, { linkId: r.linkId });
      expect(await sweep()).toMatchObject({ queued: 0, skipped: { same_score: 2 } });
    });

    it('two targets of one pair queue one sync; a page body is read once per run', async () => {
      const a = await student('rc-once-a', [r.classroomId]);
      const b = await student('rc-once-b', [r.classroomId]);
      const p = await page({ classroomId: r.classroomId });
      blocksByPage.set(p, []);
      await target(a, { pageId: p }, { linkId: r.linkId });
      await target(a, { pageId: p }, { linkId: r.linkId });
      await target(b, { pageId: p }, { linkId: r.linkId });
      loadBlocks.mockClear();
      expect(await sweep({ pageSize: 1 })).toMatchObject({ checked: 3, queued: 2 });
      expect(new Set(queuedPairs())).toEqual(new Set([`${p}:${a}`, `${p}:${b}`]));
      expect(loadBlocks).toHaveBeenCalledTimes(1);
    });

    it('a page body is read per organization: two classes with the same content repo name and page path are read apart', async () => {
      const otherOrg = (
        await db.gitOrganization.create({
          data: { provider: 'GITHUB', provider_id: `${suite}-o2`, login: `org2-${suite}` },
        })
      ).id;
      try {
        const own = await db.classroom.findUniqueOrThrow({
          where: { id: r.classroomId },
          select: { content_repo: true },
        });
        const twinId = (
          await db.classroom.create({
            data: {
              slug: `twin-${suite}`,
              git_org_id: otherOrg,
              name: `twin ${suite}`,
              content_namespace: `twin-${suite}`,
              content_repo: own.content_repo,
            },
          })
        ).id;
        const twinOwner = await user('owner-twin');
        await enrol(twinId, twinOwner, 'OWNER');
        await db.subscription.create({ data: { user_id: twinOwner, tier: 'PRO' } });
        const twinLink = await linkTo(twinId);
        const a = await student('rc-org-a', [r.classroomId, twinId]);
        const p = await page({ classroomId: r.classroomId });
        const { content_path } = await db.page.findUniqueOrThrow({
          where: { id: p },
          select: { content_path: true },
        });
        const twinPage = (
          await db.page.create({
            data: {
              classroom_id: twinId,
              title: 'Twin page',
              slug: `twin-page-${suite}`,
              content_path,
              created_by: twinOwner,
              is_draft: false,
            },
          })
        ).id;
        blocksByPage.set(p, []);
        blocksByPage.set(twinPage, []);
        await target(a, { pageId: p }, { linkId: r.linkId });
        await target(a, { pageId: twinPage }, { linkId: twinLink });
        loadBlocks.mockClear();
        await sweep({ classroomIds: [r.classroomId, twinId] });
        expect(new Set(loadBlocks.mock.calls.map(([read]) => read.id))).toEqual(
          new Set([p, twinPage])
        );
      } finally {
        await db.ltiGradeTarget.deleteMany({
          where: { course_link: { classroom: { git_org_id: otherOrg } } },
        });
        await db.classroom.deleteMany({ where: { git_org_id: otherOrg } });
        await db.gitOrganization.delete({ where: { id: otherOrg } });
      }
    });

    it('an item it cannot score is counted and the run goes on; a page read that failed is read again', async () => {
      const a = await student('rc-err-a', [r.classroomId]);
      const b = await student('rc-err-b', [r.classroomId]);
      const broken = await gradedLab(r, a);
      const fine = await gradedLab(r, a);
      await target(a, broken, { linkId: r.linkId });
      await target(a, fine, { linkId: r.linkId });
      const p = await page({ classroomId: r.classroomId });
      await target(a, { pageId: p }, { linkId: r.linkId });
      await target(b, { pageId: p }, { linkId: r.linkId });
      // Reading the broken assignment fails; every other read goes through.
      const failing = new Proxy(db, {
        get(client, key) {
          const value = Reflect.get(client, key);
          if (key !== 'assignment') return value;
          return new Proxy(value as object, {
            get(model, method) {
              const fn = Reflect.get(model, method);
              if (method !== 'findFirst') return fn;
              return (args: { where: { id?: string } }) =>
                args.where.id === broken.assignmentId
                  ? Promise.reject(new Error('connection reset'))
                  : (fn as (x: unknown) => Promise<unknown>).call(model, args);
            },
          });
        },
      });
      // The page's first read fails; the next one (another page of targets) succeeds.
      let reads = 0;
      const flaky = vi.fn(async () => {
        reads += 1;
        if (reads === 1) throw new Error('GitHub answered 502');
        return [];
      });
      const errors: unknown[] = [];
      const report = await sweep({
        db: failing as never,
        loadBlocks: flaky as never,
        pageSize: 1,
        startAfter: '',
        onScoreError: (error: unknown) => errors.push(error),
      });
      expect(report).toMatchObject({
        checked: 4,
        complete: true,
        skipped: { score_failed: 1, unreadable: 1 },
      });
      expect(flaky).toHaveBeenCalledTimes(2);
      expect(queuedPairs()).toContain(`${fine.assignmentId}:${a}`);
      expect(queuedPairs()).not.toContain(`${broken.assignmentId}:${a}`);
      expect(queuedPairs().filter(k => k.startsWith(`${p}:`))).toHaveLength(1);
      expect(errors).toHaveLength(1);
    });

    it('reads every target from any start id, a page at a time, and stops at its budget', async () => {
      const a = await student('rc-pages', [r.classroomId]);
      const labs = [await gradedLab(r, a), await gradedLab(r, a), await gradedLab(r, a)];
      const targets = [];
      for (const lab of labs) targets.push(await target(a, lab, { linkId: r.linkId }));
      const ids = targets.map(t => t.id).sort();
      for (const startAfter of ['', ids[0]!, ids[1]!, ids[2]!]) {
        batches = [];
        expect(await sweep({ pageSize: 2, startAfter })).toMatchObject({
          checked: 3,
          queued: 3,
          complete: true,
        });
        expect(new Set(queuedPairs())).toEqual(new Set(labs.map(l => `${l.assignmentId}:${a}`)));
      }
      batches = [];
      expect(await sweep({ budgetMs: -1 })).toEqual({
        checked: 0,
        queued: 0,
        skipped: {},
        complete: false,
      });
    });

    it('a failed queue fails the run, and writes nothing', async () => {
      const a = await student('rc-fail', [r.classroomId]);
      const lab = await gradedLab(r, a);
      const t = await target(a, lab, { linkId: r.linkId });
      const before = await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } });
      await expect(
        sweep({
          batchTrigger: async () => {
            throw new Error('Trigger.dev is down');
          },
        })
      ).rejects.toThrow('Trigger.dev is down');
      expect(await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } })).toEqual(before);
    });

    it('a grade back to the score last sent clears a refusal stored since; a removed line item’s stays', async () => {
      const a = await student('rc-back', [r.classroomId]);
      const lab = await gradedLab(r, a);
      // 80 was sent; then 90 was refused (the grade changed and changed back).
      const t = await target(a, lab, { linkId: r.linkId, last_score_sent: 80 });
      await db.ltiGradeTarget.update({
        where: { id: t.id },
        data: {
          refused_score: 90,
          refused_at: new Date(Date.now() - 60_000),
          refused_reason: null,
        },
      });
      const pair = { assignmentId: lab.assignmentId, userId: a };
      expect(await run(pair)).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'same_score' },
      ]);
      expect(post).not.toHaveBeenCalled();
      expect(
        await db.ltiGradeTarget.findUniqueOrThrow({
          where: { id: t.id },
          select: { last_score_sent: true, refused_score: true, refused_at: true },
        })
      ).toEqual({ last_score_sent: 80, refused_score: null, refused_at: null });

      // A removed line item's refusal is not cleared by an equal score.
      await db.ltiGradeTarget.update({
        where: { id: t.id },
        data: {
          refused_score: 80,
          refused_at: new Date(Date.now() - 60_000),
          refused_reason: 'gone',
        },
      });
      expect(await run(pair)).toEqual([
        { targetId: t.id, result: 'skipped', reason: 'line_item_gone' },
      ]);
      expect(
        (await db.ltiGradeTarget.findUniqueOrThrow({ where: { id: t.id } })).refused_reason
      ).toBe('gone');
    });

    describe('a launch target whose line item answers 404', () => {
      const refuse404 = () => {
        post = vi.fn(async (_args: PostArgs) => ({
          posted: false as const,
          refused: 'http_error',
          status: 404,
        })) as never;
      };
      const refusal = (id: string) =>
        db.ltiGradeTarget.findUniqueOrThrow({
          where: { id },
          select: { refused_score: true, refused_reason: true, refused_at: true },
        });
      /** A launch target of A on a graded lab in R, and its 404'd send. */
      async function refused404(tag: string) {
        const a = await student(tag, [r.classroomId]);
        const lab = await gradedLab(r, a);
        const t = await target(a, lab, { linkId: r.linkId });
        const pair = { assignmentId: lab.assignmentId, userId: a };
        refuse404();
        expect(await run(pair)).toEqual([
          { targetId: t.id, result: 'refused', reason: 'http_error', status: 404 },
        ]);
        // The line item of the 404 was read again.
        expect(lineItemExists).toHaveBeenCalledTimes(1);
        expect(lineItemExists.mock.calls[0]![0]).toMatchObject({ lineitemUrl: t.lineitem_url });
        return { a, lab, t, pair };
      }

      it('a read that answers gone stores the refusal as gone; neither run sends to it again', async () => {
        lineItemExists = vi.fn(async (_args: ReadArgs) => false);
        const { t, pair } = await refused404('rc-item-gone');
        expect(await refusal(t.id)).toMatchObject({ refused_score: 80, refused_reason: 'gone' });

        post = vi.fn(async (_args: PostArgs) => ({ posted: true as const })) as never;
        expect(await run(pair)).toEqual([
          { targetId: t.id, result: 'skipped', reason: 'line_item_gone' },
        ]);
        expect(post).not.toHaveBeenCalled();
        expect(await sweep()).toMatchObject({ queued: 0, skipped: { line_item_gone: 1 } });
        // Staff see it removed in the LMS (`refused_reason` gone).
        const { gradeSyncStatus } = await import('../ltiGradebook.service.ts');
        const status = await gradeSyncStatus({
          classroomId: r.classroomId,
          viewer: { role: 'OWNER', canRead: true, isOwner: true },
        });
        expect(status.rows).toEqual([
          expect.objectContaining({ id: t.id, source: 'item', refused_reason: 'gone' }),
        ]);
      });

      it('a 422 is read the same way: gone when the read says so, whatever the 422 named', async () => {
        const a = await student('rc-item-422', [r.classroomId]);
        const lab = await gradedLab(r, a);
        const t = await target(a, lab, { linkId: r.linkId });
        post = vi.fn(async (_args: PostArgs) => ({
          posted: false as const,
          refused: 'unpublished',
          status: 422,
        })) as never;
        lineItemExists = vi.fn(async (_args: ReadArgs) => false);
        await run({ assignmentId: lab.assignmentId, userId: a });
        expect(lineItemExists).toHaveBeenCalledTimes(1);
        expect(await refusal(t.id)).toMatchObject({ refused_score: 80, refused_reason: 'gone' });
      });

      it('a read that finds the line item is not gone: kept as a refusal, sent again the next day', async () => {
        const { t } = await refused404('rc-item-there');
        expect(await refusal(t.id)).toMatchObject({ refused_score: 80, refused_reason: null });
        expect(await sweep()).toMatchObject({ queued: 1, skipped: {} });
      });

      it('a read that fails marks nothing gone, and the score is sent again the next day', async () => {
        lineItemExists = vi.fn(async (_args: ReadArgs) => {
          throw new ags.AgsError('lineitem_unreachable', { retry: true });
        });
        const { t } = await refused404('rc-item-unread');
        expect(await refusal(t.id)).toMatchObject({ refused_score: 80, refused_reason: null });
        expect(await sweep()).toMatchObject({ queued: 1, skipped: {} });
      });

      it('a relaunch onto another line item drops the gone refusal, and the score is sent there', async () => {
        lineItemExists = vi.fn(async (_args: ReadArgs) => false);
        const { t, pair } = await refused404('rc-item-moved');
        expect(await refusal(t.id)).toMatchObject({ refused_reason: 'gone' });
        // What a relaunch that moved the target writes (`recordGradeTarget`,
        // tested on the launch in auth's ltiGradeTarget suite).
        const moved = `${base.issuer}/api/lti/courses/1/line_items/moved-${next()}`;
        await db.ltiGradeTarget.update({
          where: { id: t.id },
          data: {
            lineitem_url: moved,
            last_score_sent: null,
            last_sent_at: null,
            refused_score: null,
            refused_at: null,
            refused_reason: null,
          },
        });
        expect(await sweep()).toMatchObject({ queued: 1, skipped: {} });
        post = vi.fn(async (_args: PostArgs) => ({ posted: true as const })) as never;
        expect(await run(pair)).toEqual([{ targetId: t.id, result: 'posted' }]);
        expect(posted()).toEqual([expect.objectContaining({ lineitemUrl: moved, score: 80 })]);
      });
    });

    it('X vs Y: one run is scoped to its classrooms', async () => {
      const a = await student('rc-xy', [r.classroomId, q.classroomId]);
      const labR = await gradedLab(r, a);
      const labQ = await gradedLab(q, a);
      await target(a, labR, { linkId: r.linkId });
      await target(a, labQ, { linkId: q.linkId });
      expect(await sweep({ classroomIds: [q.classroomId] })).toMatchObject({
        checked: 1,
        queued: 1,
      });
      expect(queuedPairs()).toEqual([`${labQ.assignmentId}:${a}`]);
    });
  });

  describe('the queue on real rows', () => {
    it('one direct run per (item, student) pair, even with two targets per pair', async () => {
      const lab = await repoAssignment();
      const users: string[] = [];
      for (let i = 0; i < queue.DIRECT_PAIR_LIMIT; i++) {
        const u = await student(`q-${i}`);
        users.push(u);
        await target(u, lab);
        await target(u, lab);
      }
      const trigger = vi.fn(async (..._args: unknown[]) => undefined);
      await queue.queueGradeSync(
        { assignmentId: lab.assignmentId },
        {
          configured: () => true,
          trigger,
        }
      );
      expect(trigger).toHaveBeenCalledTimes(queue.DIRECT_PAIR_LIMIT);
      expect(new Set(trigger.mock.calls.map(c => (c[1] as { userId: string }).userId))).toEqual(
        new Set(users)
      );
      expect(trigger.mock.calls.every(c => c[0] === queue.LTI_GRADE_SYNC_TASK_ID)).toBe(true);

      // One more student tips it over into a single fan-out run.
      const extra = await student('q-extra');
      await target(extra, lab);
      trigger.mockClear();
      await queue.queueGradeSync(
        { assignmentId: lab.assignmentId },
        {
          configured: () => true,
          trigger,
        }
      );
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(trigger.mock.calls[0]![0]).toBe(queue.LTI_GRADE_FANOUT_TASK_ID);
    });

    it('a classroom scope names that classroom’s assignment targets only, never pages or Y', async () => {
      const labX = await repoAssignment();
      const labY = await repoAssignment({ classroomId: classY, moduleId: moduleY });
      const p = await page();
      const a = await student('scope', [classX, classY]);
      await target(a, labX);
      await target(a, { pageId: p });
      await target(a, labY, { linkId: linkY });
      const pairs = await queue.pairsFor({ classroomId: classX, userIds: [a] });
      expect(pairs).toEqual([{ assignmentId: labX.assignmentId, userId: a }]);
    });

    it('a quiz scope names the targets of that quiz’s assignment', async () => {
      const quiz = await db.quiz.create({
        data: { classroom_id: classX, name: `QS ${suite}`, rubric_prompt: 'r' },
      });
      const lab = await db.assignment.create({
        data: {
          module_id: moduleX,
          type: 'QUIZ',
          quiz_id: quiz.id,
          title: `QS ${suite}`,
          weight: 1,
          is_published: true,
        },
      });
      const a = await student('quiz-scope');
      await target(a, { assignmentId: lab.id });
      expect(await queue.pairsFor({ quizId: quiz.id })).toEqual([
        { assignmentId: lab.id, userId: a },
      ]);
    });
  });
});

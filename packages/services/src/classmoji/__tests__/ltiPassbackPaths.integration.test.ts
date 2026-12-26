/**
 * The grade-changing paths reach the LMS, on a real database: each path's own
 * service runs, the sync it queues (captured from the Trigger client) runs
 * through `syncGradePair`, and the new score is what is posted, to a Canvas
 * target and a Coursera target alike.
 *   - a grade added to a REPO submission, as the grading page, the gradebook
 *     and MCP `grade_add` add it (each calls
 *     `HelperService.addGradeToGitRepoAssignment`);
 *   - a repository regrade request resolved with new grades (`resolveRepo`,
 *     as the drawer and MCP `regrade_resolve` resolve it);
 *   - a quiz attempt's score adjusted (`adjust`);
 *   - a quiz regrade request resolved with a new score (`resolveQuiz`);
 *   - a quiz late penalty waived (`setQuizLateWaiver`);
 *   - a hand-in's grade, late waiver and grade release, a team's hand-in to
 *     every member of the team, and a team's members and hours changing;
 *     nothing before the grades are released.
 * The two platform kinds differ where passback reads them: Canvas's API origin
 * is the install's own host under a wildcard platform origin; Coursera's is
 * not its issuer, and its token service is on another host.
 *
 * Runs only against a local database that is not the shared dev one. Every
 * row carries the suite's suffix and is deleted in afterAll.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const trigger = vi.hoisted(() => ({
  calls: [] as { id: string; payload: unknown }[],
}));
vi.mock('@trigger.dev/sdk', async importOriginal => ({
  ...(await importOriginal<typeof import('@trigger.dev/sdk')>()),
  tasks: {
    trigger: vi.fn(async (id: string, payload: unknown) => {
      trigger.calls.push({ id, payload });
      return { id: 'run' };
    }),
    batchTrigger: vi.fn(async (id: string, items: { payload: unknown }[]) => {
      for (const item of items) trigger.calls.push({ id, payload: item.payload });
      return { runs: [] };
    }),
  },
}));
// In-app notifications are not written (their emails would reach Trigger.dev).
vi.mock('../notification.service.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../notification.service.ts')>()),
  createNotifications: async (input: { recipientUserIds: string[] }) => ({
    count: input.recipientUserIds.length,
  }),
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const H = 60 * 60 * 1000;

describe.skipIf(!RUN)('every grade-changing path posts the new score (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const { default: HelperService } = await import('../../helper/index.ts');
  const passback = await import('../ltiPassback.service.ts');
  const queue = await import('../ltiGradeQueue.ts');
  const ags = await import('../ltiAgs.ts');
  const quizAttempt = await import('../quizAttempt.service.ts');
  const regradeRequest = await import('../regradeRequest.service.ts');
  const { setQuizLateWaiver } = await import('../quizLateWaiver.service.ts');
  const handIns = await import('../assignmentSubmission.service.ts');
  const assignments = await import('../assignment.service.ts');
  const teams = await import('../team.service.ts');
  const teamMembers = await import('../teamMembership.service.ts');
  const memberships = await import('../classroomMembership.service.ts');
  const db = getPrisma();
  const suite = `pp${randomUUID().slice(0, 8)}`;
  const savedKey = process.env.TRIGGER_SECRET_KEY;
  const savedToken = process.env.TRIGGER_ACCESS_TOKEN;
  const users: string[] = [];
  const platforms: string[] = [];
  let orgId = '';
  let classroomId = '';
  let moduleId = '';
  let teacher = '';
  let serial = 0;
  const next = () => `${suite}-${++serial}`;

  /** A Canvas course and a Coursera course, each linked to the classroom. */
  const lms = {
    canvas: { linkId: '', lineitemBase: '', apiOrigin: '', tokenUrl: '' },
    coursera: { linkId: '', lineitemBase: '', apiOrigin: '', tokenUrl: '' },
  };

  const user = async (tag: string, role?: 'STUDENT' | 'TEACHER' | 'OWNER') => {
    const row = await db.user.create({
      data: { name: `${tag} ${suite}`, email: `${tag}-${next()}@example.test` },
    });
    users.push(row.id);
    if (role) {
      await db.classroomMembership.create({
        data: { classroom_id: classroomId, user_id: row.id, role, has_accepted_invite: true },
      });
    }
    return row.id;
  };

  async function canvasCourse() {
    const tag = next();
    const host = `school-${tag}.instructure.test`;
    const platform = await db.ltiPlatform.create({
      data: {
        name: `Canvas ${tag}`,
        issuer: `https://canvas-${tag}.instructure.test`,
        auth_url: `https://sso-${tag}.instructure.test/auth`,
        keys_url: `https://sso-${tag}.instructure.test/jwks`,
        api_origin: `https://*.instructure.test`,
        token_url: `https://sso-${tag}.instructure.test/token`,
        kind: 'canvas',
        multi_tenant: true,
      },
    });
    platforms.push(platform.id);
    const install = await db.ltiInstall.create({
      data: {
        platform_id: platform.id,
        client_id: `canvas-${tag}`,
        deployment_id: `dep-${tag}`,
        registered_by: teacher,
        api_origin: `https://${host}`,
        proven_at: new Date(),
        approved_at: new Date(),
      },
    });
    const link = await db.ltiCourseLink.create({
      data: {
        install_id: install.id,
        platform_id: platform.id,
        tenant: host,
        course_key: `course-${tag}`,
        classroom_id: classroomId,
        approved_at: new Date(),
        learner_accounts: 'lms_only',
      },
    });
    return {
      linkId: link.id,
      lineitemBase: `https://${host}/api/lti/courses/1/line_items`,
      apiOrigin: `https://${host}`,
      tokenUrl: platform.token_url,
    };
  }

  async function courseraCourse() {
    const tag = next();
    const platform = await db.ltiPlatform.create({
      data: {
        name: `Coursera ${tag}`,
        issuer: `https://${tag}.coursera.test`,
        auth_url: `https://api-${tag}.coursera.test/api/lti/auth/token`,
        keys_url: `https://api-${tag}.coursera.test/api/lti/keyset`,
        api_origin: `https://www-${tag}.coursera.test`,
        token_url: `https://api-${tag}.coursera.test/api/lti/auth/accessToken`,
        kind: 'coursera',
        multi_tenant: false,
      },
    });
    platforms.push(platform.id);
    const install = await db.ltiInstall.create({
      data: {
        platform_id: platform.id,
        client_id: `coursera-${tag}`,
        deployment_id: `dep-${tag}`,
        registered_by: teacher,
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
        learner_accounts: 'lms_only',
      },
    });
    return {
      linkId: link.id,
      lineitemBase: `https://www-${tag}.coursera.test/api/lti/items`,
      apiOrigin: `https://www-${tag}.coursera.test`,
      tokenUrl: platform.token_url,
    };
  }

  /** One grade target per LMS for `userId` on the assignment. */
  async function targets(userId: string, assignmentId: string, lastSent: number | null = null) {
    for (const kind of ['canvas', 'coursera'] as const) {
      const tag = next();
      await db.ltiGradeTarget.create({
        data: {
          user_id: userId,
          user_key: `key-${tag}`,
          lms_user_id: `sub-${tag}`,
          course_link_id: lms[kind].linkId,
          resource_link_id: `rl-${tag}`,
          lineitem_url: `${lms[kind].lineitemBase}/${tag}`,
          assignment_id: assignmentId,
          last_score_sent: lastSent,
        },
      });
    }
  }

  type PostArgs = Parameters<typeof ags.postScore>[0];
  let post = vi.fn(async (_args: PostArgs, _options?: unknown) => ({ posted: true as const }));

  /** Run every sync the path queued, as the task would; what each LMS got. */
  async function syncQueued() {
    const pairs = trigger.calls
      .filter(c => c.id === queue.LTI_GRADE_SYNC_TASK_ID)
      .map(c => c.payload as Parameters<typeof passback.syncGradePair>[0]);
    for (const pair of pairs) await passback.syncGradePair(pair, { post: post as never });
    const byKind = (kind: 'canvas' | 'coursera') =>
      post.mock.calls
        .map(c => c[0])
        .filter(args => args.lineitemUrl.startsWith(lms[kind].lineitemBase))
        .map(args => ({
          score: args.score,
          apiOrigin: args.apiOrigin,
          tokenUrl: args.install.token_url,
        }));
    return { pairs, canvas: byKind('canvas'), coursera: byKind('coursera') };
  }

  /** What both LMSs got, when each got `score` once on its own API origin and token URL. */
  const both = (score: number) => ({
    canvas: [{ score, apiOrigin: lms.canvas.apiOrigin, tokenUrl: lms.canvas.tokenUrl }],
    coursera: [{ score, apiOrigin: lms.coursera.apiOrigin, tokenUrl: lms.coursera.tokenUrl }],
  });

  beforeAll(async () => {
    process.env.TRIGGER_SECRET_KEY = 'tr_dev_passback_paths';
    delete process.env.TRIGGER_ACCESS_TOKEN;
    orgId = (
      await db.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: suite, login: `org-${suite}` },
      })
    ).id;
    classroomId = (
      await db.classroom.create({
        data: {
          slug: `c-${suite}`,
          git_org_id: orgId,
          name: `C ${suite}`,
          content_namespace: `c-${suite}`,
          content_repo: `content-c-${suite}`,
        },
      })
    ).id;
    const owner = await user('owner', 'OWNER');
    await db.subscription.create({ data: { user_id: owner, tier: 'PRO' } });
    teacher = await user('teacher', 'TEACHER');
    await db.classroomSettings.create({
      data: { classroom_id: classroomId, late_penalty_points_per_hour: 5 },
    });
    await db.emojiMapping.createMany({
      data: [
        { classroom_id: classroomId, emoji: '🔥', grade: 100 },
        { classroom_id: classroomId, emoji: '👍', grade: 80 },
        { classroom_id: classroomId, emoji: '😐', grade: 50 },
      ],
    });
    moduleId = (await db.module.create({ data: { classroom_id: classroomId, title: suite } })).id;
    lms.canvas = await canvasCourse();
    lms.coursera = await courseraCourse();
  });

  beforeEach(() => {
    trigger.calls.length = 0;
    post = vi.fn(async (_args: PostArgs, _options?: unknown) => ({ posted: true as const }));
  });

  afterAll(async () => {
    // Targets, course links, assignments, quizzes and audit rows go with the classroom.
    if (classroomId) await db.classroom.deleteMany({ where: { id: classroomId } });
    await db.ltiInstall.deleteMany({ where: { platform_id: { in: platforms } } });
    await db.ltiPlatform.deleteMany({ where: { id: { in: platforms } } });
    if (orgId) await db.gitOrganization.deleteMany({ where: { id: orgId } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    if (savedKey === undefined) delete process.env.TRIGGER_SECRET_KEY;
    else process.env.TRIGGER_SECRET_KEY = savedKey;
    if (savedToken !== undefined) process.env.TRIGGER_ACCESS_TOKEN = savedToken;
  });

  // ─── A grade on a REPO submission ─────────────────────────────────────────

  /** A released REPO assignment and `studentId`'s open submission on it. */
  async function repoSubmission(studentId: string) {
    const tag = next();
    const repository = await db.repository.create({
      data: {
        classroom_id: classroomId,
        title: `lab-${tag}`,
        template: 'org/template',
        type: 'INDIVIDUAL',
        is_published: true,
      },
    });
    const assignment = await db.assignment.create({
      data: {
        module_id: moduleId,
        type: 'REPO',
        repository_id: repository.id,
        title: `Lab ${tag}`,
        slug: `lab-${tag}`,
        weight: 10,
        is_published: true,
        grades_released: true,
        student_deadline: new Date(Date.now() + 7 * 24 * H),
      },
    });
    const gitRepo = await db.gitRepo.create({
      data: {
        provider: 'GITHUB',
        provider_id: `gr-${tag}`,
        name: `repo-${tag}`,
        classroom_id: classroomId,
        repository_id: repository.id,
        student_id: studentId,
      },
    });
    const submission = await db.gitRepoAssignment.create({
      data: {
        provider: 'GITHUB',
        git_repo_id: gitRepo.id,
        assignment_id: assignment.id,
        status: 'OPEN',
      },
    });
    return { assignmentId: assignment.id, submissionId: submission.id };
  }

  it.each([
    ['the grading page', 'web:grading.add_grade'],
    ['the gradebook', 'web:gradebook.add_grade'],
    ['MCP grade_add', 'grade_add'],
  ])('a grade added from %s posts the new score to Canvas and Coursera', async (_s, tool) => {
    const student = await user('repo-student', 'STUDENT');
    const { assignmentId, submissionId } = await repoSubmission(student);
    await targets(student, assignmentId);

    await HelperService.addGradeToGitRepoAssignment({
      classroom: { id: classroomId },
      gitRepoAssignment: { id: submissionId },
      graderId: teacher,
      grade: '👍',
      actor: { userId: teacher, role: 'TEACHER', tool },
    });
    const synced = await syncQueued();
    expect(synced.pairs).toEqual([{ assignmentId, userId: student }]);
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(80));
  });

  it('a regrade request resolved with new grades posts the new score; one that leaves them posts nothing', async () => {
    const student = await user('repo-regrade', 'STUDENT');
    const { assignmentId, submissionId } = await repoSubmission(student);
    await targets(student, assignmentId, 50);
    await db.assignmentGrade.create({
      data: { git_repo_assignment_id: submissionId, grader_id: teacher, emoji: '😐' },
    });
    const ask = () =>
      db.regradeRequest.create({
        data: {
          classroom_id: classroomId,
          git_repo_assignment_id: submissionId,
          student_id: student,
          student_comment: 'Please look again.',
          previous_grade: ['😐'],
        },
      });
    const denied = await ask();
    await regradeRequest.resolveRepo({
      id: denied.id,
      status: 'DENIED',
      resolvedById: teacher,
      tool: 'test',
    });
    expect(trigger.calls).toEqual([]);

    const approved = await ask();
    await regradeRequest.resolveRepo({
      id: approved.id,
      status: 'APPROVED',
      resolvedById: teacher,
      tool: 'test',
      finalGrades: ['🔥'],
    });
    const synced = await syncQueued();
    expect(synced.pairs).toEqual([{ assignmentId, userId: student }]);
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(100));

    // The same resolution sent again queues the score again, in case the first
    // attempt ended before it was queued.
    trigger.calls.length = 0;
    await regradeRequest.resolveRepo({
      id: approved.id,
      status: 'APPROVED',
      resolvedById: teacher,
      tool: 'test',
      finalGrades: ['🔥'],
    });
    const again = await syncQueued();
    expect(again.pairs).toEqual([{ assignmentId, userId: student }]);
  });

  // ─── A quiz score ──────────────────────────────────────────────────────────

  /** A published quiz assignment and `studentId`'s completed attempt at `pct`. */
  async function quizAttemptAt(
    studentId: string,
    pct: number,
    { deadline, completedAt }: { deadline: Date; completedAt: Date }
  ) {
    const tag = next();
    const quiz = await db.quiz.create({
      data: {
        classroom_id: classroomId,
        name: `Quiz ${tag}`,
        rubric_prompt: 'r',
        grading_strategy: 'HIGHEST',
      },
    });
    const assignment = await db.assignment.create({
      data: {
        module_id: moduleId,
        type: 'QUIZ',
        quiz_id: quiz.id,
        title: `Quiz ${tag}`,
        weight: 10,
        is_published: true,
        student_deadline: deadline,
      },
    });
    const attempt = await db.quizAttempt.create({
      data: {
        quiz_id: quiz.id,
        user_id: studentId,
        started_at: new Date(completedAt.getTime() - H),
        completed_at: completedAt,
        partial_credit_percentage: pct,
      },
    });
    return { assignmentId: assignment.id, attemptId: attempt.id };
  }

  const onTime = () => ({
    deadline: new Date(Date.now() + 24 * H),
    completedAt: new Date(Date.now() - H),
  });

  it('a quiz override posts the new score', async () => {
    const student = await user('quiz-adjust', 'STUDENT');
    const { assignmentId, attemptId } = await quizAttemptAt(student, 50, onTime());
    await targets(student, assignmentId, 50);

    await quizAttempt.adjust({ attemptId, emoji: '🔥', actorUserId: teacher, tool: 'test' });
    const synced = await syncQueued();
    expect(synced.pairs).toEqual([{ assignmentId, userId: student }]);
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(100));
  });

  it('a resolved regrade request posts the new score', async () => {
    const student = await user('quiz-regrade', 'STUDENT');
    const { assignmentId, attemptId } = await quizAttemptAt(student, 50, onTime());
    await targets(student, assignmentId, 50);
    const { request } = await regradeRequest.createForQuizAttempt({
      attemptId,
      comment: 'Question two was right.',
      actorUserId: student,
      tool: 'test',
    });
    trigger.calls.length = 0;

    await regradeRequest.resolveQuiz({
      requestId: request.id,
      resolution: 'APPROVED',
      emoji: '👍',
      comment: 'Agreed.',
      actorUserId: teacher,
      tool: 'test',
    });
    const synced = await syncQueued();
    expect(synced.pairs).toEqual([{ assignmentId, userId: student }]);
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(80));
  });

  it('a late waiver posts the score without its penalty', async () => {
    const student = await user('quiz-waiver', 'STUDENT');
    // Two hours late at 5 points an hour: 90 → 80.
    const { assignmentId } = await quizAttemptAt(student, 90, {
      deadline: new Date(Date.now() - 4 * H),
      completedAt: new Date(Date.now() - 2 * H),
    });
    await targets(student, assignmentId, 80);

    await setQuizLateWaiver({
      classroomId,
      assignmentId,
      studentId: student,
      waived: true,
      actorId: teacher,
    });
    const synced = await syncQueued();
    expect(synced.pairs).toEqual([{ assignmentId, userId: student }]);
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(90));
  });

  // ─── A hand-in ─────────────────────────────────────────────────────────────

  const asTeacher = () => ({ userId: teacher, role: 'TEACHER' as const, tool: 'test' });

  /** A published hand-in assignment, a team one when `tagId` names a team set. */
  async function handInAssignment({
    released = true,
    deadline = new Date(Date.now() + 24 * H),
    tagId = null,
  }: { released?: boolean; deadline?: Date | null; tagId?: string | null } = {}) {
    const tag = next();
    const row = await db.assignment.create({
      data: {
        module_id: moduleId,
        type: 'SUBMISSION',
        title: `Essay ${tag}`,
        slug: `essay-${tag}`,
        weight: 10,
        is_published: true,
        grades_released: released,
        student_deadline: deadline,
        team_tag_id: tagId,
      },
    });
    return row.id;
  }

  /** `studentId` hands in on it; the row's id. The syncs it queued are dropped. */
  async function handIn(studentId: string, assignmentId: string, at = new Date()) {
    const result = await handIns.submitOwn({
      classroomId,
      assignmentId,
      studentId,
      body: 'My essay.',
      actor: null,
      now: at,
    });
    if (!result.ok) throw new Error(result.reason);
    trigger.calls.length = 0;
    return result.submissionId;
  }

  const grade = (submissionId: string, emoji: string | null) =>
    handIns.setGrade({ classroomId, submissionId, graderId: teacher, emoji, actor: asTeacher() });

  /** A team set (tag) of the class with one team of these members, joined in order. */
  async function teamOf(memberIds: string[]) {
    const tag = next();
    const { id: tagId } = await db.tag.create({
      data: { classroom_id: classroomId, name: `set ${tag}` },
    });
    const team = await db.team.create({
      data: { classroom_id: classroomId, name: `Team ${tag}`, slug: `team-${tag}` },
    });
    await db.teamTag.create({ data: { team_id: team.id, tag_id: tagId } });
    for (const user_id of memberIds) {
      await db.teamMembership.create({ data: { team_id: team.id, user_id } });
    }
    return { tagId, teamId: team.id, slug: team.slug };
  }

  const buyHours = (studentId: string, assignmentId: string, hours: number) =>
    db.tokenTransaction.create({
      data: {
        classroom_id: classroomId,
        student_id: studentId,
        assignment_id: assignmentId,
        type: 'PURCHASE',
        amount: -1,
        hours_purchased: hours,
        balance_after: 0,
      },
    });

  it('a hand-in graded posts its score; a changed one the new score', async () => {
    const student = await user('essay', 'STUDENT');
    const assignmentId = await handInAssignment();
    await targets(student, assignmentId);
    const handedInAt = new Date(Date.now() - 3 * H);
    const submissionId = await handIn(student, assignmentId, handedInAt);

    await grade(submissionId, '👍');
    let synced = await syncQueued();
    expect(synced.pairs).toEqual([{ assignmentId, userId: student }]);
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(80));
    // Graded now, handed in then: the LMS gets then.
    expect(post.mock.calls.map(([args]) => args.handedInAt)).toEqual([handedInAt, handedInAt]);

    trigger.calls.length = 0;
    post.mockClear();
    await grade(submissionId, '🔥');
    synced = await syncQueued();
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(100));
  });

  it('a hand-in grade reaches no LMS before its grades are released, and does with the release', async () => {
    const student = await user('essay-unreleased', 'STUDENT');
    const assignmentId = await handInAssignment({ released: false });
    await targets(student, assignmentId);
    await grade(await handIn(student, assignmentId), '👍');
    await syncQueued();
    expect(post).not.toHaveBeenCalled();

    trigger.calls.length = 0;
    await assignments.setGradesReleased({
      classroomId,
      assignmentId,
      released: true,
      actor: asTeacher(),
    });
    const synced = await syncQueued();
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(80));
  });

  it('a hand-in grade removed clears the score the LMSs hold', async () => {
    const student = await user('essay-cleared', 'STUDENT');
    const assignmentId = await handInAssignment();
    const submissionId = await handIn(student, assignmentId);
    await grade(submissionId, '👍');
    await targets(student, assignmentId, 80);

    trigger.calls.length = 0;
    await grade(submissionId, null);
    const synced = await syncQueued();
    expect(synced.canvas.map(p => p.score)).toEqual([null]);
    expect(synced.coursera.map(p => p.score)).toEqual([null]);
  });

  it('a late hand-in posts with its penalty, and without it once waived', async () => {
    const student = await user('essay-late', 'STUDENT');
    const assignmentId = await handInAssignment({ deadline: new Date(Date.now() - 2.5 * H) });
    await targets(student, assignmentId);
    const submissionId = await handIn(student, assignmentId, new Date(Date.now() - 1000));
    await grade(submissionId, '🔥');
    let synced = await syncQueued();
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(90));

    trigger.calls.length = 0;
    post.mockClear();
    await handIns.setLateOverride({
      classroomId,
      submissionId,
      callerId: teacher,
      value: true,
      actor: asTeacher(),
    });
    synced = await syncQueued();
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(100));
  });

  it('nothing handed in posts 0 once past the due date and the hours bought, not before', async () => {
    const student = await user('essay-missing', 'STUDENT');
    const extended = await user('essay-extended', 'STUDENT');
    const assignmentId = await handInAssignment({ deadline: new Date(Date.now() - H) });
    for (const who of [student, extended]) await targets(who, assignmentId);
    await buyHours(extended, assignmentId, 5);
    for (const userId of [student, extended]) {
      await passback.syncGradePair({ assignmentId, userId }, { post: post as never });
    }
    expect(post.mock.calls.map(c => c[0].score)).toEqual([0, 0]);
    const sentTo = await db.ltiGradeTarget.findMany({
      where: { user_id: student },
      select: { lms_user_id: true },
    });
    expect(post.mock.calls.map(c => c[0].lmsUserId).sort()).toEqual(
      sentTo.map(t => t.lms_user_id).sort()
    );
  });

  it('the deadline run queues the students with nothing handed in, by their own or their team’s deadline', async () => {
    const [missing, submitted, extended, ann, ben, cat, dan, eve, alone] = await Promise.all(
      [
        'dl-missing',
        'dl-in',
        'dl-hours',
        'dl-ann',
        'dl-ben',
        'dl-cat',
        'dl-dan',
        'dl-eve',
        'dl-no',
      ].map(tag => user(tag, 'STUDENT'))
    );
    const deadline = new Date(Date.now() - H);
    const solo = await handInAssignment({ deadline });
    const unreleased = await handInAssignment({ deadline, released: false });
    for (const who of [missing, submitted, extended]) await targets(who!, solo);
    await targets(missing!, unreleased);
    await handIn(submitted!, solo, new Date(deadline.getTime() - H));
    await buyHours(extended!, solo, 5);

    // Three teams of one set: handed in, nothing, nothing with hours bought.
    const { tagId } = await teamOf([ann!, ben!]);
    const teamWith = async (memberIds: string[]) => {
      const other = await teamOf(memberIds);
      await db.teamTag.updateMany({ where: { team_id: other.teamId }, data: { tag_id: tagId } });
    };
    await teamWith([cat!]);
    await teamWith([dan!, eve!]);
    const teamwork = await handInAssignment({ deadline, tagId });
    for (const who of [ann, ben, cat, dan, eve, alone]) await targets(who!, teamwork);
    await handIn(ann!, teamwork, new Date(deadline.getTime() - H));
    await buyHours(dan!, teamwork, 5);

    const run = async (now = new Date()) => {
      const queued: { assignmentId: string; userId: string }[] = [];
      await passback.queueDeadlineSyncs({
        classroomIds: [classroomId],
        now,
        batchTrigger: async (_id, items) => {
          for (const { payload } of items) {
            queued.push(payload as { assignmentId: string; userId: string });
          }
        },
      });
      const on = (id: string) =>
        queued.flatMap(p => (p.assignmentId === id ? [p.userId] : [])).sort();
      return { solo: on(solo), unreleased: on(unreleased), teamwork: on(teamwork) };
    };
    expect(await run()).toEqual({
      solo: [missing],
      unreleased: [],
      teamwork: [cat, alone].sort(),
    });
    expect(await run()).toEqual({ solo: [], unreleased: [], teamwork: [] });
    // The hours bought run out: the student's own, and a teammate's for the whole team.
    expect(await run(new Date(Date.now() + 5 * H))).toEqual({
      solo: [extended],
      unreleased: [],
      teamwork: [dan, eve].sort(),
    });
  });

  it("a team's hand-in posts its grade to every member, whoever handed it in", async () => {
    const [ann, ben, other] = [
      await user('team-ann', 'STUDENT'),
      await user('team-ben', 'STUDENT'),
      await user('team-other', 'STUDENT'),
    ];
    const { tagId } = await teamOf([ann, ben]);
    const assignmentId = await handInAssignment({ tagId });
    for (const who of [ann, ben, other]) await targets(who, assignmentId);
    const handedInAt = new Date(Date.now() - 3 * H);
    await grade(await handIn(ann, assignmentId, handedInAt), '👍');

    const synced = await syncQueued();
    expect(synced.pairs.map(p => p.userId).sort()).toEqual([ann, ben].sort());
    expect(post.mock.calls.map(([args]) => args.handedInAt)).toEqual(Array(4).fill(handedInAt));
    expect(synced.canvas.map(p => p.score)).toEqual([80, 80]);
    expect(synced.coursera.map(p => p.score)).toEqual([80, 80]);
  });

  it('a member who leaves a team loses its grade in the LMS, and one who joins gets it', async () => {
    const [ann, ben, cat] = [
      await user('move-ann', 'STUDENT'),
      await user('move-ben', 'STUDENT'),
      await user('move-cat', 'STUDENT'),
    ];
    const { tagId, teamId, slug } = await teamOf([ann, ben]);
    const assignmentId = await handInAssignment({ tagId });
    await grade(await handIn(ann, assignmentId), '👍');
    await targets(ben, assignmentId, 80);
    await targets(cat, assignmentId);

    trigger.calls.length = 0;
    await teamMembers.removeMemberFromTeam(
      { id: teamId, slug, classroom_id: classroomId },
      ben,
      null
    );
    let synced = await syncQueued();
    expect(synced.canvas.map(p => p.score)).toEqual([null]);

    trigger.calls.length = 0;
    post.mockClear();
    await teamMembers.addMemberToTeam({ id: teamId, slug, classroom_id: classroomId }, cat, null);
    synced = await syncQueued();
    expect(synced.pairs).toEqual([{ assignmentId, userId: cat }]);
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(80));
  });

  it("a member removed from the class takes the hours they bought from the team's score", async () => {
    const ann = await user('hours-ann', 'STUDENT');
    const ben = await user('hours-ben', 'STUDENT');
    const { tagId } = await teamOf([ann, ben]);
    const assignmentId = await handInAssignment({
      tagId,
      deadline: new Date(Date.now() - 2.5 * H),
    });
    await buyHours(ben, assignmentId, 5);
    await grade(await handIn(ann, assignmentId, new Date(Date.now() - 1000)), '🔥');
    await targets(ann, assignmentId, 100);

    trigger.calls.length = 0;
    await memberships.remove(classroomId, ben, 'STUDENT');
    const synced = await syncQueued();
    expect({ canvas: synced.canvas, coursera: synced.coursera }).toEqual(both(90));
  });

  it("a team deleted clears its members' score", async () => {
    const ann = await user('gone-ann', 'STUDENT');
    const { tagId, slug } = await teamOf([ann]);
    const assignmentId = await handInAssignment({ tagId });
    await grade(await handIn(ann, assignmentId), '👍');
    await targets(ann, assignmentId, 80);

    trigger.calls.length = 0;
    await teams.deleteBySlug(classroomId, slug);
    const synced = await syncQueued();
    expect(synced.canvas.map(p => p.score)).toEqual([null]);
    expect(synced.coursera.map(p => p.score)).toEqual([null]);
  });
});

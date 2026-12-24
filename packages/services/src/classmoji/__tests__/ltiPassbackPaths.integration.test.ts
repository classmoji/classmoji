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
 *   - a quiz late penalty waived (`setQuizLateWaiver`).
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
        replay_checked_at: new Date(),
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
        replay_checked_at: new Date(),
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
});

/**
 * What queueing the LMS grade passback costs and queues, on a real database:
 * the same class made twice, once with an LMS course and grade targets and
 * once with none. In the class with none every path is one statement that
 * finds no row, and nothing is queued; in the linked one every path queues
 * the pairs its change touches.
 *
 * Runs only against a local database that is not the shared dev one. Every
 * row carries the suite's suffix and is deleted in afterAll.
 */

import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const trigger = vi.hoisted(() => ({ calls: [] as { id: string; payload: unknown }[] }));
vi.mock('@trigger.dev/sdk', async importOriginal => ({
  ...(await importOriginal<typeof import('@trigger.dev/sdk')>()),
  tasks: {
    trigger: vi.fn(async (id: string, payload: unknown) => {
      trigger.calls.push({ id, payload });
      return { id: 'run' };
    }),
  },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('queueing a grade sync (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const queue = await import('../ltiGradeQueue.ts');
  const db = getPrisma();
  const suite = `gq${randomUUID().slice(0, 8)}`;
  const savedKey = process.env.TRIGGER_SECRET_KEY;
  const savedToken = process.env.TRIGGER_ACCESS_TOKEN;
  const classrooms: string[] = [];
  const users: string[] = [];
  let orgId = '';
  let platformId = '';

  /** One class: a student with work of their own, and a team of two with a repo and a hand-in. */
  async function world(tag: 'linked' | 'plain') {
    const n = `${suite}-${tag}`;
    const classroom = await db.classroom.create({
      data: {
        slug: `c-${n}`,
        git_org_id: orgId,
        name: n,
        content_namespace: `c-${n}`,
        content_repo: `content-${n}`,
      },
    });
    classrooms.push(classroom.id);
    const [solo, t1, t2] = users as [string, string, string];
    await db.classroomMembership.createMany({
      data: users.map(user_id => ({
        classroom_id: classroom.id,
        user_id,
        role: 'STUDENT' as const,
        has_accepted_invite: true,
      })),
    });
    const lesson = await db.module.create({ data: { classroom_id: classroom.id, title: n } });
    const makeTeam = (name: string) =>
      db.team.create({
        data: {
          classroom_id: classroom.id,
          name,
          slug: name,
          memberships: { create: [{ user_id: t1 }, { user_id: t2 }] },
        },
      });
    const team = await makeTeam('one');
    const otherTeam = await makeTeam('two');
    const teamTag = await db.tag.create({ data: { classroom_id: classroom.id, name: 'set' } });
    await db.teamTag.create({ data: { tag_id: teamTag.id, team_id: team.id } });

    const repoWork = async (title: string, owner: { student_id: string } | { team_id: string }) => {
      const repository = await db.repository.create({
        data: { classroom_id: classroom.id, title, template: 'org/template', type: 'INDIVIDUAL' },
      });
      const assignment = await db.assignment.create({
        data: {
          module_id: lesson.id,
          type: 'REPO',
          repository_id: repository.id,
          title,
          slug: title,
          weight: 10,
        },
      });
      const gitRepo = await db.gitRepo.create({
        data: {
          provider: 'GITHUB',
          provider_id: `${title}-${n}`,
          name: `${title}-${n}`,
          classroom_id: classroom.id,
          repository_id: repository.id,
          ...owner,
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
      return { assignmentId: assignment.id, gitRepoId: gitRepo.id, submissionId: submission.id };
    };
    const lab = await repoWork('lab', { student_id: solo });
    const teamLab = await repoWork('team-lab', { team_id: team.id });

    const quiz = await db.quiz.create({
      data: { classroom_id: classroom.id, name: n, rubric_prompt: 'r' },
    });
    const quizAssignment = await db.assignment.create({
      data: { module_id: lesson.id, type: 'QUIZ', quiz_id: quiz.id, title: 'Quiz', weight: 10 },
    });
    const attempt = await db.quizAttempt.create({ data: { quiz_id: quiz.id, user_id: solo } });
    const handIn = await db.assignment.create({
      data: {
        module_id: lesson.id,
        type: 'SUBMISSION',
        title: 'Hand-in',
        weight: 10,
        team_tag_id: teamTag.id,
      },
    });
    const page = await db.page.create({
      data: { classroom_id: classroom.id, title: n, content_path: `pages/${n}`, created_by: solo },
    });

    if (tag === 'linked') {
      const install = await db.ltiInstall.create({
        data: {
          platform_id: platformId,
          client_id: n,
          deployment_id: n,
          registered_by: solo,
          proven_at: new Date(),
          approved_at: new Date(),
        },
      });
      const link = await db.ltiCourseLink.create({
        data: {
          install_id: install.id,
          platform_id: platformId,
          course_key: n,
          classroom_id: classroom.id,
          approved_at: new Date(),
          learner_accounts: 'lms_only',
        },
      });
      const target = (user_id: string, item: { assignment_id: string } | { page_id: string }) =>
        db.ltiGradeTarget.create({
          data: {
            user_id,
            user_key: `key-${randomUUID()}`,
            lms_user_id: `sub-${user_id}`,
            course_link_id: link.id,
            resource_link_id: `rl-${randomUUID()}`,
            lineitem_url: 'https://lms.example.test/items/1',
            ...item,
          },
        });
      await target(solo, { assignment_id: lab.assignmentId });
      await target(solo, { assignment_id: quizAssignment.id });
      await target(solo, { page_id: page.id });
      for (const member of [t1, t2]) {
        await target(member, { assignment_id: teamLab.assignmentId });
        await target(member, { assignment_id: handIn.id });
      }
    }
    return {
      classroomId: classroom.id,
      solo,
      team: [t1, t2],
      teamId: team.id,
      teamSlug: team.slug,
      otherTeamId: otherTeam.id,
      lab,
      teamLab,
      quizId: quiz.id,
      quizAssignmentId: quizAssignment.id,
      attemptId: attempt.id,
      handInId: handIn.id,
      pageId: page.id,
    };
  }
  type World = Awaited<ReturnType<typeof world>>;

  let linked: World;
  let plain: World;
  /** The statements sent to the database, with how many rows each answered. */
  const statements: { text: string; rows: number }[] = [];

  beforeAll(async () => {
    process.env.TRIGGER_SECRET_KEY = 'tr_dev_grade_queue';
    delete process.env.TRIGGER_ACCESS_TOKEN;
    orgId = (
      await db.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: suite, login: `org-${suite}` },
      })
    ).id;
    for (const tag of ['solo', 'team-1', 'team-2']) {
      const row = await db.user.create({
        data: { name: tag, email: `${tag}-${suite}@example.test` },
      });
      users.push(row.id);
    }
    const host = `https://${suite}.example.test`;
    platformId = (
      await db.ltiPlatform.create({
        data: {
          name: suite,
          issuer: host,
          auth_url: `${host}/auth`,
          keys_url: `${host}/jwks`,
          api_origin: host,
          token_url: `${host}/token`,
          kind: 'coursera',
          multi_tenant: false,
        },
      })
    ).id;
    linked = await world('linked');
    plain = await world('plain');
  });

  beforeEach(() => {
    trigger.calls.length = 0;
    statements.length = 0;
    const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      const entry = { text: (args[0] as { text?: string }).text ?? String(args[0]), rows: -1 };
      statements.push(entry);
      // pg's pool passes a callback last.
      const done = args.at(-1) as (error: unknown, result?: { rows: unknown[] }) => void;
      return query.apply(this, [
        ...args.slice(0, -1),
        (error: unknown, result?: { rows: unknown[] }) => {
          entry.rows = result?.rows.length ?? -1;
          done(error, result);
        },
      ]);
    } as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await db.classroom.deleteMany({ where: { id: { in: classrooms } } });
    if (platformId) {
      await db.ltiInstall.deleteMany({ where: { platform_id: platformId } });
      await db.ltiPlatform.deleteMany({ where: { id: platformId } });
    }
    if (orgId) await db.gitOrganization.deleteMany({ where: { id: orgId } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    if (savedKey === undefined) delete process.env.TRIGGER_SECRET_KEY;
    else process.env.TRIGGER_SECRET_KEY = savedKey;
    if (savedToken !== undefined) process.env.TRIGGER_ACCESS_TOKEN = savedToken;
  });

  const soloLab = (w: World) => [`a:${w.lab.assignmentId}:${w.solo}`];
  const soloQuiz = (w: World) => [`a:${w.quizAssignmentId}:${w.solo}`];
  const teamLab = (w: World) => w.team.map(u => `a:${w.teamLab.assignmentId}:${u}`);
  const teamHandIn = (w: World) => w.team.map(u => `a:${w.handInId}:${u}`);

  /** Every path, and the pairs it queues in the linked class. */
  const paths: [string, (w: World) => Promise<void>, (w: World) => string[]][] = [
    ['an assignment', w => queue.queueGradeSync({ assignmentId: w.lab.assignmentId }), soloLab],
    ['a quiz', w => queue.queueGradeSync({ quizId: w.quizId }), soloQuiz],
    [
      'a page',
      w => queue.queueGradeSync({ pageId: w.pageId, userIds: [w.solo] }),
      w => [`p:${w.pageId}:${w.solo}`],
    ],
    [
      'a whole class',
      w => queue.queueGradeSync({ classroomId: w.classroomId }),
      w => [...soloLab(w), ...soloQuiz(w), ...teamLab(w), ...teamHandIn(w)],
    ],
    [
      'several assignments',
      w =>
        queue.queueScopes([w.lab, w.teamLab, w.lab].map(({ assignmentId }) => ({ assignmentId }))),
      w => [...soloLab(w), ...teamLab(w)],
    ],
    [
      'submissions',
      w => queue.queueSubmissionSync([w.lab.submissionId, w.teamLab.submissionId]),
      w => [...soloLab(w), ...teamLab(w)],
    ],
    [
      'submissions read before a delete',
      async w => queue.queueScopes(await queue.scopesBeforeDelete([w.teamLab.submissionId])),
      teamLab,
    ],
    [
      'git repos read before a delete',
      async w => queue.queueScopes(await queue.repoScopes([w.lab.gitRepoId, w.teamLab.gitRepoId])),
      w => [...soloLab(w), ...teamLab(w)],
    ],
    [
      'a team read before its delete',
      async w =>
        queue.queueScopes(
          await queue.teamScopes({ slug: w.teamSlug, classroom_id: w.classroomId })
        ),
      w => [...teamLab(w), ...teamHandIn(w)],
    ],
    [
      'a team and someone who left it',
      w => queue.queueTeamSync(w.teamId, [w.solo]),
      w => [...soloLab(w), ...soloQuiz(w), ...teamLab(w), ...teamHandIn(w)],
    ],
    [
      'several teams',
      w => queue.queueTeamSync([w.teamId, w.otherTeamId]),
      w => [...teamLab(w), ...teamHandIn(w)],
    ],
    ['a quiz attempt', w => queue.queueAttemptSync(w.attemptId), soloQuiz],
    [
      'a student’s hand-in',
      w =>
        queue.queueHandInSync({
          assignment_id: w.handInId,
          student_id: w.team[0]!,
          team_id: null,
        }),
      w => teamHandIn(w).slice(0, 1),
    ],
    [
      'a team’s hand-in',
      w =>
        queue.queueHandInSync({
          assignment_id: w.handInId,
          student_id: w.team[0]!,
          team_id: w.teamId,
        }),
      teamHandIn,
    ],
    [
      'hours a team member bought',
      w => queue.queueAssignmentHoursSync(w.handInId, w.team[0]!),
      teamHandIn,
    ],
    [
      'hours a student bought alone',
      w => queue.queueAssignmentHoursSync(w.quizAssignmentId, w.solo),
      soloQuiz,
    ],
  ];

  it.each(paths)('%s: one read and no row in a class with no grade target', async (_n, act) => {
    await act(plain);
    expect(statements).toEqual([{ text: expect.stringMatching(/^SELECT /), rows: 0 }]);
    expect(trigger.calls).toEqual([]);
  });

  it.each(paths)('%s: queues the pairs it touches in a linked class', async (_n, act, expected) => {
    await act(linked);
    expect(statements.length).toBeGreaterThan(0);
    const queued = trigger.calls.map(c => queue.pairKey(c.payload as never));
    expect([...new Set(queued)].sort()).toEqual(expected(linked).sort());
    expect(new Set(trigger.calls.map(c => c.id))).toEqual(new Set([queue.LTI_GRADE_SYNC_TASK_ID]));
  });
});

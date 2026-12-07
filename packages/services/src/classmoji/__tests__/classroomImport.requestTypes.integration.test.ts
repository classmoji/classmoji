/**
 * A create's import request is read by its types (`classroomImport.prepare`
 * through `parseImportRequest`), against a REAL Postgres, on both create
 * paths (`classroomCreate.createGithub` and `createGitlab`):
 *
 *   - an import source id of any shape other than a non-empty string is
 *     refused, with the same refusal as a classroom the creator neither owns
 *     nor teaches, before anything is written: no classroom, no Gitlab
 *     organization row, and owner B's classroom as it was;
 *   - the same for repositories and switches of the wrong shape;
 *   - a well-formed request still creates the classroom with its source's
 *     coursework and settings.
 *
 * Github and Gitlab themselves are stubbed (the org-admin read, the content
 * repo check, the group list and the subgroups); everything else is real,
 * the creator's Gitlab connection row included.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting a git organization cascades its classrooms and everything in
 * them). Skipped unless DATABASE_URL names a LOCAL, non-shared database, like
 * the other integration tests here.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

import getPrisma from '@classmoji/database';

vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: vi.fn(async () => ({ id: 'run_integration' })) },
}));

const gitlabGroup = vi.hoisted(() => ({ id: 0, full_path: '' }));
const listGroups = vi.hoisted(() => vi.fn());

vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  GitHubProvider: {
    getUserOctokit: () => ({
      rest: {
        repos: {
          get: async () => {
            throw Object.assign(new Error('Not Found'), { status: 404 });
          },
        },
      },
    }),
  },
  GitLabProvider: class {
    listGroups = async () => {
      listGroups();
      return [gitlabGroup];
    };
    createSubgroup = async (parent: string, _name: string, path: string) => ({
      full_path: `${parent}/${path}`,
    });
  },
  getGitProvider: () => ({}),
  ensureClassroomTeam: async () => {},
}));
vi.mock('../../git/githubOrgAdmin.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/githubOrgAdmin.ts')>()),
  readOrganizationAdmin: async () => ({ viewerCanAdminister: true }),
}));
vi.mock('../page.service.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../page.service.ts')>()),
  ensureContentRepo: async () => {},
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const REFUSAL = 'You must own or teach the source classroom to import from it';
const TOOLS = {
  import: 'web:classroom.import',
  archiveAndContinue: 'web:classroom.create_archive_and_continue',
};

describe.skipIf(!RUN)('the create request’s import fields are read by their types', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  const userIds: string[] = [];
  const gitlabProviderIds: string[] = [];
  let orgId: string;

  let classroomCreate: typeof import('../classroomCreate.service.ts');
  let classroomImport: typeof import('../classroomImport.service.ts');

  /** A: Pro, owns X. B: owns Y. */
  let ownerA: string;
  let ownerB: string;
  let X: string;
  let Y: string;
  /** Y's repository (with an assignment and a quiz) and X's. */
  let repoY: string;
  let repoX: string;
  /** What Y holds before any request runs. */
  let yBefore: Awaited<ReturnType<typeof rowsOf>>;

  const makeUser = async (label: string) => {
    const user = await prisma.user.create({
      data: { email: `reqtypes-${label}-${suite}@example.test`, name: `Person ${label}` },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeClassroom = async (label: string, owner: string) => {
    const row = await prisma.classroom.create({
      data: {
        slug: `reqtypes-${label}-${suite}`,
        git_org_id: orgId,
        name: `Request types ${label}`,
        content_namespace: `reqtypes-${label}-${suite}`,
        content_repo: `content-reqtypes-${label}-${suite}`,
      },
      select: { id: true },
    });
    await prisma.classroomMembership.create({
      data: { classroom_id: row.id, user_id: owner, role: 'OWNER', has_accepted_invite: true },
    });
    await prisma.classroomSettings.create({ data: { classroom_id: row.id } });
    return row.id;
  };

  /** A course's coursework and configuration, with each row's id and last change. */
  const rowsOf = async (classroomId: string) => {
    const where = { classroom_id: classroomId };
    const pick = { select: { id: true, updated_at: true }, orderBy: { id: 'asc' as const } };
    return {
      emoji_mappings: await prisma.emojiMapping.findMany({ where, ...pick }),
      letter_grade_mappings: await prisma.letterGradeMapping.findMany({ where, ...pick }),
      calendar_events: await prisma.calendarEvent.findMany({ where, ...pick }),
      forms: await prisma.form.findMany({ where, ...pick }),
      repositories: await prisma.repository.findMany({ where, ...pick }),
      quizzes: await prisma.quiz.findMany({ where, ...pick }),
      modules: await prisma.module.findMany({ where, ...pick }),
      assignments: await prisma.assignment.findMany({
        where: { module: { classroom_id: classroomId } },
        ...pick,
      }),
    };
  };

  /** Y's rows, in one call, so a test can say "Y is as it was". */
  const expectYUnchanged = async () => {
    expect(await rowsOf(Y)).toEqual(yBefore);
  };

  /**
   * Rows of each copied kind named for this suite, in any classroom but X
   * and Y. Copies keep their source's name, so this finds a copy wherever
   * it went; other test files may share the database, so it reads only
   * this suite's names.
   */
  const copiesOutsideFixtures = async () => {
    const named = { contains: suite };
    const outside = { notIn: [X, Y] };
    return {
      emoji_mappings: await prisma.emojiMapping.count({
        where: { emoji: named, classroom_id: outside },
      }),
      letter_grade_mappings: await prisma.letterGradeMapping.count({
        where: { letter_grade: named, classroom_id: outside },
      }),
      calendar_events: await prisma.calendarEvent.count({
        where: { title: named, classroom_id: outside },
      }),
      forms: await prisma.form.count({ where: { title: named, classroom_id: outside } }),
      repositories: await prisma.repository.count({
        where: { title: named, classroom_id: outside },
      }),
      assignments: await prisma.assignment.count({
        where: { title: named, module: { classroom_id: outside } },
      }),
      quizzes: await prisma.quiz.count({ where: { name: named, classroom_id: outside } }),
      modules: await prisma.module.count({ where: { title: named, classroom_id: outside } }),
    };
  };
  const NONE = {
    emoji_mappings: 0,
    letter_grade_mappings: 0,
    calendar_events: 0,
    forms: 0,
    repositories: 0,
    assignments: 0,
    quizzes: 0,
    modules: 0,
  };

  /** The classrooms A created (none before these tests: X was made directly). */
  const createdByA = () =>
    prisma.classroom.findMany({ where: { created_by: ownerA }, select: { id: true, slug: true } });

  const actor = () => ({ userId: ownerA, role: 'OWNER' as const, tool: 'web:classroom.create' });

  const viaGithub = (importConfig: unknown, label: string) =>
    classroomCreate.createGithub({
      userId: ownerA,
      githubToken: 'gho_test',
      gitOrgId: orgId,
      name: `Created ${label} ${suite}`,
      slug: `created-${label}-${suite}`,
      timezone: 'America/New_York',
      importConfig,
      actor: actor(),
      tools: TOOLS,
    });

  const viaGitlab = (importConfig: unknown, label: string) =>
    classroomCreate.createGitlab({
      userId: ownerA,
      groupId: String(gitlabGroup.id),
      name: `Gitlab ${label} ${suite}`,
      slug: `gitlab-${label}-${suite}`,
      timezone: 'America/New_York',
      importConfig,
      actor: actor(),
      tools: TOOLS,
    });

  /** An import whose source id is an object rather than text. */
  const objectSource = () => ({
    sourceClassroomId: { in: [Y, X] },
    repositories: [{ id: repoY, includeQuizzes: true }],
    config: { gradeScales: true, calendar: true },
    content: { forms: true },
  });

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    classroomCreate = await import('../classroomCreate.service.ts');
    classroomImport = await import('../classroomImport.service.ts');

    const org = await prisma.gitOrganization.create({
      data: {
        provider: 'GITHUB',
        provider_id: `reqtypes-${suite}`,
        login: `rt-${suite}`,
        github_installation_id: `inst-${suite}`,
      },
    });
    orgId = org.id;
    gitlabGroup.id = 900_000_000 + Math.floor(Math.random() * 99_999_999);
    gitlabGroup.full_path = `rt-group-${suite}`;
    gitlabProviderIds.push(String(gitlabGroup.id));

    ownerA = await makeUser('a');
    ownerB = await makeUser('b');
    await prisma.subscription.create({ data: { user_id: ownerA, tier: 'PRO' } });
    // A's Gitlab connection (gitlab.com); Gitlab itself is stubbed above.
    await prisma.gitLabConnection.create({
      data: {
        user_id: ownerA,
        gitlab_user_id: `gl-${suite}`,
        gitlab_username: `rt-${suite}`,
        access_token: 'unused',
      },
    });

    X = await makeClassroom('x', ownerA);
    Y = await makeClassroom('y', ownerB);

    // Each class: a grading scale, a calendar event, a form, a module holding
    // a repository's assignment and a quiz's, and a quiz in no module. Every
    // name carries the suite, and a copy keeps its source's name.
    const fill = async (classroomId: string, owner: string, tag: string) => {
      await prisma.emojiMapping.create({
        data: { classroom_id: classroomId, emoji: `${tag}-emoji-${suite}`, grade: 90 },
      });
      await prisma.letterGradeMapping.create({
        data: { classroom_id: classroomId, letter_grade: `${tag}-${suite}`, min_grade: 80 },
      });
      await prisma.calendarEvent.create({
        data: {
          classroom_id: classroomId,
          title: `${tag} lecture ${suite}`,
          start_time: new Date('2026-12-10T15:00:00Z'),
          end_time: new Date('2026-12-10T16:00:00Z'),
          created_by: owner,
        },
      });
      await prisma.form.create({
        data: {
          classroom_id: classroomId,
          title: `${tag} survey ${suite}`,
          slug: `${tag}-survey-${suite}`,
          created_by: owner,
        },
      });
      const week = await prisma.module.create({
        data: { classroom_id: classroomId, title: `${tag} week ${suite}`, is_published: true },
      });
      const repo = await prisma.repository.create({
        data: {
          classroom_id: classroomId,
          title: `${tag}-lab-${suite}`,
          template: 'org/lab',
          type: 'INDIVIDUAL',
        },
      });
      await prisma.assignment.create({
        data: {
          module_id: week.id,
          type: 'REPO',
          repository_id: repo.id,
          title: `${tag} lab ${suite}`,
        },
      });
      const quiz = await prisma.quiz.create({
        data: {
          classroom_id: classroomId,
          repository_id: repo.id,
          name: `${tag} lab quiz ${suite}`,
          rubric_prompt: 'r',
          status: 'PUBLISHED',
        },
      });
      await prisma.assignment.create({
        data: {
          module_id: week.id,
          type: 'QUIZ',
          quiz_id: quiz.id,
          title: `${tag} lab quiz ${suite}`,
        },
      });
      await prisma.quiz.create({
        data: {
          classroom_id: classroomId,
          name: `${tag} loose quiz ${suite}`,
          rubric_prompt: 'r',
          status: 'DRAFT',
        },
      });
      return repo.id;
    };
    repoX = await fill(X, ownerA, 'x');
    repoY = await fill(Y, ownerB, 'y');
    yBefore = await rowsOf(Y);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    await prisma.gitOrganization
      .deleteMany({ where: { provider: 'GITLAB', provider_id: { in: gitlabProviderIds } } })
      .catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('refuses a Github create whose source is not a text id, before anything is made', async () => {
    const outcome = await viaGithub(objectSource(), 'gh-object');
    expect(await createdByA()).toEqual([]);
    expect(await copiesOutsideFixtures()).toEqual(NONE);
    expect(outcome).toEqual({ ok: false, reason: 'import_refused', message: REFUSAL });
    await expectYUnchanged();
  });

  it('refuses a Gitlab create whose source is not a text id, before anything is made', async () => {
    listGroups.mockClear();
    const outcome = await viaGitlab(objectSource(), 'gl-object');
    expect(await createdByA()).toEqual([]);
    expect(await copiesOutsideFixtures()).toEqual(NONE);
    expect(outcome).toEqual({ ok: false, reason: 'import_refused', message: REFUSAL });
    expect(listGroups).not.toHaveBeenCalled();
    expect(
      await prisma.gitOrganization.count({
        where: { provider: 'GITLAB', provider_id: { in: gitlabProviderIds } },
      })
    ).toBe(0);
    await expectYUnchanged();
  });

  it('refuses a source of any other shape the same way as a class the creator has no role in', async () => {
    const valid = { repositories: [], config: { gradeScales: true }, content: {} };
    for (const sourceClassroomId of [Y, { id: X }, [X], 42, true, 'x'.repeat(10_000)]) {
      const prepared = await classroomImport.prepare(ownerA, { ...valid, sourceClassroomId });
      expect(prepared).toEqual({ error: REFUSAL });
    }
    expect(await copiesOutsideFixtures()).toEqual(NONE);
    await expectYUnchanged();
  });

  it('refuses repositories and switches of the wrong shape, with the same refusal', async () => {
    for (const bad of [
      { repositories: [{ id: { id: repoY } }] },
      { repositories: [{ id: 7 }] },
      { repositories: 'all' },
      { repositories: { id: repoX } },
      { config: 'all' },
      { config: [true] },
      { content: ['forms'] },
    ]) {
      const prepared = await classroomImport.prepare(ownerA, {
        sourceClassroomId: X,
        repositories: [{ id: repoX }],
        config: { gradeScales: true },
        content: {},
        ...bad,
      });
      expect(prepared).toEqual({ error: REFUSAL });
    }
  });

  it('still creates from a well-formed request, with its source’s coursework and settings', async () => {
    const outcome = await viaGithub(
      {
        sourceClassroomId: X,
        repositories: [{ id: repoX, includeQuizzes: true }],
        config: { gradeScales: true, calendar: true },
        content: { forms: true },
      },
      'gh-valid'
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const target = await prisma.classroom.findUniqueOrThrow({
      where: { id: outcome.classroom.id },
      select: { created_by: true },
    });
    expect(target.created_by).toBe(ownerA);
    // The probe the refusals rely on sees these copies.
    expect((await copiesOutsideFixtures()).emoji_mappings).toBeGreaterThan(0);

    const emoji = await prisma.emojiMapping.findMany({
      where: { classroom_id: outcome.classroom.id },
      select: { emoji: true },
    });
    expect(emoji.map(e => e.emoji)).toEqual([`x-emoji-${suite}`]);
    const events = await prisma.calendarEvent.findMany({
      where: { classroom_id: outcome.classroom.id },
      select: { title: true },
    });
    expect(events.map(e => e.title)).toEqual([`x lecture ${suite}`]);
    const forms = await prisma.form.findMany({
      where: { classroom_id: outcome.classroom.id },
      select: { title: true },
    });
    expect(forms.map(f => f.title)).toEqual([`x survey ${suite}`]);
    const repos = await prisma.repository.findMany({
      where: { classroom_id: outcome.classroom.id },
      select: { title: true },
    });
    expect(repos.map(r => r.title)).toEqual([`x-lab-${suite}`]);
    const quizzes = await prisma.quiz.findMany({
      where: { classroom_id: outcome.classroom.id },
      select: { name: true },
      orderBy: { name: 'asc' },
    });
    expect(quizzes.map(q => q.name)).toEqual([`x lab quiz ${suite}`, `x loose quiz ${suite}`]);
    await expectYUnchanged();
  });

  it('stores the selections of a request shaped as the create wizard sends it, as before', async () => {
    // Every switch the wizard sends, as booleans; a repository with its flag.
    const config = {
      grading: true,
      gradeScales: true,
      tokens: true,
      features: true,
      aiConfig: true,
      apiKeys: false,
      calendar: false,
    };
    const content = {
      pages: false,
      slides: false,
      modules: true,
      forms: true,
      duplicateTemplates: false,
    };
    const outcome = await viaGithub(
      {
        sourceClassroomId: X,
        repositories: [{ id: repoX, includeQuizzes: true }],
        config,
        content,
      },
      'gh-wizard'
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.importJobId).not.toBeNull();

    const job = await prisma.importJob.findUniqueOrThrow({
      where: { classroom_id: outcome.classroom.id },
    });
    expect(job.source_classroom_id).toBe(X);
    // What the code at eb52043b5 stored for this request: the owner's config
    // as sent (`resolveSourceAccess` copies it), the repository as sent
    // (quizzes copyable here), the content as sent (no Github-bound switch on,
    // so no pre-flight drops any), and whether quizzes are copied.
    expect(job.selections).toEqual({
      config: {
        grading: true,
        gradeScales: true,
        tokens: true,
        features: true,
        aiConfig: true,
        apiKeys: false,
        calendar: false,
      },
      repositories: [{ id: repoX, includeQuizzes: true }],
      content: {
        pages: false,
        slides: false,
        modules: true,
        forms: true,
        duplicateTemplates: false,
      },
      quizzes: true,
    });
  });

  it('still creates a Gitlab classroom from a well-formed request', async () => {
    const outcome = await viaGitlab(
      { sourceClassroomId: X, repositories: [], config: { gradeScales: true }, content: {} },
      'gl-valid'
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const emoji = await prisma.emojiMapping.findMany({
      where: { classroom_id: outcome.classroom.id },
      select: { emoji: true },
    });
    expect(emoji.map(e => e.emoji)).toEqual([`x-emoji-${suite}`]);
    await expectYUnchanged();
  });
});

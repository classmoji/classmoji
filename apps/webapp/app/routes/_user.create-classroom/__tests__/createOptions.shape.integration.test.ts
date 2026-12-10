/**
 * What the create wizard's loader reads for its import and Gitlab steps,
 * pinned exactly, against a REAL Postgres: `loadImportableClassrooms` (one
 * source with a repository, quizzes in and out of modules, and the content
 * counts) and `loadGitLabOptions` (Gitlab off, on with no connection, and a
 * connection Gitlab refuses), through the route folder's re-exports of the
 * two reads that live in packages/services
 * (`ClassmojiService.classroomCreateOptions`).
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them;
 * deleting the users cascades their accounts and connections). Skipped
 * unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)("the create wizard's import and Gitlab options", () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let loadImportableClassrooms: (typeof import('../importSources.server.ts'))['loadImportableClassrooms'];
  let loadGitLabOptions: (typeof import('../gitlabOptions.server.ts'))['loadGitLabOptions'];
  let orgId: string;
  let owner: string;
  let S: string;
  let repoId: string;

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: { email: `createopts-${label}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    ({ loadImportableClassrooms } = await import('../importSources.server.ts'));
    ({ loadGitLabOptions } = await import('../gitlabOptions.server.ts'));

    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `createopts-${suite}`,
          login: `createopts-${suite}`,
        },
      })
    ).id;
    owner = await makeUser('owner');
    const slug = `createopts-src-${suite}`;
    S = (
      await prisma.classroom.create({
        data: {
          slug,
          git_org_id: orgId,
          name: `Create options ${suite}`,
          content_namespace: slug,
          content_repo: `content-${slug}`,
        },
        select: { id: true },
      })
    ).id;
    await prisma.classroomMembership.create({
      data: { classroom_id: S, user_id: owner, role: 'OWNER', has_accepted_invite: true },
    });
    await prisma.classroomSettings.create({ data: { classroom_id: S, quizzes_enabled: false } });
    const moduleId = (
      await prisma.module.create({
        data: { classroom_id: S, title: `Week ${suite}`, slug: `week-${suite}` },
        select: { id: true },
      })
    ).id;
    repoId = (
      await prisma.repository.create({
        data: {
          classroom_id: S,
          title: `hw-${suite}`,
          slug: `hw-${suite}`,
          template: 'org/hw',
          type: 'INDIVIDUAL',
          // Sent to the page as a yes or no only: the id stays on the server.
          project_template_id: 'PVT_board',
          project_template_title: 'Board',
        },
        select: { id: true },
      })
    ).id;
    await prisma.assignment.create({
      data: {
        module_id: moduleId,
        repository_id: repoId,
        type: 'REPO',
        title: `HW 1 ${suite}`,
      },
    });
    // On the repository: one placed in the module, one in none. On no
    // repository: one placed, one in none.
    for (const [repository, placed] of [
      [repoId, true],
      [repoId, false],
      [null, true],
      [null, false],
    ] as const) {
      const quiz = await prisma.quiz.create({
        data: {
          classroom_id: S,
          repository_id: repository,
          name: `${repository ? 'repo' : 'none'} ${placed ? 'placed' : 'loose'} ${suite}`,
          rubric_prompt: 'Grade it.',
          status: 'PUBLISHED',
        },
        select: { id: true },
      });
      if (placed) {
        await prisma.assignment.create({
          data: {
            module_id: moduleId,
            quiz_id: quiz.id,
            type: 'QUIZ',
            title: `Quiz ${repository ? 'repo' : 'none'} ${suite}`,
          },
        });
      }
    }
    await prisma.page.create({
      data: {
        classroom_id: S,
        title: `Page ${suite}`,
        content_path: `pages/createopts-${suite}`,
        created_by: owner,
      },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('reads an importable source, field for field', async () => {
    expect(await loadImportableClassrooms(owner)).toEqual([
      {
        id: S,
        slug: `createopts-src-${suite}`,
        name: `Create options ${suite}`,
        // The provider, with the login: whose installation reads a template
        // the import copies (the Review step's forecast, `importPlanLines`).
        git_organization: { id: orgId, login: `createopts-${suite}`, provider: 'GITHUB' },
        quizzes_enabled: false,
        repositories: [
          {
            id: repoId,
            title: `hw-${suite}`,
            template: 'org/hw',
            type: 'INDIVIDUAL',
            _count: { assignments: 1, quizzes: 2 },
            quizzes_in_no_module: 1,
            has_project_template: true,
          },
        ],
        _count: {
          pages: 1,
          slides: 0,
          modules: 1,
          forms: 0,
          calendar_events: 0,
          emoji_mappings: 0,
          letter_grade_mappings: 0,
          lexicon_terms: 0,
        },
        quizzes_in_no_module: 1,
        placed_quizzes_without_repository: 1,
        is_owner: true,
      },
    ]);
  });

  it('Gitlab off: nothing offered', async () => {
    vi.stubEnv('GITLAB_CLIENT_ID', '');
    vi.stubEnv('GITLAB_CLIENT_SECRET', '');
    expect(await loadGitLabOptions(owner)).toEqual({
      enabled: false,
      connection: null,
      host: null,
      groups: [],
      error: null,
    });
  });

  it('Gitlab on, no connection: the host to connect to', async () => {
    vi.stubEnv('GITLAB_CLIENT_ID', 'client');
    vi.stubEnv('GITLAB_CLIENT_SECRET', 'secret');
    vi.stubEnv('GITLAB_ISSUER', '');
    vi.stubEnv('GITLAB_URL', 'https://gitlab.example.edu');
    expect(await loadGitLabOptions(owner)).toEqual({
      enabled: true,
      connection: null,
      host: 'https://gitlab.example.edu',
      groups: [],
      error: null,
    });
  });

  it('a connection Gitlab no longer honours: the reconnect sentence, no groups', async () => {
    vi.stubEnv('GITLAB_CLIENT_ID', 'client');
    vi.stubEnv('GITLAB_CLIENT_SECRET', 'secret');
    vi.stubEnv('GITLAB_ISSUER', '');
    vi.stubEnv('GITLAB_URL', 'https://gitlab.example.edu');
    const connected = await makeUser('connected');
    // Expired, with no refresh token: refused before any request is made.
    await prisma.gitLabConnection.create({
      data: {
        user_id: connected,
        gitlab_user_id: `gl-${suite}`,
        gitlab_username: `gl-user-${suite}`,
        access_token: 'expired',
        access_token_expires_at: new Date(Date.now() - 60_000),
      },
    });
    expect(await loadGitLabOptions(connected)).toEqual({
      enabled: true,
      connection: { username: `gl-user-${suite}` },
      host: 'https://gitlab.example.edu',
      groups: [],
      error:
        'The Gitlab connection for this group has expired or was revoked. Reconnect Gitlab to continue.',
    });
  });
});

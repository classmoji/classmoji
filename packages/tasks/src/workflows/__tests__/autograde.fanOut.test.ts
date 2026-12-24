/**
 * dispatch_autograde_workflow commits the workflow to a repository's student
 * repos that are set up: a repo still being set up gets it from its own
 * create run, which a commit here would race.
 *
 * autograde-reprovision-all starts one such run per repository that has
 * tests, in archived classrooms too: their repos still run CI.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  repositoryFindUnique: vi.fn(),
  repositoryFindMany: vi.fn(),
  provisionTrigger: vi.fn(),
  gitRepoFindMany: vi.fn(),
  batchTriggerAndWait: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  auth: {},
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    repository: {
      findUnique: (...a: unknown[]) => mocks.repositoryFindUnique(...a),
      findMany: (...a: unknown[]) => mocks.repositoryFindMany(...a),
    },
    gitRepo: { findMany: (...a: unknown[]) => mocks.gitRepoFindMany(...a) },
  }),
}));

vi.mock('@classmoji/services', () => ({
  // The real filter: what the fan-out reads is what this test pins.
  ClassmojiService: { gitRepo: { SET_UP_REPO_WHERE: { setup_finished_at: { not: null } } } },
  getGitProvider: vi.fn(),
  generateClassroomWorkflow: () => 'workflow',
  generateGitlabCi: () => 'workflow',
  signAutogradeRepoToken: () => 'repo-token',
  verifyAutogradeCallbackToken: vi.fn(),
}));

const autograde = await import('../autograde.ts');
(
  autograde.commitAutogradeWorkflowToRepoTask as unknown as { batchTriggerAndWait: unknown }
).batchTriggerAndWait = (...a: unknown[]) => mocks.batchTriggerAndWait(...a);
(autograde.provisionAutogradeWorkflowTask as unknown as { trigger: unknown }).trigger = (
  ...a: unknown[]
) => mocks.provisionTrigger(...a);

const dispatch = (payload: { repositoryId: string; classroomSlug: string }) =>
  (
    autograde.provisionAutogradeWorkflowTask as unknown as {
      run: (p: typeof payload, c: { ctx: { run: { tags: string[] } } }) => Promise<unknown>;
    }
  ).run(payload, { ctx: { run: { tags: ['session_1'] } } });

let savedCallback: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  savedCallback = process.env.AUTOGRADE_CALLBACK_URL;
  // Workflows post to the web app: no Trigger token is minted.
  process.env.AUTOGRADE_CALLBACK_URL = 'https://app.example.test/api/autograde';
  mocks.repositoryFindUnique.mockResolvedValue({
    id: 'repo-1',
    classroom: { git_organization: { login: 'acme', provider: 'GITHUB' }, git_namespace: null },
    autograding_tests: [],
  });
  mocks.gitRepoFindMany.mockResolvedValue([{ name: 'lab-1-ada' }]);
  mocks.batchTriggerAndWait.mockResolvedValue(undefined);
});

afterEach(() => {
  if (savedCallback === undefined) delete process.env.AUTOGRADE_CALLBACK_URL;
  else process.env.AUTOGRADE_CALLBACK_URL = savedCallback;
});

describe('dispatch_autograde_workflow', () => {
  it("commits only to the repository's set-up repos in that classroom", async () => {
    await dispatch({ repositoryId: 'repo-1', classroomSlug: 'cs52-26f' });

    expect(mocks.gitRepoFindMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        classroom: { slug: 'cs52-26f' },
        repository_id: 'repo-1',
        setup_finished_at: { not: null },
      },
      select: { name: true },
    });
    const [payloads] = mocks.batchTriggerAndWait.mock.calls[0] as [
      Array<{ payload: { repoName: string } }>,
    ];
    expect(payloads.map(p => p.payload.repoName)).toEqual(['lab-1-ada']);
  });
});

describe('autograde-reprovision-all', () => {
  const reprovisionAll = () =>
    (autograde.reprovisionAllAutogradingTask as unknown as { run: () => Promise<unknown> }).run();

  it('starts one run per repository with tests, archived classrooms included', async () => {
    mocks.repositoryFindMany.mockResolvedValue([
      { id: 'repo-1', classroom: { slug: 'cs52-26f' } },
      { id: 'repo-2', classroom: { slug: 'cs52-26f' } },
      // Its classroom is archived; the query does not ask, so it is returned.
      { id: 'repo-3', classroom: { slug: 'cs10-24w' } },
    ]);

    await expect(reprovisionAll()).resolves.toEqual({ repositories: 3 });

    // The only condition is "has tests": nothing about the classroom's state.
    expect(mocks.repositoryFindMany).toHaveBeenCalledExactlyOnceWith({
      where: { autograding_tests: { some: {} } },
      select: { id: true, classroom: { select: { slug: true } } },
    });
    expect(mocks.provisionTrigger.mock.calls).toEqual([
      [{ repositoryId: 'repo-1', classroomSlug: 'cs52-26f' }, { concurrencyKey: 'cs52-26f' }],
      [{ repositoryId: 'repo-2', classroomSlug: 'cs52-26f' }, { concurrencyKey: 'cs52-26f' }],
      [{ repositoryId: 'repo-3', classroomSlug: 'cs10-24w' }, { concurrencyKey: 'cs10-24w' }],
    ]);
  });

  it('starts nothing when no repository has tests', async () => {
    mocks.repositoryFindMany.mockResolvedValue([]);

    await expect(reprovisionAll()).resolves.toEqual({ repositories: 0 });
    expect(mocks.provisionTrigger).not.toHaveBeenCalled();
  });
});

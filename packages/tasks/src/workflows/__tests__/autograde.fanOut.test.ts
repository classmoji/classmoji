/**
 * dispatch_autograde_workflow commits the workflow to a repository's student
 * repos that are set up: a repo still being set up gets it from its own
 * create run, which a commit here would race. Each repo's workflow carries the
 * report token of that repo's row, the same one every time it is written,
 * and travels with the row's id and the token's hash; the commit run stores
 * that hash on that row once the file is committed, and only then. A repo
 * Classmoji has no row for gets a token nothing accepts, and nothing is stored.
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
  setTokenHash: vi.fn(),
  reportTokenFor: vi.fn(),
  putFile: vi.fn(),
  findTests: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: {
    info: vi.fn(),
    warn: (...a: unknown[]) => mocks.warn(...a),
    error: (...a: unknown[]) => mocks.error(...a),
  },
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

vi.mock('@classmoji/services', async () => {
  // The real tokens: one derived per repo, a random one for a repo with no row.
  const tokens = await vi.importActual<Record<string, unknown>>(
    '../../../../services/src/autograding/callbackToken.ts'
  );
  const workflow = (_tests: unknown, options: { hmacToken: string }) =>
    `workflow reporting with ${options.hmacToken}`;
  return {
    ClassmojiService: {
      // The real filter: what the fan-out reads is what this test pins.
      gitRepo: { SET_UP_REPO_WHERE: { setup_finished_at: { not: null } } },
      autogradeReport: {
        setTokenHash: (...a: unknown[]) => mocks.setTokenHash(...a),
        reportTokenFor: (...a: unknown[]) => mocks.reportTokenFor(...a),
      },
      autogradingTest: { findByRepositoryId: (...a: unknown[]) => mocks.findTests(...a) },
    },
    getGitProvider: () => ({ putFile: (...a: unknown[]) => mocks.putFile(...a) }),
    generateClassroomWorkflow: workflow,
    generateGitlabCi: workflow,
    ...tokens,
  };
});

const autograde = await import('../autograde.ts');
const { autogradeReportToken, hashAutogradeReportToken, isAutogradeReportToken } =
  await import('../../../../services/src/autograding/callbackToken.ts');

/** The id of a repo's row. */
const rowOf = (classroomSlug: string, repoName: string) => `row-${classroomSlug}-${repoName}`;
/** The token of a repo's row, as the service derives it: the same on every call. */
const tokenOf = (classroomSlug: string, repoName: string) => ({
  gitRepoId: rowOf(classroomSlug, repoName),
  ...autogradeReportToken(rowOf(classroomSlug, repoName), 'salt-of-the-row'),
});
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
let savedSecret: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  savedCallback = process.env.AUTOGRADE_CALLBACK_URL;
  savedSecret = process.env.AUTOGRADE_CALLBACK_SECRET;
  process.env.AUTOGRADE_CALLBACK_SECRET = 'test-secret';
  mocks.reportTokenFor.mockImplementation(
    async ({ classroomSlug, repoName }: { classroomSlug: string; repoName: string }) =>
      tokenOf(classroomSlug, repoName)
  );
  // Workflows post to the web app: no Trigger token is minted.
  process.env.AUTOGRADE_CALLBACK_URL = 'https://app.example.test/api/autograde';
  mocks.repositoryFindUnique.mockResolvedValue({
    id: 'repo-1',
    classroom: { git_organization: { login: 'acme', provider: 'GITHUB' }, git_namespace: null },
    autograding_tests: [],
  });
  mocks.gitRepoFindMany.mockResolvedValue([{ name: 'lab-1-ada' }]);
  mocks.batchTriggerAndWait.mockResolvedValue(undefined);
  mocks.setTokenHash.mockResolvedValue(1);
  mocks.putFile.mockResolvedValue(undefined);
  mocks.findTests.mockResolvedValue([{ id: 'test-1' }]);
});

afterEach(() => {
  if (savedCallback === undefined) delete process.env.AUTOGRADE_CALLBACK_URL;
  else process.env.AUTOGRADE_CALLBACK_URL = savedCallback;
  if (savedSecret === undefined) delete process.env.AUTOGRADE_CALLBACK_SECRET;
  else process.env.AUTOGRADE_CALLBACK_SECRET = savedSecret;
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

  it('hands each repo a workflow with a report token of its own, and the row and hash to keep it on', async () => {
    mocks.gitRepoFindMany.mockResolvedValue([{ name: 'lab-1-ada' }, { name: 'lab-1-grace' }]);

    await dispatch({ repositoryId: 'repo-1', classroomSlug: 'cs52-26f' });

    const [payloads] = mocks.batchTriggerAndWait.mock.calls[0] as [
      Array<{
        payload: Record<string, unknown> & { yaml: string };
        options: unknown;
      }>,
    ];
    expect(payloads).toHaveLength(2);
    const tokens = payloads.map(({ payload }) =>
      payload.yaml.replace('workflow reporting with ', '')
    );
    for (const [index, { payload, options }] of payloads.entries()) {
      expect(payload).toEqual({
        gitOrganization: { login: 'acme', provider: 'GITHUB' },
        repoName: ['lab-1-ada', 'lab-1-grace'][index],
        owner: 'acme',
        yaml: `workflow reporting with ${tokens[index]}`,
        // What the commit run stores: the hash of the token in THIS yaml, on
        // the row the token was derived from (by id, not looked up by name again).
        reportToken: {
          gitRepoId: rowOf('cs52-26f', ['lab-1-ada', 'lab-1-grace'][index]),
          hash: hashAutogradeReportToken(tokens[index]),
        },
      });
      // Neither the token itself nor anything to find the row by name.
      expect(payload).not.toHaveProperty('classroomSlug');
      expect(payload).not.toHaveProperty('tokenHash');
      expect(JSON.stringify(payload.reportToken)).not.toContain(tokens[index]);
      expect(isAutogradeReportToken(tokens[index])).toBe(true);
      expect(options).toEqual({ concurrencyKey: 'cs52-26f', tags: ['session_1'] });
    }
    // One repo's token is not another's.
    expect(tokens[0]).not.toBe(tokens[1]);
    // Each is the token of that repo's row, asked for by classroom and repo name.
    expect(mocks.reportTokenFor.mock.calls).toEqual([
      [{ classroomSlug: 'cs52-26f', repoName: 'lab-1-ada' }],
      [{ classroomSlug: 'cs52-26f', repoName: 'lab-1-grace' }],
    ]);
    expect(tokens).toEqual([
      tokenOf('cs52-26f', 'lab-1-ada').token,
      tokenOf('cs52-26f', 'lab-1-grace').token,
    ]);
    // The fan-out stores nothing itself: no file is committed yet.
    expect(mocks.setTokenHash).not.toHaveBeenCalled();
  });

  it('hands a repo the same workflow, token, row and hash on every run', async () => {
    const yamls: string[][] = [];
    for (let i = 0; i < 2; i++) {
      await dispatch({ repositoryId: 'repo-1', classroomSlug: 'cs52-26f' });
      const [payloads] = mocks.batchTriggerAndWait.mock.calls[i] as [
        Array<{ payload: { yaml: string; reportToken: unknown } }>,
      ];
      yamls.push(
        payloads.map(({ payload }) => `${payload.yaml} ${JSON.stringify(payload.reportToken)}`)
      );
    }

    expect(yamls[1]).toEqual(yamls[0]);
  });

  it('gives a repo Classmoji has no row for a random token and nothing to store, and warns', async () => {
    mocks.reportTokenFor.mockResolvedValue(null);

    await dispatch({ repositoryId: 'repo-1', classroomSlug: 'cs52-26f' });
    await dispatch({ repositoryId: 'repo-1', classroomSlug: 'cs52-26f' });

    const tokens = mocks.batchTriggerAndWait.mock.calls.map(([payloads]) => {
      const [{ payload }] = payloads as Array<{ payload: { yaml: string; reportToken: unknown } }>;
      // No row to keep a hash on: the commit run is told so.
      expect(payload.reportToken).toBeNull();
      return payload.yaml.replace('workflow reporting with ', '');
    });
    expect(tokens.every(token => isAutogradeReportToken(token))).toBe(true);
    // Random: another one each time.
    expect(tokens[0]).not.toBe(tokens[1]);
    // Said when the workflow is built, once per build.
    expect(mocks.warn.mock.calls).toEqual([
      [expect.any(String), { classroomSlug: 'cs52-26f', repoName: 'lab-1-ada' }],
      [expect.any(String), { classroomSlug: 'cs52-26f', repoName: 'lab-1-ada' }],
    ]);
  });

  it('does not warn for a repo that has a row', async () => {
    await dispatch({ repositoryId: 'repo-1', classroomSlug: 'cs52-26f' });

    expect(mocks.warn).not.toHaveBeenCalled();
  });
});

describe('gh-commit_autograde_workflow', () => {
  const commit = (payload: Record<string, unknown>) =>
    (
      autograde.commitAutogradeWorkflowToRepoTask as unknown as {
        run: (p: unknown) => Promise<unknown>;
      }
    ).run(payload);
  const PAYLOAD = {
    gitOrganization: { login: 'acme', provider: 'GITHUB' },
    repoName: 'lab-1-ada',
    owner: 'acme',
    yaml: 'workflow',
    reportToken: { gitRepoId: 'row-ada', hash: 'h'.repeat(64) },
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('commits the workflow, then stores its token’s hash on the row it names, by id', async () => {
    await expect(commit(PAYLOAD)).resolves.toEqual({ repoName: 'lab-1-ada' });

    expect(mocks.putFile).toHaveBeenCalledExactlyOnceWith(
      'acme',
      'lab-1-ada',
      '.github/workflows/classroom.yml',
      'workflow',
      expect.any(String)
    );
    expect(mocks.setTokenHash).toHaveBeenCalledExactlyOnceWith('row-ada', 'h'.repeat(64));
    // The hash follows the file: the old token works until the new one is in the repo.
    expect(mocks.putFile.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.setTokenHash.mock.invocationCallOrder[0]
    );
  });

  it('stores nothing when the commit fails: the repo keeps the token its file still holds', async () => {
    mocks.putFile.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));

    await expect(commit(PAYLOAD)).rejects.toThrow('boom');
    expect(mocks.setTokenHash).not.toHaveBeenCalled();
  });

  it.each([
    ['a null report token (a repo Classmoji has no row for)', { reportToken: null }],
    ['no report token', { reportToken: undefined }],
    [
      'the older slug and hash only (queued before the hash was kept by row id)',
      { reportToken: undefined, classroomSlug: 'cs52-26f', tokenHash: 'h'.repeat(64) },
    ],
  ])('commits and stores nothing for a payload with %s', async (_label, extra) => {
    await expect(commit({ ...PAYLOAD, ...extra })).resolves.toEqual({ repoName: 'lab-1-ada' });
    expect(mocks.putFile).toHaveBeenCalledTimes(1);
    expect(mocks.setTokenHash).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('warns, and still succeeds, when the hash is not kept (the repo is gone, or its token was rotated)', async () => {
    mocks.setTokenHash.mockResolvedValue(0);

    await expect(commit(PAYLOAD)).resolves.toEqual({ repoName: 'lab-1-ada' });
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      gitRepoId: 'row-ada',
    });
    // Asked once: a refusal is an answer, not a blip to try again.
    expect(mocks.setTokenHash).toHaveBeenCalledTimes(1);
  });

  it('tries storing the hash again after a database blip, without committing twice', async () => {
    vi.useFakeTimers();
    mocks.setTokenHash.mockRejectedValueOnce(new Error('blip')).mockResolvedValueOnce(1);

    const done = commit(PAYLOAD);
    await vi.runAllTimersAsync();

    await expect(done).resolves.toEqual({ repoName: 'lab-1-ada' });
    expect(mocks.setTokenHash).toHaveBeenCalledTimes(2);
    expect(mocks.putFile).toHaveBeenCalledTimes(1);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('fails the run when the hash cannot be stored after three tries', async () => {
    vi.useFakeTimers();
    mocks.setTokenHash.mockRejectedValue(new Error('database down'));

    const done = commit(PAYLOAD);
    const failed = expect(done).rejects.toThrow('database down');
    await vi.runAllTimersAsync();

    await failed;
    expect(mocks.setTokenHash).toHaveBeenCalledTimes(3);
  });
});

describe('provisionAutogradeWorkflowForRepo (a new repo)', () => {
  const provision = (extra: Record<string, unknown> = {}) =>
    autograde.provisionAutogradeWorkflowForRepo({
      repositoryId: 'repo-1',
      repoName: 'lab-1-ada',
      classroomSlug: 'cs52-26f',
      gitOrganization: { login: 'acme', provider: 'GITHUB' } as never,
      ...extra,
    });

  it('commits a workflow with the repo’s report token and stores that token’s hash', async () => {
    await provision();

    expect(mocks.reportTokenFor).toHaveBeenCalledExactlyOnceWith({
      classroomSlug: 'cs52-26f',
      repoName: 'lab-1-ada',
    });
    expect(mocks.putFile).toHaveBeenCalledTimes(1);
    const [owner, repo, , yaml] = mocks.putFile.mock.calls[0] as string[];
    expect([owner, repo]).toEqual(['acme', 'lab-1-ada']);
    const token = yaml.replace('workflow reporting with ', '');
    expect(isAutogradeReportToken(token)).toBe(true);
    expect(token).toBe(tokenOf('cs52-26f', 'lab-1-ada').token);
    expect(mocks.setTokenHash).toHaveBeenCalledExactlyOnceWith(
      rowOf('cs52-26f', 'lab-1-ada'),
      hashAutogradeReportToken(token)
    );
    expect(mocks.putFile.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.setTokenHash.mock.invocationCallOrder[0]
    );
  });

  it('gives two repos of one repository different tokens', async () => {
    await provision();
    await provision({ repoName: 'lab-1-grace' });

    const hashes = mocks.setTokenHash.mock.calls.map(([, hash]) => hash);
    expect(new Set(hashes).size).toBe(2);
    expect(mocks.setTokenHash.mock.calls.map(([id]) => id)).toEqual([
      rowOf('cs52-26f', 'lab-1-ada'),
      rowOf('cs52-26f', 'lab-1-grace'),
    ]);
  });

  it('writes the same token when the same repo is provisioned again', async () => {
    await provision();
    await provision();

    const yamls = mocks.putFile.mock.calls.map(call => call[3]);
    expect(yamls[1]).toBe(yamls[0]);
    const hashes = mocks.setTokenHash.mock.calls.map(([, hash]) => hash);
    expect(hashes[1]).toBe(hashes[0]);
  });

  it('writes and stores nothing for a repository with no tests', async () => {
    mocks.findTests.mockResolvedValue([]);

    await provision();

    expect(mocks.putFile).not.toHaveBeenCalled();
    expect(mocks.setTokenHash).not.toHaveBeenCalled();
  });

  it('commits a workflow with a random token, stores nothing and warns, for a repo Classmoji has no row for', async () => {
    mocks.reportTokenFor.mockResolvedValue(null);

    await provision();

    expect(mocks.putFile).toHaveBeenCalledTimes(1);
    const token = (mocks.putFile.mock.calls[0] as string[])[3].replace(
      'workflow reporting with ',
      ''
    );
    expect(isAutogradeReportToken(token)).toBe(true);
    expect(mocks.setTokenHash).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      classroomSlug: 'cs52-26f',
      repoName: 'lab-1-ada',
    });
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('never throws, and stores no hash, when the commit fails', async () => {
    mocks.putFile.mockRejectedValue(new Error('boom'));

    await expect(provision()).resolves.toBeUndefined();

    expect(mocks.setTokenHash).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledTimes(1);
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

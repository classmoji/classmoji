/**
 * Who the ingest task believes: a result is recorded only with the repo's own
 * token. The old per-classroom token (Github workflows provisioned before
 * per-repo tokens) is accepted only while AUTOGRADE_LEGACY_TOKENS_UNTIL is in
 * the future, since anyone who read it could report for every repo in the class.
 *
 * And how often: the workflow retries its post, so a second report of the
 * same attempt of a run is a repeat and records nothing; and a repo's reports
 * past its budget (20 a minute) are dropped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  recordResult: vi.fn(),
  classroomFindUnique: vi.fn(),
  gitRepoFindFirst: vi.fn(),
  repositoryFindMany: vi.fn(),
  resultFindFirst: vi.fn(),
  resultCount: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  auth: { createTriggerPublicToken: vi.fn() },
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    classroom: { findUnique: mocks.classroomFindUnique },
    gitRepo: { findFirst: mocks.gitRepoFindFirst },
    repository: { findMany: mocks.repositoryFindMany },
    autogradingResult: { findFirst: mocks.resultFindFirst, count: mocks.resultCount },
  }),
}));
vi.mock('@classmoji/services', async () => {
  const tokens = await vi.importActual<Record<string, unknown>>(
    '../../../../services/src/autograding/callbackToken.ts'
  );
  return {
    ClassmojiService: { autogradingResult: { recordResult: mocks.recordResult } },
    getGitProvider: vi.fn(),
    generateClassroomWorkflow: vi.fn(),
    generateGitlabCi: vi.fn(),
    ...tokens,
  };
});

const { ingestAutogradeResultTask } = await import('../autograde.ts');
const { signAutogradeRepoToken, signAutogradeCallbackToken } =
  await import('../../../../services/src/autograding/callbackToken.ts');

const run = (payload: Record<string, unknown>) =>
  (ingestAutogradeResultTask as unknown as { run: (p: unknown) => Promise<unknown> }).run(payload);

const pass = Buffer.from('{"status":"pass"}').toString('base64');
const payload = (repo: string, token: string, extra: Record<string, unknown> = {}) => ({
  classroomSlug: 'c1',
  repo,
  sha: 'abc1234',
  token,
  results: { t: { name: 't', result: pass } },
  ...extra,
});
/** A report from org/hw1-a's own workflow. */
const own = (extra: Record<string, unknown> = {}) =>
  payload('org/hw1-a', signAutogradeRepoToken('c1', 'org/hw1-a'), extra);

beforeEach(() => {
  process.env.AUTOGRADE_CALLBACK_SECRET = 'test-secret';
  delete process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL;
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.classroomFindUnique.mockResolvedValue({
    id: 'class-1',
    git_organization: { provider: 'GITHUB' },
  });
  mocks.gitRepoFindFirst.mockResolvedValue({ id: 'repo-1' });
  mocks.repositoryFindMany.mockResolvedValue([]);
  mocks.resultFindFirst.mockResolvedValue(null);
  mocks.resultCount.mockResolvedValue(0);
});
afterEach(() => {
  delete process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL;
});

describe('ingest_autograde_result', () => {
  it("records a result carrying the repo's own token", async () => {
    const out = await run(payload('org/hw1-a', signAutogradeRepoToken('c1', 'org/hw1-a')));
    expect(out).toMatchObject({ ok: true, passedTests: 1 });
    expect(mocks.recordResult).toHaveBeenCalledTimes(1);
  });

  it("refuses a classmate's token", async () => {
    const out = await run(payload('org/hw1-b', signAutogradeRepoToken('c1', 'org/hw1-a')));
    expect(out).toMatchObject({ ok: false, reason: 'invalid_token' });
    expect(mocks.recordResult).not.toHaveBeenCalled();
    // Refused before anything is read about the repo.
    expect(mocks.gitRepoFindFirst).not.toHaveBeenCalled();
    expect(mocks.resultFindFirst).not.toHaveBeenCalled();
    expect(mocks.resultCount).not.toHaveBeenCalled();
  });

  it('refuses the old class token outside the rollout window', async () => {
    expect(await run(payload('org/hw1-b', signAutogradeCallbackToken('c1')))).toMatchObject({
      reason: 'invalid_token',
    });
    process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL = '2000-01-01T00:00:00Z';
    expect(await run(payload('org/hw1-b', signAutogradeCallbackToken('c1')))).toMatchObject({
      reason: 'invalid_token',
    });
  });

  it('accepts the old class token on Github only while the window is open', async () => {
    process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL = new Date(Date.now() + 86_400_000).toISOString();
    expect(await run(payload('org/hw1-b', signAutogradeCallbackToken('c1')))).toMatchObject({
      ok: true,
    });
    mocks.classroomFindUnique.mockResolvedValue({
      id: 'class-1',
      git_organization: { provider: 'GITLAB' },
    });
    expect(
      await run(payload('g/c1/projects/hw1-b', signAutogradeCallbackToken('c1')))
    ).toMatchObject({
      reason: 'invalid_token',
    });
  });
});

describe('ingest_autograde_result: a report posted twice', () => {
  it('records the first report of a run attempt, with the run and its attempt', async () => {
    const out = await run(own({ run_id: '900', run_attempt: '1' }));

    expect(out).toEqual({ ok: true, totalTests: 1, passedTests: 1 });
    expect(mocks.resultFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: { git_repo_id: 'repo-1', commit_sha: 'abc1234', run_id: '900', run_attempt: '1' },
      select: { id: true },
    });
    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith({
      gitRepoId: 'repo-1',
      commitSha: 'abc1234',
      runId: '900',
      runAttempt: '1',
      conclusion: 'success',
      totalTests: 1,
      passedTests: 1,
      details: { t: { name: 't', outcome: 'success' } },
    });
  });

  it('skips a second report of the same attempt of the same run', async () => {
    mocks.resultFindFirst.mockResolvedValue({ id: 'result-1' });

    const out = await run(own({ run_id: '900', run_attempt: '1' }));

    expect(out).toEqual({ ok: true, repeat: true });
    expect(mocks.recordResult).not.toHaveBeenCalled();
    // A repeat is not counted against the budget either.
    expect(mocks.resultCount).not.toHaveBeenCalled();
  });

  it('records another attempt of the same run (a re-run job)', async () => {
    // Only attempt 1 is on record.
    mocks.resultFindFirst.mockImplementation(
      async ({ where }: { where: { run_attempt: string } }) =>
        where.run_attempt === '1' ? { id: 'result-1' } : null
    );

    expect(await run(own({ run_id: '900', run_attempt: '1' }))).toEqual({
      ok: true,
      repeat: true,
    });
    expect(await run(own({ run_id: '900', run_attempt: '2' }))).toMatchObject({
      ok: true,
      passedTests: 1,
    });

    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId: '900', runAttempt: '2' })
    );
  });

  it.each([
    ['no run_attempt (a workflow provisioned before it)', { run_id: '900' }, '900'],
    ['an empty run_attempt', { run_id: '900', run_attempt: '' }, '900'],
    ['a null run_attempt', { run_id: '900', run_attempt: null }, '900'],
    ['neither run_id nor run_attempt', {}, null],
  ])('never looks for a repeat with %s, and records the report', async (_label, extra, runId) => {
    // Even with a row that would match: without an attempt nothing is asked.
    mocks.resultFindFirst.mockResolvedValue({ id: 'result-1' });

    expect(await run(own(extra))).toMatchObject({ ok: true, passedTests: 1 });
    expect(await run(own(extra))).toMatchObject({ ok: true, passedTests: 1 });

    expect(mocks.resultFindFirst).not.toHaveBeenCalled();
    expect(mocks.recordResult).toHaveBeenCalledTimes(2);
    expect(mocks.recordResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ runId, runAttempt: null })
    );
  });

  it('never looks for a repeat without a run_id, and records the attempt it was given', async () => {
    mocks.resultFindFirst.mockResolvedValue({ id: 'result-1' });

    expect(await run(own({ run_attempt: '3' }))).toMatchObject({ ok: true });

    expect(mocks.resultFindFirst).not.toHaveBeenCalled();
    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId: null, runAttempt: '3' })
    );
  });

  it('stores a numeric run_id (and attempt) as strings, and looks the repeat up by them', async () => {
    const out = await run(own({ run_id: 1234567890123, run_attempt: 2 }));

    expect(out).toMatchObject({ ok: true });
    expect(mocks.resultFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        git_repo_id: 'repo-1',
        commit_sha: 'abc1234',
        run_id: '1234567890123',
        run_attempt: '2',
      },
      select: { id: true },
    });
    const [recorded] = mocks.recordResult.mock.calls[0] as [
      { runId: unknown; runAttempt: unknown },
    ];
    expect(recorded.runId).toBe('1234567890123');
    expect(recorded.runAttempt).toBe('2');
  });
});

describe("ingest_autograde_result: a repo's report budget", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-01T12:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts the reports recorded for that repo in the last 60 seconds', async () => {
    await run(own({ run_id: '900', run_attempt: '1' }));

    expect(mocks.resultCount).toHaveBeenCalledExactlyOnceWith({
      where: {
        git_repo_id: 'repo-1',
        reported_at: { gt: new Date('2026-09-01T11:59:00.000Z') },
      },
    });
  });

  it('records the report that finds 19 in the window', async () => {
    mocks.resultCount.mockResolvedValue(19);

    expect(await run(own({ run_id: '900', run_attempt: '1' }))).toEqual({
      ok: true,
      totalTests: 1,
      passedTests: 1,
    });
    expect(mocks.recordResult).toHaveBeenCalledTimes(1);
  });

  it.each([20, 21, 500])('drops the report that finds %i in the window', async recent => {
    mocks.resultCount.mockResolvedValue(recent);

    expect(await run(own({ run_id: '900', run_attempt: '1' }))).toEqual({
      ok: false,
      reason: 'rate_limited',
    });
    expect(mocks.recordResult).not.toHaveBeenCalled();
  });

  it('holds a workflow that sends no run_attempt to the same budget', async () => {
    mocks.resultCount.mockResolvedValue(20);

    expect(await run(own())).toEqual({ ok: false, reason: 'rate_limited' });
    expect(mocks.recordResult).not.toHaveBeenCalled();
  });

  it('answers a repeat as a repeat even when the repo is over its budget', async () => {
    mocks.resultFindFirst.mockResolvedValue({ id: 'result-1' });
    mocks.resultCount.mockResolvedValue(20);

    expect(await run(own({ run_id: '900', run_attempt: '1' }))).toEqual({
      ok: true,
      repeat: true,
    });
  });

  it('does not count, or look for a repeat, for a repo Classmoji does not know', async () => {
    mocks.gitRepoFindFirst.mockResolvedValue(null);

    expect(await run(own({ run_id: '900', run_attempt: '1' }))).toEqual({
      ok: false,
      reason: 'repo_not_found',
    });
    expect(mocks.resultFindFirst).not.toHaveBeenCalled();
    expect(mocks.resultCount).not.toHaveBeenCalled();
    expect(mocks.recordResult).not.toHaveBeenCalled();
  });
});

describe("ingest_autograde_result: a report that is not shaped like a workflow's", () => {
  it.each([
    ['a sha that is not a commit id', { sha: '../../settings' }],
    ['a sha longer than any commit id', { sha: 'a'.repeat(65) }],
    ['a run_id that is not a number', { run_id: '1/../../x' }],
    ['a run_attempt that is not a number', { run_id: '900', run_attempt: 'again' }],
    ['a run_id that is an object', { run_id: { length: 1e9 } }],
    ['results as an array', { results: [] }],
    ['a result that is not a string', { results: { t: { name: 't', result: { length: 1e9 } } } }],
    ['a name that is not a string', { results: { t: { name: { a: 1 }, result: pass } } }],
    [
      'more results than any assignment has',
      { results: Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`t${i}`, {}])) },
    ],
  ])('refuses %s, and writes nothing', async (_label, extra) => {
    expect(await run(own(extra))).toEqual({ ok: false, reason: 'malformed_report' });
    expect(mocks.recordResult).not.toHaveBeenCalled();
  });

  it('stores a long grader name cut to 200 characters', async () => {
    await run(own({ results: { t: { name: 'n'.repeat(5000), result: pass } } }));
    const stored = mocks.recordResult.mock.calls[0][0].details.t.name as string;
    expect(stored).toHaveLength(200);
  });
});

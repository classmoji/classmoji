/**
 * Who the ingest task believes: a result is recorded only with the repo's own
 * token. A random token (`cmag_…`) names its repo by its stored hash, whatever
 * the report says; the older HMAC token names the classroom and repo path it
 * was made from, and stops working once the repo has a random one. The old
 * per-classroom token (Github workflows provisioned before per-repo tokens) is
 * accepted only while AUTOGRADE_LEGACY_TOKENS_UNTIL is in the future, since
 * anyone who read it could report for every repo in the class.
 *
 * `ClassmojiService.autogradeReport` (who reports, and saving) runs for real
 * over a faked database; only the write of the result row is a mock.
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
  gitRepoFindUnique: vi.fn(),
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
    gitRepo: { findFirst: mocks.gitRepoFindFirst, findUnique: mocks.gitRepoFindUnique },
    repository: { findMany: mocks.repositoryFindMany },
    autogradingResult: { findFirst: mocks.resultFindFirst, count: mocks.resultCount },
  }),
}));
vi.mock('../../../../services/src/classmoji/autogradingResult.service.ts', () => ({
  recordResult: mocks.recordResult,
}));
vi.mock('@classmoji/services', async () => {
  const tokens = await vi.importActual<Record<string, unknown>>(
    '../../../../services/src/autograding/callbackToken.ts'
  );
  const autogradeReport = await vi.importActual<Record<string, unknown>>(
    '../../../../services/src/classmoji/autogradeReport.service.ts'
  );
  return {
    ClassmojiService: { autogradeReport },
    getGitProvider: vi.fn(),
    generateClassroomWorkflow: vi.fn(),
    generateGitlabCi: vi.fn(),
    ...tokens,
  };
});

const { ingestAutogradeResultTask } = await import('../autograde.ts');
const {
  signAutogradeRepoToken,
  signAutogradeCallbackToken,
  mintAutogradeReportToken,
  hashAutogradeReportToken,
} = await import('../../../../services/src/autograding/callbackToken.ts');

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
  // The repo has no random token yet: its HMAC token still speaks for it.
  mocks.gitRepoFindFirst.mockResolvedValue({ id: 'repo-1', autograde_token_hash: null });
  mocks.gitRepoFindUnique.mockResolvedValue(null);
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
    // The repo is the one the token was made for: its name, in that classroom.
    expect(mocks.gitRepoFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: { name: 'hw1-a', classroom: { slug: 'c1' } },
      select: { id: true, autograde_token_hash: true },
    });
    // No classroom is read: the legacy token is not even considered.
    expect(mocks.classroomFindUnique).not.toHaveBeenCalled();
  });

  it("refuses the repo's HMAC token once the repo has a random one", async () => {
    mocks.gitRepoFindFirst.mockResolvedValue({
      id: 'repo-1',
      autograde_token_hash: 'a'.repeat(64),
    });

    const out = await run(payload('org/hw1-a', signAutogradeRepoToken('c1', 'org/hw1-a')));

    expect(out).toEqual({ ok: false, reason: 'invalid_token' });
    expect(mocks.recordResult).not.toHaveBeenCalled();
    expect(mocks.resultFindFirst).not.toHaveBeenCalled();
    expect(mocks.resultCount).not.toHaveBeenCalled();
  });

  it('records a result carrying a random token for the repo that token belongs to, whatever the report names', async () => {
    const { token, hash } = mintAutogradeReportToken();
    mocks.gitRepoFindUnique.mockImplementation(
      async ({ where }: { where: { autograde_token_hash: string } }) =>
        where.autograde_token_hash === hash ? { id: 'repo-9' } : null
    );

    // The body claims a classmate's repo in another classroom.
    const out = await run(
      payload('other-org/hw1-b', token, { classroomSlug: 'c2', run_id: '900', run_attempt: '1' })
    );

    expect(out).toEqual({ ok: true, totalTests: 1, passedTests: 1 });
    expect(mocks.gitRepoFindUnique).toHaveBeenCalledExactlyOnceWith({
      where: { autograde_token_hash: hashAutogradeReportToken(token) },
      select: { id: true },
    });
    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ gitRepoId: 'repo-9' })
    );
    // Neither the named repo nor the named classroom is looked up.
    expect(mocks.gitRepoFindFirst).not.toHaveBeenCalled();
    expect(mocks.classroomFindUnique).not.toHaveBeenCalled();
    // The token itself is never part of a query: only its hash.
    expect(JSON.stringify(mocks.gitRepoFindUnique.mock.calls)).not.toContain(token);
  });

  it('records a random-token report that names no classroom and no repo at all', async () => {
    const { token } = mintAutogradeReportToken();
    mocks.gitRepoFindUnique.mockResolvedValue({ id: 'repo-9' });

    const out = await run({ sha: 'abc1234', token, results: { t: { name: 't', result: pass } } });

    expect(out).toMatchObject({ ok: true, passedTests: 1 });
    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ gitRepoId: 'repo-9' })
    );
  });

  it('refuses a random token no repo holds, even for a real repo while the legacy window is open', async () => {
    process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL = new Date(Date.now() + 86_400_000).toISOString();

    const out = await run(payload('org/hw1-a', mintAutogradeReportToken().token));

    expect(out).toEqual({ ok: false, reason: 'invalid_token' });
    expect(mocks.recordResult).not.toHaveBeenCalled();
    // The repo the report names is never read on the strength of that token.
    expect(mocks.gitRepoFindFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['no token', undefined],
    ['an empty token', ''],
    ['a token that is an object', { length: 64 }],
    ['a token that is an array', ['cmag_x']],
    ['a token that is a number', 42],
  ])('refuses %s without throwing, legacy window open or not', async (_label, token) => {
    const report = { ...own(), token };
    expect(await run(report)).toEqual({ ok: false, reason: 'invalid_token' });
    process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL = new Date(Date.now() + 86_400_000).toISOString();
    expect(await run(report)).toEqual({ ok: false, reason: 'invalid_token' });
    expect(mocks.recordResult).not.toHaveBeenCalled();
    expect(mocks.gitRepoFindFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['a classroom slug that is an object', { classroomSlug: { slug: 'c1' } }],
    ['no classroom slug', { classroomSlug: undefined }],
    ['a repo that is an array', { repo: ['org/hw1-a'] }],
    ['no repo', { repo: undefined }],
  ])("refuses the repo's HMAC token with %s, without throwing", async (_label, extra) => {
    expect(await run(own(extra))).toEqual({ ok: false, reason: 'invalid_token' });
    expect(mocks.recordResult).not.toHaveBeenCalled();
    expect(mocks.gitRepoFindFirst).not.toHaveBeenCalled();
  });

  it('refuses the old class token with a classroom slug that is not a string, reading no classroom', async () => {
    process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL = new Date(Date.now() + 86_400_000).toISOString();

    const out = await run(
      payload('org/hw1-b', signAutogradeCallbackToken('c1'), { classroomSlug: ['c1'] })
    );

    expect(out).toEqual({ ok: false, reason: 'invalid_token' });
    expect(mocks.classroomFindUnique).not.toHaveBeenCalled();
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
    expect(mocks.classroomFindUnique).toHaveBeenCalledWith({
      where: { slug: 'c1' },
      select: { id: true, git_organization: { select: { provider: true } } },
    });
    // That token names no repo: the report does, within the classroom.
    expect(mocks.gitRepoFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: { name: 'hw1-b', classroom_id: 'class-1' },
      select: { id: true, autograde_token_hash: true },
    });
    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ gitRepoId: 'repo-1' })
    );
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

  it('refuses the old class token for a repo that has a report token of its own, window open or not', async () => {
    process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL = new Date(Date.now() + 86_400_000).toISOString();
    // Its workflow was rewritten: the stored hash is of the token that file holds.
    mocks.gitRepoFindFirst.mockResolvedValue({
      id: 'repo-1',
      autograde_token_hash: hashAutogradeReportToken(mintAutogradeReportToken().token),
    });

    expect(await run(payload('org/hw1-b', signAutogradeCallbackToken('c1')))).toEqual({
      ok: false,
      reason: 'invalid_token',
    });
    expect(mocks.recordResult).not.toHaveBeenCalled();
    // Refused before the repeat check and the budget are read.
    expect(mocks.resultFindFirst).not.toHaveBeenCalled();
    expect(mocks.resultCount).not.toHaveBeenCalled();

    // A classmate's repo that still has none is accepted with the same token.
    mocks.gitRepoFindFirst.mockResolvedValue({ id: 'repo-2', autograde_token_hash: null });
    expect(await run(payload('org/hw1-c', signAutogradeCallbackToken('c1')))).toMatchObject({
      ok: true,
    });
    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ gitRepoId: 'repo-2' })
    );
  });

  it('refuses the old class token for a classroom that does not exist', async () => {
    process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL = new Date(Date.now() + 86_400_000).toISOString();
    mocks.classroomFindUnique.mockResolvedValue(null);

    expect(await run(payload('org/hw1-b', signAutogradeCallbackToken('c1')))).toEqual({
      ok: false,
      reason: 'invalid_token',
    });
  });

  it.each([
    ['a repo Classmoji does not know', 'org/hw1-zzz'],
    ['no repo', undefined],
    ['a repo that is not a string', { name: 'hw1-b' }],
  ])('answers the old class token naming %s with repo_not_found', async (_label, repo) => {
    process.env.AUTOGRADE_LEGACY_TOKENS_UNTIL = new Date(Date.now() + 86_400_000).toISOString();
    mocks.gitRepoFindFirst.mockResolvedValue(null);

    const out = await run({ ...payload('x', signAutogradeCallbackToken('c1')), repo });

    expect(out).toEqual({ ok: false, reason: 'repo_not_found' });
    expect(mocks.resultFindFirst).not.toHaveBeenCalled();
    expect(mocks.resultCount).not.toHaveBeenCalled();
    expect(mocks.recordResult).not.toHaveBeenCalled();
  });

  it.each([
    ['no sha', { sha: undefined }],
    ['an empty sha', { sha: '' }],
    ['no results', { results: undefined }],
  ])('answers a rightly signed report with %s with missing_fields', async (_label, extra) => {
    expect(await run(own(extra))).toEqual({ ok: false, reason: 'missing_fields' });
    expect(mocks.recordResult).not.toHaveBeenCalled();
  });

  it('checks the token before the fields: a report with neither is an invalid token', async () => {
    expect(await run({ classroomSlug: 'c1', repo: 'org/hw1-a' })).toEqual({
      ok: false,
      reason: 'invalid_token',
    });
  });
});

describe('ingest_autograde_result: a report posted twice', () => {
  it('records the first report of a run attempt, with the run and its attempt', async () => {
    const out = await run(own({ run_id: '900', run_attempt: '1' }));

    expect(out).toEqual({ ok: true, totalTests: 1, passedTests: 1 });
    // Asked before the budget, and again by the save: always the same attempt.
    expect(mocks.resultFindFirst).toHaveBeenCalled();
    for (const [args] of mocks.resultFindFirst.mock.calls) {
      expect(args).toEqual({
        where: { git_repo_id: 'repo-1', commit_sha: 'abc1234', run_id: '900', run_attempt: '1' },
        select: { id: true },
      });
    }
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
    expect(mocks.resultFindFirst).toHaveBeenCalled();
    for (const [args] of mocks.resultFindFirst.mock.calls) {
      expect(args).toEqual({
        where: {
          git_repo_id: 'repo-1',
          commit_sha: 'abc1234',
          run_id: '1234567890123',
          run_attempt: '2',
        },
        select: { id: true },
      });
    }
    const [recorded] = mocks.recordResult.mock.calls[0] as [
      { runId: unknown; runAttempt: unknown },
    ];
    expect(recorded.runId).toBe('1234567890123');
    expect(recorded.runAttempt).toBe('2');
  });

  it('answers a repeat when two deliveries of one attempt race past the check (the unique index kept the first)', async () => {
    mocks.recordResult.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));

    expect(await run(own({ run_id: '900', run_attempt: '1' }))).toEqual({
      ok: true,
      repeat: true,
    });
  });

  it('fails the run on any other error of the write, so it is tried again', async () => {
    mocks.recordResult.mockRejectedValue(Object.assign(new Error('down'), { code: 'P1001' }));

    await expect(run(own({ run_id: '900', run_attempt: '1' }))).rejects.toThrow('down');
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

    // A rightly signed HMAC token speaks for no repo when there is no row.
    expect(await run(own({ run_id: '900', run_attempt: '1' }))).toEqual({
      ok: false,
      reason: 'invalid_token',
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

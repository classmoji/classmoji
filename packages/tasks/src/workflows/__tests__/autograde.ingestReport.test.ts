/**
 * `ingest_autograde_report` saves a report the web app accepted and stored
 * (`POST /api/autograde`, an `inbound_events` row of source `autograde`).
 *
 * The run's payload is only the row's id: the repo is the row's `scope_id`
 * (the web app resolved it from the report token) and the report is the row's
 * payload, so nothing a caller of the task could choose decides whose result
 * is written. The web app already held the repo to its budget, so none is
 * counted here.
 *
 * `ClassmojiService.autogradeReport.saveReport` runs for real over a faked
 * database; only the write of the result row is a mock.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  recordResult: vi.fn(),
  gitRepoFindUnique: vi.fn(),
  gitRepoFindFirst: vi.fn(),
  resultFindFirst: vi.fn(),
  resultCount: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: { info: vi.fn(), warn: (...a: unknown[]) => mocks.warn(...a), error: vi.fn() },
  auth: { createTriggerPublicToken: vi.fn() },
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitRepo: { findUnique: mocks.gitRepoFindUnique, findFirst: mocks.gitRepoFindFirst },
    autogradingResult: { findFirst: mocks.resultFindFirst, count: mocks.resultCount },
  }),
}));
vi.mock('../../../../services/src/classmoji/autogradingResult.service.ts', () => ({
  recordResult: mocks.recordResult,
}));
vi.mock('@classmoji/services', async () => {
  const autogradeReport = await vi.importActual<Record<string, unknown>>(
    '../../../../services/src/classmoji/autogradeReport.service.ts'
  );
  return {
    ClassmojiService: {
      autogradeReport,
      inboundEvent: { findById: (...a: unknown[]) => mocks.findById(...a) },
    },
    getGitProvider: vi.fn(),
    generateClassroomWorkflow: vi.fn(),
    generateGitlabCi: vi.fn(),
    mintAutogradeReportToken: vi.fn(),
    verifyAutogradeCallbackToken: vi.fn(),
  };
});

const { ingestAutogradeReportTask } = await import('../autograde.ts');

const run = (payload: Record<string, unknown>) =>
  (ingestAutogradeReportTask as unknown as { run: (p: unknown) => Promise<unknown> }).run(payload);

const pass = Buffer.from('{"status":"pass"}').toString('base64');
const fail = Buffer.from('{"status":"fail"}').toString('base64');
/** What the web app stores of a report: nothing about who pushed. */
const REPORT = {
  sha: 'abc1234',
  run_id: '900',
  run_attempt: '1',
  results: { t1: { name: 'adds', result: pass }, t2: { name: 'subtracts', result: fail } },
};
const stored = (payload: unknown = REPORT, extra: Record<string, unknown> = {}) => ({
  id: 'event-1',
  source: 'autograde',
  scope_id: 'repo-1',
  dedup_key: 'abc1234:900:1',
  event: null,
  payload,
  received_at: new Date('2026-12-24T10:00:00.000Z'),
  dispatched_at: null,
  ...extra,
});

const nothingWritten = () => {
  expect(mocks.recordResult).not.toHaveBeenCalled();
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.findById.mockResolvedValue(stored());
  mocks.gitRepoFindUnique.mockResolvedValue({ id: 'repo-1' });
  mocks.resultFindFirst.mockResolvedValue(null);
});

describe('ingest_autograde_report', () => {
  it('is declared under the id the web app and the dispatcher start', () => {
    expect((ingestAutogradeReportTask as unknown as { id: string }).id).toBe(
      'ingest_autograde_report'
    );
  });

  it('saves the stored report as one result of the repo the web app resolved', async () => {
    await expect(run({ eventId: 'event-1' })).resolves.toEqual({
      ok: true,
      totalTests: 2,
      passedTests: 1,
    });

    expect(mocks.findById).toHaveBeenCalledExactlyOnceWith('event-1');
    expect(mocks.gitRepoFindUnique).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo-1' },
      select: { id: true },
    });
    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith({
      gitRepoId: 'repo-1',
      commitSha: 'abc1234',
      runId: '900',
      runAttempt: '1',
      // One failing grader fails the run.
      conclusion: 'failure',
      totalTests: 2,
      passedTests: 1,
      details: {
        t1: { name: 'adds', outcome: 'success' },
        t2: { name: 'subtracts', outcome: 'failure' },
      },
    });
  });

  it('saves a report stored while the web app still kept who pushed, the same way', async () => {
    mocks.findById.mockResolvedValue(stored({ ...REPORT, actor: 'ada' }));

    await expect(run({ eventId: 'event-1' })).resolves.toEqual({
      ok: true,
      totalTests: 2,
      passedTests: 1,
    });
    expect(JSON.stringify(mocks.recordResult.mock.calls)).not.toContain('ada');
  });

  it('reads the repo and the report from the row: nothing else in the run’s payload is used', async () => {
    await run({
      eventId: 'event-1',
      // A caller that could start the task still cannot choose any of these.
      gitRepoId: 'repo-of-a-classmate',
      scope_id: 'repo-of-a-classmate',
      repo: 'org/hw1-classmate',
      classroomSlug: 'c2',
      token: 'cmag_anything',
      sha: 'fffffff',
      results: {},
    });

    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ gitRepoId: 'repo-1', commitSha: 'abc1234', totalTests: 2 })
    );
    // No token is checked here and no repo is looked up by name.
    expect(mocks.gitRepoFindFirst).not.toHaveBeenCalled();
  });

  it('holds the repo to no budget of its own: the web app counted before storing', async () => {
    await run({ eventId: 'event-1' });

    expect(mocks.resultCount).not.toHaveBeenCalled();
  });

  it('answers not_found for an id with no row', async () => {
    mocks.findById.mockResolvedValue(null);

    await expect(run({ eventId: 'gone' })).resolves.toEqual({ ok: false, reason: 'not_found' });

    expect(mocks.gitRepoFindUnique).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(expect.any(String), { eventId: 'gone' });
    nothingWritten();
  });

  it.each([['gitlab'], ['AUTOGRADE'], ['']])(
    'answers not_found for a row whose source is %j: a Gitlab delivery is no report',
    async source => {
      // Shaped like a report, with a scope that would be read as a repo id.
      mocks.findById.mockResolvedValue(stored(REPORT, { source, scope_id: 'inst-school' }));

      await expect(run({ eventId: 'event-1' })).resolves.toEqual({
        ok: false,
        reason: 'not_found',
      });

      expect(mocks.gitRepoFindUnique).not.toHaveBeenCalled();
      nothingWritten();
    }
  );

  it.each([
    ['a null payload', null],
    ['a payload that is a string', 'report'],
    ['no sha', { ...REPORT, sha: undefined }],
    ['a sha that is not a commit id', { ...REPORT, sha: '../../settings' }],
    ['a run_id that is not a number', { ...REPORT, run_id: '1/../../x' }],
    ['a run_attempt that is not a number', { ...REPORT, run_attempt: 'again' }],
    ['a run_id that is an object', { ...REPORT, run_id: { length: 1e9 } }],
    ['no results', { ...REPORT, results: undefined }],
    ['results as an array', { ...REPORT, results: [] }],
    ['a result that is not a string', { ...REPORT, results: { t: { result: { length: 1e9 } } } }],
  ])(
    'answers malformed_report for a stored row with %s, and writes nothing',
    async (_l, payload) => {
      mocks.findById.mockResolvedValue(stored(payload));

      await expect(run({ eventId: 'event-1' })).resolves.toEqual({
        ok: false,
        reason: 'malformed_report',
      });

      expect(mocks.gitRepoFindUnique).not.toHaveBeenCalled();
      nothingWritten();
    }
  );

  it('answers repo_not_found when the repo was deleted after the report was accepted', async () => {
    mocks.gitRepoFindUnique.mockResolvedValue(null);

    await expect(run({ eventId: 'event-1' })).resolves.toEqual({
      ok: false,
      reason: 'repo_not_found',
    });

    expect(mocks.resultFindFirst).not.toHaveBeenCalled();
    nothingWritten();
  });

  it('answers a repeat, and writes nothing, when that attempt of the run is already on record', async () => {
    mocks.resultFindFirst.mockResolvedValue({ id: 'result-1' });

    await expect(run({ eventId: 'event-1' })).resolves.toEqual({ ok: true, repeat: true });

    expect(mocks.resultFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: { git_repo_id: 'repo-1', commit_sha: 'abc1234', run_id: '900', run_attempt: '1' },
      select: { id: true },
    });
    nothingWritten();
  });

  it('answers a repeat when two runs of one report race past the check (the unique index kept the first)', async () => {
    mocks.recordResult.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));

    await expect(run({ eventId: 'event-1' })).resolves.toEqual({ ok: true, repeat: true });
  });

  it('fails the run on any other error of the write, so it is tried again', async () => {
    mocks.recordResult.mockRejectedValue(Object.assign(new Error('down'), { code: 'P1001' }));

    await expect(run({ eventId: 'event-1' })).rejects.toThrow('down');
  });

  it.each([
    ['no run id or attempt (a workflow from before they were sent)', null, null],
    ['a run id and no attempt', '900', null],
  ])('saves a report with %s without looking for a repeat', async (_label, runId, runAttempt) => {
    mocks.findById.mockResolvedValue(stored({ ...REPORT, run_id: runId, run_attempt: runAttempt }));
    mocks.resultFindFirst.mockResolvedValue({ id: 'result-1' });

    await expect(run({ eventId: 'event-1' })).resolves.toMatchObject({ ok: true, totalTests: 2 });

    expect(mocks.resultFindFirst).not.toHaveBeenCalled();
    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId, runAttempt })
    );
  });

  it('saves a report with no graders as a failure with zero tests', async () => {
    mocks.findById.mockResolvedValue(stored({ ...REPORT, results: {} }));

    await expect(run({ eventId: 'event-1' })).resolves.toEqual({
      ok: true,
      totalTests: 0,
      passedTests: 0,
    });
    expect(mocks.recordResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ conclusion: 'failure', details: {} })
    );
  });
});

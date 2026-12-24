import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReportContext } from '@classmoji/utils/error-report';

/**
 * POST /api/autograde takes reports from student repositories' CI. The gate is
 * the repo's own callback token (real verification here, with a test secret);
 * the ingest task is mocked. Most of this is about what the route refuses, and
 * that it refuses before starting anything.
 */

const trigger = vi.fn();
vi.mock('@classmoji/tasks', () => ({
  default: { ingestAutogradeResultTask: { trigger: (...a: unknown[]) => trigger(...a) } },
}));

const { setErrorReporter } = await import('@classmoji/utils/error-report');
const { signAutogradeRepoToken, signAutogradeCallbackToken } =
  await import('@classmoji/services/autograde-token');
const { action, loader, resetAutogradeBudgets, MAX_BODY_BYTES, MAX_PER_WINDOW } =
  await import('../route.ts');

const SECRET = 'test-callback-secret';
// Set here too: the tables below sign tokens while the file is collected.
process.env.AUTOGRADE_CALLBACK_SECRET = SECRET;
const SLUG = 'cs10';
const REPO = 'cs10-org/hw1-alice';

type Args = Parameters<typeof action>[0];
const call = (request: Request) => action({ request } as unknown as Args) as Promise<Response>;

const post = (body: unknown, headers: Record<string, string> = {}) =>
  call(
    new Request('http://localhost/api/autograde', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );

const report = (over: Record<string, unknown> = {}) => ({
  payload: {
    classroomSlug: SLUG,
    repo: REPO,
    sha: 'abc1234',
    run_id: '77',
    run_attempt: '1',
    actor: 'alice',
    token: signAutogradeRepoToken(SLUG, REPO),
    results: { t1: { name: 'adds', result: 'x' } },
    ...over,
  },
});

/** A body sent in chunks with no Content-Length, `bytes` long in total. */
const chunked = (bytes: number, chunk = 16 * 1024) => {
  let sent = 0;
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (sent >= bytes) return controller.close();
      const size = Math.min(chunk, bytes - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x20));
    },
  });
  const request = new Request('http://localhost/api/autograde', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: stream,
    duplex: 'half',
  } as RequestInit);
  return { request, sent: () => sent, pulls: () => pulls };
};

const capture = vi.fn<(error: unknown, context: ReportContext) => void>();

describe('POST /api/autograde', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAutogradeBudgets();
    process.env.AUTOGRADE_CALLBACK_SECRET = SECRET;
    setErrorReporter({ capture, flush: async () => true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setErrorReporter(null);
  });

  it('accepts a report for the repo its token names and starts the ingest task', async () => {
    const response = await post(report());
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    expect(trigger).toHaveBeenCalledOnce();
    expect(trigger.mock.calls[0][0]).toEqual({
      classroomSlug: SLUG,
      repo: REPO,
      sha: 'abc1234',
      run_id: '77',
      run_attempt: '1',
      actor: 'alice',
      token: signAutogradeRepoToken(SLUG, REPO),
      results: { t1: { name: 'adds', result: 'x' } },
    });
    // The same attempt of a run starts one ingest run, however often it posts.
    expect(trigger.mock.calls[0][1]).toEqual({
      idempotencyKey: `autograde:${REPO}:abc1234:77:1`,
      idempotencyKeyTTL: '1h',
    });
  });

  it('needs no Origin header, and ignores one: the caller is a CI job', async () => {
    const bare = await call(
      new Request('http://localhost/api/autograde', {
        method: 'POST',
        body: JSON.stringify(report()),
      })
    );
    expect(bare.status).toBe(202);
    expect((await post(report(), { Origin: 'https://ci.example.test' })).status).toBe(202);
    expect(trigger).toHaveBeenCalledTimes(2);
  });

  it('takes a report from a workflow that sends no run attempt', async () => {
    expect((await post(report({ run_attempt: undefined, run_id: 77 }))).status).toBe(202);
    expect(trigger.mock.calls[0][0]).toMatchObject({ run_id: '77', run_attempt: undefined });
    // No attempt to tell repeats by, so no key.
    expect(trigger.mock.calls[0][1]).toBeUndefined();
  });

  it.each([
    ['a wrong token', 'f'.repeat(64)],
    ["another repo's token", signAutogradeRepoToken(SLUG, 'cs10-org/hw1-bob')],
    ["another classroom's token", signAutogradeRepoToken('cs11', REPO)],
    ['the old class-wide token', signAutogradeCallbackToken(SLUG)],
    ['no token', undefined],
    ['a token that is not a string', 12345],
  ])('refuses %s with 401 and starts nothing', async (_label, token) => {
    const response = await post(report({ token }));
    expect(response.status).toBe(401);
    expect(trigger).not.toHaveBeenCalled();
  });

  it.each([
    ['no classroom', { classroomSlug: undefined }],
    ['no repo', { repo: '' }],
    ['no sha', { sha: undefined }],
    ['no results', { results: undefined }],
    ['results as a list', { results: [] }],
    ['a repo that is not a string', { repo: { x: 1 } }],
    ['a sha that is not a commit id', { sha: '../../settings' }],
    ['a run id that is not a number', { run_id: '1/../../x' }],
    ['a run attempt that is not a number', { run_attempt: 'again' }],
    ['a result that is not a string', { results: { t: { name: 't', result: { length: 1e9 } } } }],
    ['a grader name that is not a string', { results: { t: { name: { a: 1 } } } }],
    [
      'more results than any assignment has',
      { results: Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`t${i}`, {}])) },
    ],
  ])('refuses a report with %s with 400', async (_label, over) => {
    expect((await post(report(over))).status).toBe(400);
    expect(trigger).not.toHaveBeenCalled();
  });

  it.each([
    ['not json', '{'],
    ['null', 'null'],
    ['a list', '[]'],
    ['empty', ''],
  ])('refuses a body that is %s with 400', async (_label, body) => {
    expect((await post(body)).status).toBe(400);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('refuses a declared length over the cap without reading the body', async () => {
    const response = await call(
      new Request('http://localhost/api/autograde', {
        method: 'POST',
        headers: { 'Content-Length': String(MAX_BODY_BYTES + 1) },
        body: JSON.stringify(report()),
      })
    );
    expect(response.status).toBe(413);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('stops reading an oversized chunked body at the cap', async () => {
    const big = chunked(8 * 1024 * 1024);
    const response = await call(big.request);
    expect(response.status).toBe(413);
    // It stopped near the cap, not after all 8 MB.
    expect(big.sent()).toBeLessThanOrEqual(MAX_BODY_BYTES + 64 * 1024);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('reads a chunked body under the cap', async () => {
    const text = JSON.stringify(report());
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    });
    const response = await call(
      new Request('http://localhost/api/autograde', {
        method: 'POST',
        body: stream,
        duplex: 'half',
      } as RequestInit)
    );
    expect(response.status).toBe(202);
  });

  it('answers 429 once a repo has spent its minute, and lets it back in after', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    for (let i = 0; i < MAX_PER_WINDOW; i += 1) expect((await post(report())).status).toBe(202);
    const refused = await post(report());
    expect(refused.status).toBe(429);
    expect(refused.headers.get('Retry-After')).toBe('60');
    // The same repo spelled in another case shares the budget.
    expect(
      (await post(report({ repo: REPO.toUpperCase(), token: signAutogradeRepoToken(SLUG, REPO) })))
        .status
    ).toBe(429);
    expect(trigger).toHaveBeenCalledTimes(MAX_PER_WINDOW);

    // Another repo has its own.
    const other = 'cs10-org/hw1-bob';
    expect(
      (await post(report({ repo: other, token: signAutogradeRepoToken(SLUG, other) }))).status
    ).toBe(202);

    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'));
    expect((await post(report())).status).toBe(202);
  });

  it('spends no budget on a report it refuses', async () => {
    for (let i = 0; i < MAX_PER_WINDOW + 5; i += 1) {
      expect((await post(report({ token: 'nope' }))).status).toBe(401);
    }
    expect((await post(report())).status).toBe(202);
  });

  it('answers 503 and reports it when the secret is missing, not 401', async () => {
    const body = report();
    delete process.env.AUTOGRADE_CALLBACK_SECRET;
    const response = await post(body);
    expect(response.status).toBe(503);
    expect(trigger).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledOnce();
    expect(capture.mock.calls[0][1]).toMatchObject({ surface: 'autograde.config' });
    expect(String(capture.mock.calls[0][0])).toContain('AUTOGRADE_CALLBACK_SECRET');
  });

  it('lets a failed trigger surface as an error, so CI retries', async () => {
    trigger.mockRejectedValueOnce(new Error('trigger down'));
    await expect(post(report())).rejects.toThrow('trigger down');
  });

  it('refuses other methods', async () => {
    expect((await loader()).status).toBe(405);
    const put = await call(
      new Request('http://localhost/api/autograde', { method: 'PUT', body: '{}' })
    );
    expect(put.status).toBe(405);
  });
});

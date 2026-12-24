import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReportContext } from '@classmoji/utils/error-report';

/**
 * POST /api/autograde takes reports from student repositories' CI. The route's
 * own part: cap and check the body, ask the service which repository the token
 * names, store the report once within that repository's budget (one call, with a
 * strict budget: the service counts and stores under a lock, and answers a
 * post that arrives while another is being stored as limited), and start the
 * ingest task. The service and the task are mocked (who a token names is
 * the service's own tests); the shape checks are the real ones. Most of this
 * is about what the route refuses, and that it refuses before storing or
 * starting anything.
 */

const mocks = vi.hoisted(() => ({
  trigger: vi.fn(),
  resolveReporter: vi.fn(),
  accept: vi.fn(),
  markDispatched: vi.fn(),
}));

vi.mock('@classmoji/tasks', () => ({
  default: {
    ingestAutogradeReportTask: { trigger: (...a: unknown[]) => mocks.trigger(...a) },
    inboundEventRunKey: (id: string) => `inbound-event:${id}`,
  },
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    autogradeReport: { resolveReporter: (...a: unknown[]) => mocks.resolveReporter(...a) },
    inboundEvent: {
      accept: (...a: unknown[]) => mocks.accept(...a),
      markDispatched: (...a: unknown[]) => mocks.markDispatched(...a),
    },
  },
}));

const { setErrorReporter } = await import('@classmoji/utils/error-report');
const { AUTOGRADE_REPORT_WINDOW_MS } = await import('@classmoji/services/autograde-report');
const { action, loader, MAX_BODY_BYTES, MAX_PER_WINDOW } = await import('../route.ts');

const SECRET = 'test-callback-secret';
const SLUG = 'cs10';
const REPO = 'cs10-org/hw1-alice';
const REPO_ID = 'git-repo-alice';
const EVENT_ID = 'event-1';
const TOKEN = `cmag_${'a'.repeat(43)}`;
const SHA = 'abc1234';
const RESULTS = { t1: { name: 'adds', result: 'x' } };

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
    sha: SHA,
    run_id: '77',
    run_attempt: '1',
    actor: 'alice',
    token: TOKEN,
    results: RESULTS,
    ...over,
  },
});

/** A body sent in chunks with no Content-Length, `bytes` long in total. */
const chunked = (bytes: number, chunk = 16 * 1024) => {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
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
  return { request, sent: () => sent };
};

const capture = vi.fn<(error: unknown, context: ReportContext) => void>();

/** Nothing was looked up, stored or started. */
const expectNothingStored = () => {
  expect(mocks.accept).not.toHaveBeenCalled();
  expect(mocks.trigger).not.toHaveBeenCalled();
  expect(mocks.markDispatched).not.toHaveBeenCalled();
};

describe('POST /api/autograde', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trigger.mockReset().mockResolvedValue({ id: 'run-1' });
    mocks.resolveReporter.mockReset().mockResolvedValue({ gitRepoId: REPO_ID });
    mocks.accept.mockReset().mockResolvedValue({ id: EVENT_ID, duplicate: false });
    mocks.markDispatched.mockReset().mockResolvedValue(undefined);
    process.env.AUTOGRADE_CALLBACK_SECRET = SECRET;
    setErrorReporter({ capture, flush: async () => true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setErrorReporter(null);
  });

  it('stores a report for the repo its token names and starts the ingest task', async () => {
    const response = await post(report());
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });

    expect(mocks.resolveReporter).toHaveBeenCalledExactlyOnceWith({
      token: TOKEN,
      classroomSlug: SLUG,
      repo: REPO,
    });
    expect(mocks.accept).toHaveBeenCalledExactlyOnceWith(
      {
        source: 'autograde',
        scopeId: REPO_ID,
        // The same attempt of a run is stored once, however often it posts.
        dedupKey: `${SHA}:77:1`,
        payload: { sha: SHA, run_id: '77', run_attempt: '1', results: RESULTS },
      },
      { max: MAX_PER_WINDOW, since: expect.any(Date), strict: true }
    );
    expect(mocks.trigger).toHaveBeenCalledExactlyOnceWith(
      { eventId: EVENT_ID },
      { idempotencyKey: `inbound-event:${EVENT_ID}`, idempotencyKeyTTL: '24h' }
    );
    expect(mocks.markDispatched).toHaveBeenCalledExactlyOnceWith(EVENT_ID);
    // Stored, then started, then marked.
    expect(mocks.accept.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.trigger.mock.invocationCallOrder[0]
    );
    expect(mocks.trigger.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.markDispatched.mock.invocationCallOrder[0]
    );
    expect(capture).not.toHaveBeenCalled();
  });

  it('keeps the token out of what it stores', async () => {
    await post(report());
    const stored = mocks.accept.mock.calls[0][0];
    expect(stored.payload).not.toHaveProperty('token');
    expect(JSON.stringify(stored)).not.toContain(TOKEN);
    // Nor the classroom and repo the body claims: the row's scope says which repo.
    expect(stored.payload).not.toHaveProperty('classroomSlug');
    expect(stored.payload).not.toHaveProperty('repo');
    // Nor who pushed: nothing reads it.
    expect(stored.payload).not.toHaveProperty('actor');
    expect(JSON.stringify(stored.payload)).not.toContain('alice');
    expect(JSON.stringify(mocks.trigger.mock.calls[0])).not.toContain(TOKEN);
  });

  it('files a report under the repo the token resolves to, whatever the body names', async () => {
    mocks.resolveReporter.mockResolvedValue({ gitRepoId: 'git-repo-of-the-token' });
    const response = await post(report({ classroomSlug: 'cs11', repo: 'cs11-org/hw9-mallory' }));
    expect(response.status).toBe(202);
    // The route decides nothing from the names: it hands them on with the token.
    expect(mocks.resolveReporter).toHaveBeenCalledExactlyOnceWith({
      token: TOKEN,
      classroomSlug: 'cs11',
      repo: 'cs11-org/hw9-mallory',
    });
    expect(mocks.accept.mock.calls[0][0]).toMatchObject({
      source: 'autograde',
      scopeId: 'git-repo-of-the-token',
    });
  });

  it('takes a random-token report that names no classroom or repo at all', async () => {
    const response = await post(report({ classroomSlug: undefined, repo: undefined }));
    expect(response.status).toBe(202);
    expect(mocks.resolveReporter).toHaveBeenCalledExactlyOnceWith({
      token: TOKEN,
      classroomSlug: undefined,
      repo: undefined,
    });
    expect(mocks.accept.mock.calls[0][0]).toMatchObject({ scopeId: REPO_ID });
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
    expect(mocks.trigger).toHaveBeenCalledTimes(2);
  });

  it('keys a report by its commit in lower case, and by run and attempt as numbers', async () => {
    await post(report({ sha: 'ABC1234', run_id: 77, run_attempt: 2 }));
    expect(mocks.accept.mock.calls[0][0]).toMatchObject({
      dedupKey: 'abc1234:77:2',
      payload: { sha: 'ABC1234', run_id: '77', run_attempt: '2' },
    });
  });

  it.each([
    ['no run attempt', { run_attempt: undefined, run_id: 77 }, { run_id: '77', run_attempt: null }],
    ['no run id', { run_id: undefined }, { run_id: null, run_attempt: '1' }],
    ['neither', { run_id: '', run_attempt: null }, { run_id: null, run_attempt: null }],
  ])(
    'stores every report of a workflow that sends %s: nothing tells two apart',
    async (_label, over, stored) => {
      expect((await post(report(over))).status).toBe(202);
      expect((await post(report(over))).status).toBe(202);
      const [first, second] = mocks.accept.mock.calls.map(([input]) => input);
      expect(first.payload).toMatchObject(stored);
      expect(first.dedupKey).toMatch(/^[0-9a-f-]{36}$/);
      expect(second.dedupKey).toMatch(/^[0-9a-f-]{36}$/);
      expect(second.dedupKey).not.toBe(first.dedupKey);
      expect(mocks.trigger).toHaveBeenCalledTimes(2);
    }
  );

  it('answers 202 to a second post of the same attempt and starts nothing', async () => {
    mocks.accept.mockResolvedValue({ id: EVENT_ID, duplicate: true });
    const response = await post(report());
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    expect(mocks.accept).toHaveBeenCalledOnce();
    expect(mocks.trigger).not.toHaveBeenCalled();
    expect(mocks.markDispatched).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it('still answers 202 when the task cannot be started, reports it, and leaves the row undispatched', async () => {
    const down = new Error('trigger down');
    mocks.trigger.mockRejectedValueOnce(down);
    const response = await post(report());
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    expect(mocks.accept).toHaveBeenCalledOnce();
    expect(mocks.markDispatched).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledOnce();
    expect(capture.mock.calls[0][0]).toBe(down);
    expect(capture.mock.calls[0][1]).toMatchObject({
      surface: 'autograde.dispatch',
      tags: { inbound_event_id: EVENT_ID },
    });
  });

  it('still answers 202, and reports it, when the started row cannot be marked', async () => {
    mocks.markDispatched.mockRejectedValueOnce(new Error('db down'));
    const response = await post(report());
    expect(response.status).toBe(202);
    expect(mocks.trigger).toHaveBeenCalledOnce();
    expect(capture).toHaveBeenCalledOnce();
    expect(capture.mock.calls[0][1]).toMatchObject({ surface: 'autograde.dispatch' });
  });

  it.each([
    ['a wrong token', 'f'.repeat(64)],
    ['no token', undefined],
    ['a token that is not a string', 12345],
  ])('refuses %s with 401 and stores nothing', async (_label, token) => {
    mocks.resolveReporter.mockResolvedValue(null);
    const response = await post(report({ token }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid token' });
    // The token goes to the service as sent: the route does not judge it.
    expect(mocks.resolveReporter.mock.calls[0][0].token).toBe(token);
    expectNothingStored();
  });

  it.each([
    ['no payload', { payload: undefined }],
    ['a payload that is not an object', { payload: 'report' }],
  ])('refuses a body with %s with 400', async (_label, body) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'missing fields' });
    expect(mocks.resolveReporter).not.toHaveBeenCalled();
    expectNothingStored();
  });

  it.each([
    ['no sha', { sha: undefined }, 'missing fields'],
    ['no results', { results: undefined }, 'missing fields'],
    ['results as a list', { results: [] }, 'invalid fields'],
    ['a sha that is not a commit id', { sha: '../../settings' }, 'invalid fields'],
    ['a sha that is not a string', { sha: { $ne: null } }, 'invalid fields'],
    ['a run id that is not a number', { run_id: '1/../../x' }, 'invalid fields'],
    ['a run attempt that is not a number', { run_attempt: 'again' }, 'invalid fields'],
    [
      'a result that is not a string',
      { results: { t: { name: 't', result: { length: 1e9 } } } },
      'invalid fields',
    ],
    [
      'a grader name that is not a string',
      { results: { t: { name: { a: 1 } } } },
      'invalid fields',
    ],
    ['a grader that is not an object', { results: { t: 'passed' } }, 'invalid fields'],
    [
      'more results than any assignment has',
      { results: Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`t${i}`, {}])) },
      'invalid fields',
    ],
  ])(
    'refuses a report with %s with 400, before looking the token up',
    async (_label, over, error) => {
      const response = await post(report(over));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error });
      expect(mocks.resolveReporter).not.toHaveBeenCalled();
      expectNothingStored();
    }
  );

  it.each([
    ['not json', '{', 'invalid request body'],
    ['empty', '', 'invalid request body'],
    ['null', 'null', 'missing fields'],
    ['a list', '[]', 'missing fields'],
    ['a string', '"report"', 'missing fields'],
  ])('refuses a body that is %s with 400', async (_label, body, error) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(mocks.resolveReporter).not.toHaveBeenCalled();
    expectNothingStored();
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
    expect(mocks.resolveReporter).not.toHaveBeenCalled();
    expectNothingStored();
  });

  it('stops reading an oversized chunked body at the cap', async () => {
    const big = chunked(8 * 1024 * 1024);
    const response = await call(big.request);
    expect(response.status).toBe(413);
    // It stopped near the cap, not after all 8 MB.
    expect(big.sent()).toBeLessThanOrEqual(MAX_BODY_BYTES + 64 * 1024);
    expect(mocks.resolveReporter).not.toHaveBeenCalled();
    expectNothingStored();
  });

  it('caps a report at 256 KB', () => {
    expect(MAX_BODY_BYTES).toBe(256 * 1024);
  });

  it('reads a chunked body under the cap', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(report()));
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
    expect(mocks.accept).toHaveBeenCalledOnce();
  });

  it("answers 429 when the service finds the repo's budget spent, and starts nothing", async () => {
    mocks.accept.mockResolvedValue({ limited: true });
    const refused = await post(report());
    expect(refused.status).toBe(429);
    expect(refused.headers.get('Retry-After')).toBe('60');
    expect(refused.headers.get('Cache-Control')).toBe('no-store');
    expect(await refused.json()).toEqual({ error: 'too many reports; try again in a minute' });
    expect(mocks.accept).toHaveBeenCalledOnce();
    expect(mocks.trigger).not.toHaveBeenCalled();
    expect(mocks.markDispatched).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it("hands the service the repo's budget: 20 stored reports since a window ago, held strictly", async () => {
    vi.useFakeTimers();
    const now = new Date('2026-01-01T00:00:00Z');
    vi.setSystemTime(now);
    expect(MAX_PER_WINDOW).toBe(20);

    expect((await post(report())).status).toBe(202);
    // Counted and stored in one call, for the repo the token names.
    expect(mocks.accept).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ source: 'autograde', scopeId: REPO_ID }),
      { max: 20, since: new Date(now.getTime() - AUTOGRADE_REPORT_WINDOW_MS), strict: true }
    );
    // Strict: a burst of one repo's reports cannot pass 20.
    expect(mocks.accept.mock.calls[0][1].strict).toBe(true);
  });

  it("holds each repo to its own budget: one repo's refusal does not refuse another's", async () => {
    mocks.resolveReporter.mockImplementation(async ({ token }: { token: string }) => ({
      gitRepoId: token === TOKEN ? REPO_ID : 'git-repo-bob',
    }));
    mocks.accept.mockImplementation(async ({ scopeId }: { scopeId: string }) =>
      scopeId === REPO_ID ? { limited: true } : { id: EVENT_ID, duplicate: false }
    );
    expect((await post(report())).status).toBe(429);
    expect((await post(report({ token: `cmag_${'b'.repeat(43)}` }))).status).toBe(202);
    expect(mocks.accept.mock.calls.map(([input]) => input.scopeId)).toEqual([
      REPO_ID,
      'git-repo-bob',
    ]);
    expect(mocks.trigger).toHaveBeenCalledOnce();
  });

  it('answers 503 and reports it when the secret is missing, not 401', async () => {
    delete process.env.AUTOGRADE_CALLBACK_SECRET;
    const response = await post(report());
    expect(response.status).toBe(503);
    expect(mocks.resolveReporter).not.toHaveBeenCalled();
    expectNothingStored();
    expect(capture).toHaveBeenCalledOnce();
    expect(capture.mock.calls[0][1]).toMatchObject({ surface: 'autograde.config' });
    expect(String(capture.mock.calls[0][0])).toContain('AUTOGRADE_CALLBACK_SECRET');
  });

  it('answers no-store JSON', async () => {
    const response = await post(report());
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Content-Type')).toBe('application/json');
  });

  it('refuses other methods', async () => {
    expect((await loader()).status).toBe(405);
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const response = await call(
        new Request('http://localhost/api/autograde', {
          method,
          body: JSON.stringify(report()),
        })
      );
      expect(response.status).toBe(405);
    }
    expect(mocks.resolveReporter).not.toHaveBeenCalled();
    expectNothingStored();
  });
});

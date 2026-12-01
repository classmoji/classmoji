/**
 * A failed end-of-request disconnect, in the admin Worker with the real
 * `@sentry/cloudflare` (workers/app.ts). The disconnect runs after the
 * response, in a promise handed to `ctx.waitUntil`, where the runtime reports
 * the failure and flushes. This proves the report leaves the isolate when
 * only the `waitUntil` promises are awaited, against a slow ingest, and that
 * the response is untouched. (The SDK's own flush also waits for `waitUntil`
 * work today; the runtime's flush does not count on that.)
 *
 * Its own file: the SDK keeps one client per isolate.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { setErrorReporter } from '@classmoji/utils/error-report';

vi.mock('@classmoji/database', () => ({
  runWithPrisma: (_adapter: unknown, fn: () => Promise<unknown>) => fn(),
  prismaRequestReleaser: () => async () => {
    throw new Error('pool end failed');
  },
  waitUntil: () => {},
}));
vi.mock('@classmoji/database/pg-adapter', () => ({ PrismaPg: class {} }));

vi.mock('react-router', async importOriginal => {
  const actual = await importOriginal<typeof import('react-router')>();
  return {
    ...actual,
    createRequestHandler: () => async () => new Response('the page'),
  };
});

const sent: string[] = [];
const originalFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    // A slow ingest: only something that waits for it sees the envelope.
    await new Promise(resolve => setTimeout(resolve, 25));
    const body = init?.body;
    sent.push(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
    return new Response('{}');
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
  setErrorReporter(null);
});

type Fetch = (request: Request, env: object, ctx: unknown) => Promise<Response>;

it('sends a failed disconnect report under ctx.waitUntil, after an untouched response', async () => {
  const worker = (await import('../../workers/app.ts')).default as unknown as { fetch: Fetch };
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => void waits.push(promise),
    passThroughOnException() {},
    props: {},
  };
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await worker.fetch(
      new Request('https://admin.example.com/people'),
      {
        SENTRY_DSN: 'https://public@o0.ingest.sentry.io/0',
        SENTRY_ENVIRONMENT: 'staging',
        HYPERDRIVE: { connectionString: 'postgres://u:p@localhost:5432/db' },
      },
      ctx
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('the page');
    // Only what the runtime would wait for.
    for (let settled = 0; settled < waits.length;) {
      const batch = waits.slice(settled);
      settled = waits.length;
      await Promise.allSettled(batch);
    }
    // None of them rejects.
    await expect(Promise.all(waits)).resolves.toBeDefined();
  } finally {
    logged.mockRestore();
  }
  const events = sent
    .map(body => body.split('\n'))
    .filter(lines => lines[1]?.includes('"type":"event"'))
    .map(lines => JSON.parse(lines[2]) as { tags?: Record<string, unknown> });
  expect(events).toHaveLength(1);
  expect(events[0].tags).toMatchObject({
    app: 'admin',
    runtime_kind: 'worker',
    surface: 'workers.prisma_disconnect',
  });
});

/**
 * createWorkerHandler (../runtime.ts): the React Router handler run inside a
 * Prisma request scope with `{ env, ctx }` under `cloudflareContext`, given a
 * factory for the request's Hyperdrive adapter (called only at the request's
 * first database call: @classmoji/database's runWithPrisma, tested there),
 * and a clear 503 without a binding.
 */
import { RouterContextProvider } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setErrorReporter, type ReportContext } from '@classmoji/utils/error-report';

import { cloudflareContext, type CloudflareContext } from '../context.ts';

const db = vi.hoisted(() => ({
  runs: [] as unknown[],
  adapters: [] as { connectionString: string }[],
  waitUntils: [] as (((p: Promise<unknown>) => void) | undefined)[],
  /** What happened, in order: 'release' marks each request's disconnect. */
  events: [] as string[],
  releaseError: null as Error | null,
}));

vi.mock('@classmoji/database', () => ({
  runWithPrisma: vi.fn(
    async (
      adapter: unknown,
      fn: () => Promise<unknown>,
      options?: { waitUntil?: (p: Promise<unknown>) => void }
    ) => {
      db.runs.push(adapter);
      db.waitUntils.push(options?.waitUntil);
      return fn();
    }
  ),
  prismaRequestReleaser: vi.fn(() => async () => {
    db.events.push('release');
    if (db.releaseError) throw db.releaseError;
  }),
}));
vi.mock('@classmoji/database/pg-adapter', () => ({
  PrismaPg: class {
    connectionString: string;
    max?: number;
    constructor(options: { connectionString: string; max?: number }) {
      this.connectionString = options.connectionString;
      this.max = options.max;
      db.adapters.push(this);
    }
  },
}));

const { createWorkerHandler } = await import('../runtime.ts');

/** The platform's ctx: keeps every promise handed to waitUntil. */
const handed: Promise<unknown>[] = [];
const ctx = {
  waitUntil: vi.fn((promise: Promise<unknown>) => {
    handed.push(promise);
  }),
  passThroughOnException: vi.fn(),
};

/** Lets every promise handed to the platform's waitUntil, new ones included, settle. */
async function drain() {
  for (let i = 0; i < 50; i++) {
    await Promise.allSettled([...handed]);
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const env = { HYPERDRIVE: { connectionString: 'postgres://h/db' } };

beforeEach(() => {
  db.runs.length = 0;
  db.adapters.length = 0;
  db.waitUntils.length = 0;
  db.events.length = 0;
  db.releaseError = null;
  handed.length = 0;
  ctx.waitUntil.mockClear();
  ctx.passThroughOnException.mockClear();
});

describe('createWorkerHandler', () => {
  it('runs the request handler inside a Prisma run on the Hyperdrive connection', async () => {
    const env = { HYPERDRIVE: { connectionString: 'postgres://hyperdrive/db' }, NODE_ENV: 'x' };
    const requestHandler = vi.fn(async () => new Response('ok'));
    const handler = createWorkerHandler(requestHandler);
    const request = new Request('https://admin.example.com/health');

    const response = await handler.fetch(request, env, ctx);

    expect(await response.text()).toBe('ok');
    // The run gets a factory, not an adapter: nothing is built up front.
    expect(db.adapters).toHaveLength(0);
    expect(db.runs).toHaveLength(1);
    expect(typeof db.runs[0]).toBe('function');
    // A pool of five: Workers allow six outgoing connections at once per request.
    expect((db.runs[0] as () => unknown)()).toEqual({
      connectionString: 'postgres://hyperdrive/db',
      max: 5,
    });
    expect(db.adapters).toHaveLength(1);
    expect(requestHandler).toHaveBeenCalledTimes(1);
    const [received, loadContext] = requestHandler.mock.calls[0] as unknown as [
      Request,
      RouterContextProvider,
    ];
    expect(received).toBe(request);
    // React Router 8 refuses any load context that is not a provider.
    expect(loadContext).toBeInstanceOf(RouterContextProvider);
    const cf = loadContext.get(cloudflareContext);
    expect(cf?.env).toBe(env);
    // The request's ctx, its waitUntil tracked (see below), the rest its own.
    cf?.ctx.passThroughOnException();
    expect(ctx.passThroughOnException).toHaveBeenCalledOnce();
    const work = Promise.resolve();
    cf?.ctx.waitUntil(work);
    expect(ctx.waitUntil).toHaveBeenCalledWith(work);
  });

  it("gives the run the request's ctx.waitUntil", async () => {
    const handler = createWorkerHandler(async () => new Response('ok'));
    await handler.fetch(
      new Request('https://a/'),
      { HYPERDRIVE: { connectionString: 'pg://h' } },
      ctx
    );
    const work = Promise.resolve();
    db.waitUntils[0]?.(work);
    expect(ctx.waitUntil).toHaveBeenCalledWith(work);
  });

  it('builds no adapter for a request whose run never asks for one', async () => {
    const handler = createWorkerHandler(async () => new Response('Not Found', { status: 404 }));
    const env = { HYPERDRIVE: { connectionString: 'postgres://h/db' } };
    await handler.fetch(new Request('https://a/junk'), env, ctx);
    await handler.fetch(new Request('https://a/health'), env, ctx);
    expect(db.runs).toHaveLength(2);
    expect(db.adapters).toHaveLength(0);
  });

  it("gives every request its own factory, each making that request's adapter", async () => {
    const handler = createWorkerHandler(async () => new Response('ok'));
    const env = { HYPERDRIVE: { connectionString: 'postgres://h/db' } };
    await handler.fetch(new Request('https://a/'), env, ctx);
    await handler.fetch(new Request('https://a/'), env, ctx);
    expect(db.runs).toHaveLength(2);
    expect(db.runs[0]).not.toBe(db.runs[1]);
    const [first, second] = db.runs.map(run => (run as () => unknown)());
    expect(first).not.toBe(second);
    expect(db.adapters).toHaveLength(2);
  });

  it('answers 503 without a Hyperdrive binding, without touching the database', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const requestHandler = vi.fn(async () => new Response('ok'));
    const response = await createWorkerHandler(requestHandler).fetch(
      new Request('https://a/'),
      {},
      ctx
    );
    expect(response.status).toBe(503);
    expect(requestHandler).not.toHaveBeenCalled();
    expect(db.adapters).toHaveLength(0);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/HYPERDRIVE binding is missing/));
    error.mockRestore();
  });

  it('reports the missing binding to the registered reporter, and answers the same 503', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reported: Array<{ error: unknown; context: ReportContext }> = [];
    setErrorReporter({
      capture: (e, context) => reported.push({ error: e, context }),
      flush: async () => true,
    });
    try {
      const response = await createWorkerHandler(async () => new Response('ok')).fetch(
        new Request('https://a/'),
        {},
        ctx
      );
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('Service misconfigured');
      expect(reported).toHaveLength(1);
      expect(reported[0].context).toEqual({ surface: 'workers.hyperdrive_missing' });
      expect((reported[0].error as Error).message).toMatch(/HYPERDRIVE binding is missing/);
    } finally {
      setErrorReporter(null);
      error.mockRestore();
    }
  });

  describe("disconnects the request's client once the request is over", () => {
    it('after a streamed body has been read to the end, not before', async () => {
      let push!: (text: string | null) => void;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          push = text =>
            text === null ? controller.close() : controller.enqueue(new TextEncoder().encode(text));
        },
      });
      const response = await createWorkerHandler(async () => {
        db.events.push('handler');
        return new Response(body, { status: 201, statusText: 'Made', headers: { 'x-a': '1' } });
      }).fetch(new Request('https://a/'), env, ctx);
      expect([response.status, response.statusText, response.headers.get('x-a')]).toEqual([
        201,
        'Made',
        '1',
      ]);
      push('one ');
      await sleep(5);
      expect(db.events).toEqual(['handler']);
      push('two');
      push(null);
      expect(await response.text()).toBe('one two');
      await drain();
      expect(db.events).toEqual(['handler', 'release']);
    });

    it('after a body that errors, or that the client cancels', async () => {
      const failing = await createWorkerHandler(
        async () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                controller.error(new Error('render failed'));
              },
            })
          )
      ).fetch(new Request('https://a/'), env, ctx);
      await expect(failing.text()).rejects.toThrow('render failed');
      await drain();
      expect(db.events).toEqual(['release']);

      const endless = await createWorkerHandler(
        async () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                controller.enqueue(new Uint8Array(8));
              },
            })
          )
      ).fetch(new Request('https://a/'), env, ctx);
      const reader = (endless.body as ReadableStream<Uint8Array>).getReader();
      await reader.read();
      await sleep(5);
      expect(db.events).toEqual(['release']);
      await reader.cancel('client went away');
      await drain();
      expect(db.events).toEqual(['release', 'release']);
    });

    it('passes the response on whole: every Set-Cookie, and its Content-Length on workerd', async () => {
      const lengths: number[] = [];
      // workerd's FixedLengthStream, as far as watchBody uses it.
      vi.stubGlobal(
        'FixedLengthStream',
        class extends TransformStream<Uint8Array, Uint8Array> {
          constructor(length: number) {
            super();
            lengths.push(length);
          }
        }
      );
      try {
        const handler = createWorkerHandler(async request =>
          request.url.endsWith('/sized')
            ? new Response('hello', {
                headers: [
                  ['set-cookie', 'a=1; Path=/'],
                  ['set-cookie', 'b=2; Path=/'],
                  ['content-length', '5'],
                ],
              })
            : new Response('streamed')
        );
        const sized = await handler.fetch(new Request('https://a/sized'), env, ctx);
        expect(sized.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
        expect(sized.headers.get('content-length')).toBe('5');
        expect(await sized.text()).toBe('hello');
        expect(lengths).toEqual([5]);
        // No declared length: a plain stream.
        expect(await (await handler.fetch(new Request('https://a/'), env, ctx)).text()).toBe(
          'streamed'
        );
        expect(lengths).toEqual([5]);
      } finally {
        vi.unstubAllGlobals();
      }
      await drain();
      expect(db.events).toEqual(['release', 'release']);
    });

    it.each([
      ['a redirect', () => new Response(null, { status: 302, headers: { location: '/x' } })],
      ['a 304', () => new Response(null, { status: 304 })],
    ])('at once for %s (no body), returning that response itself', async (_name, make) => {
      const original = make();
      const response = await createWorkerHandler(async () => original).fetch(
        new Request('https://a/'),
        env,
        ctx
      );
      expect(response).toBe(original);
      await drain();
      expect(db.events).toEqual(['release']);
    });

    it('when the handler throws, which still reaches the caller', async () => {
      await expect(
        createWorkerHandler(async () => {
          throw new Error('loader crashed');
        }).fetch(new Request('https://a/'), env, ctx)
      ).rejects.toThrow('loader crashed');
      await drain();
      expect(db.events).toEqual(['release']);
    });

    it('after all waitUntil work, including work that work started', async () => {
      const response = await createWorkerHandler(async (_request, loadContext) => {
        const dbWaitUntil = db.waitUntils.at(-1) as (p: Promise<unknown>) => void;
        const platform = (loadContext.get(cloudflareContext) as CloudflareContext).ctx;
        dbWaitUntil(
          (async () => {
            await sleep(5);
            db.events.push('write 1');
            dbWaitUntil(
              (async () => {
                await sleep(5);
                db.events.push('write 2');
              })()
            );
          })()
        );
        platform.waitUntil(
          (async () => {
            await sleep(12);
            db.events.push('ctx work');
            throw new Error('a failed write is still settled');
          })()
        );
        return new Response('ok');
      }).fetch(new Request('https://a/'), env, ctx);
      expect(await response.text()).toBe('ok');
      await drain();
      // Whatever order the work finished in, the disconnect came after all of it.
      expect(db.events.at(-1)).toBe('release');
      expect(db.events.slice(0, -1).sort()).toEqual(['ctx work', 'write 1', 'write 2']);
    });

    it('in a promise handed to the platform, so the isolate stays up for it', async () => {
      await createWorkerHandler(async () => new Response(null, { status: 204 })).fetch(
        new Request('https://a/'),
        env,
        ctx
      );
      expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
      await handed[0];
      expect(db.events).toEqual(['release']);
    });

    it('reports a failed disconnect and flushes it, without touching the response', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const reported: Array<{ error: unknown; context: ReportContext }> = [];
      const flush = vi.fn(async () => true);
      setErrorReporter({ capture: (e, context) => reported.push({ error: e, context }), flush });
      db.releaseError = new Error('pool end failed');
      try {
        const response = await createWorkerHandler(async () => new Response('fine')).fetch(
          new Request('https://a/'),
          env,
          ctx
        );
        expect([response.status, await response.text()]).toEqual([200, 'fine']);
        await drain();
        expect(reported).toEqual([
          { error: db.releaseError, context: { surface: 'workers.prisma_disconnect' } },
        ]);
        expect(flush).toHaveBeenCalled();
        // The promise handed to the platform never rejects.
        await expect(Promise.all(handed)).resolves.toBeDefined();
      } finally {
        setErrorReporter(null);
        error.mockRestore();
      }
    });
  });
});

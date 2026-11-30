/**
 * The fetch handler a classmoji app exports from its `workers/app.ts`.
 *
 * The app's React Router handler runs inside a Prisma request scope with
 * `{ env, ctx }` in its load context (`context.get(cloudflareContext)`,
 * ./context.ts). A request that uses the database gets its own Prisma client,
 * built the first time the request uses it, on a Postgres pool opened through
 * the Worker's Hyperdrive binding (a connection belongs to the request that
 * opened it on workerd, so nothing is shared between requests). One that
 * doesn't (a 404, the health check, a signed-out page) builds no client and
 * no adapter.
 *
 * Once the request is over the client is disconnected, which ends its pool
 * and frees its query compiler at once instead of whenever the garbage
 * collector runs. "Over" means the response body has finished (completed,
 * errored or cancelled; at once without a body) and every promise the
 * request handed to `waitUntil` (`waitUntil()` from @classmoji/database, or
 * the load context's `ctx`) has settled, including any those started. The
 * disconnect runs in `ctx.waitUntil`, and its failure is reported, never
 * seen by the response.
 */
import { RouterContextProvider } from 'react-router';
import { prismaRequestReleaser, runWithPrisma } from '@classmoji/database';
import { PrismaPg } from '@classmoji/database/pg-adapter';
import { flushErrorReports, reportError } from '@classmoji/utils/error-report';

import { cloudflareContext } from './context.ts';

/**
 * Connections in one request's pg pool (pg's default is 10). Workers queue a
 * request's seventh outgoing connection while six wait for a reply; five
 * leaves one for its other subrequests (Sentry, fetches), as Cloudflare's
 * Hyperdrive guide does.
 */
export const WORKER_POOL_MAX = 5;

/** The Hyperdrive binding's shape (`env.HYPERDRIVE`). */
export interface HyperdriveBinding {
  connectionString: string;
}

/** What every classmoji Worker is bound to; the rest of `env` is vars and secrets. */
export interface ClassmojiWorkerEnv {
  HYPERDRIVE?: HyperdriveBinding;
  /** The version metadata binding: which Worker version is answering. */
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
  [key: string]: unknown;
}

/** The part of the Workers `ExecutionContext` handlers use. */
export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

/** React Router's request handler, as `createRequestHandler` returns it. */
export type WorkerRequestHandler = (
  request: Request,
  loadContext: RouterContextProvider
) => Promise<Response>;

export interface WorkerHandler<Env> {
  fetch(request: Request, env: Env, ctx: WorkerExecutionContext): Promise<Response>;
}

/**
 * Every promise a request hands to waitUntil, passed on to the platform and
 * kept until it settles. `settled()` waits until none is pending, so work
 * that starts more work is waited for too.
 */
function trackWaitUntil(ctx: WorkerExecutionContext) {
  const pending = new Set<Promise<unknown>>();
  return {
    waitUntil(promise: Promise<unknown>) {
      pending.add(promise);
      const done = () => pending.delete(promise);
      promise.then(done, done);
      ctx.waitUntil(promise);
    },
    async settled() {
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
}

/** `ctx` with its waitUntil replaced by `waitUntil`; everything else is the real one's. */
function withWaitUntil(
  ctx: WorkerExecutionContext,
  waitUntil: (promise: Promise<unknown>) => void
): WorkerExecutionContext {
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'waitUntil') return waitUntil;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** workerd's byte stream of a known length, which keeps a response's Content-Length. */
type FixedLengthStreamClass = new (length: number) => TransformStream<Uint8Array, Uint8Array>;

/**
 * The response, its body passed through a stream whose end (completed,
 * errored or cancelled by the client) settles `finished`. Without a body,
 * `finished` is already settled and the response is returned as it is.
 *
 * What goes out is the same response: status, headers (every Set-Cookie)
 * and, on workerd, a declared Content-Length (a plain stream would go out
 * chunked). An empty status text is not passed on, so workerd still sends
 * the standard reason phrase.
 */
export function watchBody(response: Response): { response: Response; finished: Promise<void> } {
  if (!response.body) return { response, finished: Promise.resolve() };
  const length = Number(response.headers.get('content-length') ?? NaN);
  const Fixed = (globalThis as { FixedLengthStream?: FixedLengthStreamClass }).FixedLengthStream;
  const { readable, writable } =
    Fixed && Number.isSafeInteger(length) && length >= 0
      ? new Fixed(length)
      : new TransformStream<Uint8Array, Uint8Array>();
  const finished = response.body.pipeTo(writable).then(
    () => {},
    () => {}
  );
  const { status, statusText, headers } = response;
  const init: ResponseInit = statusText ? { status, statusText, headers } : { status, headers };
  return { response: new Response(readable, init), finished };
}

/** After `finished` and the request's waitUntil work: disconnect its client. */
async function endRequest(
  finished: Promise<void>,
  tracked: ReturnType<typeof trackWaitUntil>,
  release: () => Promise<void>
): Promise<void> {
  try {
    await finished;
    await tracked.settled();
    await release();
  } catch (error) {
    console.error("[workers] could not disconnect the request's Prisma client:", error);
    reportError(error, { surface: 'workers.prisma_disconnect' });
    // After the response: send it now rather than count on the reporter's
    // end-of-request flush still being pending.
    await flushErrorReports(2000);
  }
}

export function createWorkerHandler<Env extends ClassmojiWorkerEnv>(
  requestHandler: WorkerRequestHandler
): WorkerHandler<Env> {
  return {
    async fetch(request, env, ctx) {
      const connectionString = env.HYPERDRIVE?.connectionString;
      if (!connectionString) {
        // A build without an environment (no `--env`/CLOUDFLARE_ENV) has no
        // bindings at all; say so instead of failing on the first query.
        console.error('[workers] the HYPERDRIVE binding is missing: no database for this request');
        reportError(new Error('[workers] the HYPERDRIVE binding is missing'), {
          surface: 'workers.hyperdrive_missing',
        });
        return new Response('Service misconfigured', { status: 503 });
      }
      // Called only if the request touches the database (see runWithPrisma).
      const adapter = () => new PrismaPg({ connectionString, max: WORKER_POOL_MAX });
      // `waitUntil()` from @classmoji/database hands work to this request's
      // ctx.waitUntil, so un-awaited writes outlive the response; so does the
      // load context's ctx. Both are tracked, to disconnect after them.
      const tracked = trackWaitUntil(ctx);
      const loadContext = new RouterContextProvider();
      loadContext.set(cloudflareContext, { env, ctx: withWaitUntil(ctx, tracked.waitUntil) });
      return runWithPrisma(
        adapter,
        async () => {
          const release = prismaRequestReleaser();
          // On the platform's own ctx: tracking it would make it wait for itself.
          const end = (finished: Promise<void>) =>
            ctx.waitUntil(endRequest(finished, tracked, release));
          let response: Response;
          try {
            response = await requestHandler(request, loadContext);
          } catch (error) {
            end(Promise.resolve());
            throw error;
          }
          const watched = watchBody(response);
          end(watched.finished);
          return watched.response;
        },
        { waitUntil: tracked.waitUntil }
      );
    },
  };
}

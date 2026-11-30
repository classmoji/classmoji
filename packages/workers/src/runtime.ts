/**
 * The fetch handler a classmoji app exports from its `workers/app.ts`.
 *
 * The app's React Router handler runs inside a Prisma request scope with
 * `{ env, ctx }` in its load context (`context.get(cloudflareContext)`,
 * ./context.ts). A request that uses the database gets its own Prisma client,
 * built at its first database call, on a Postgres connection opened through
 * the Worker's Hyperdrive binding (a connection belongs to the request that
 * opened it on workerd, so nothing is shared between requests). One that
 * doesn't (a 404, the health check, a signed-out page) builds no client and
 * no adapter.
 */
import { RouterContextProvider } from 'react-router';
import { runWithPrisma } from '@classmoji/database';
import { PrismaPg } from '@classmoji/database/pg-adapter';
import { reportError } from '@classmoji/utils/error-report';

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
      // ctx.waitUntil, so un-awaited writes outlive the response.
      const loadContext = new RouterContextProvider();
      loadContext.set(cloudflareContext, { env, ctx });
      return runWithPrisma(adapter, () => requestHandler(request, loadContext), {
        waitUntil: promise => ctx.waitUntil(promise),
      });
    },
  };
}

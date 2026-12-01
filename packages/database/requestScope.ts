import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * A database client per request, for Cloudflare Workers.
 *
 * On workerd a database connection belongs to the request that opened it (an
 * I/O object can't be used from another request), so there is no
 * process-wide client. Each request runs inside `run(adapter, fn)`; `client`
 * is a stand-in that resolves the CURRENT request's client on every property
 * access. That keeps import-time captures working: better-auth's
 * `prismaAdapter(getPrisma())` and `export const prisma = getPrisma()` hold
 * the stand-in, not a client.
 *
 * A request's client is built the first time the stand-in is used inside it,
 * not when the request starts, and reused for the rest of that request (work
 * it handed to `waitUntil` included). A request that never touches the
 * database builds none: a Prisma client costs megabytes and milliseconds to
 * build, and a burst of requests that need no database (404s, the health
 * check, signed-out pages) must not pay that once each.
 *
 * When the request is over (its body produced, its `waitUntil` work settled)
 * the Worker calls the function `releaser()` handed it, which disconnects
 * the client if one was built. Not at the end of `run`: a streamed response
 * can still be reading after `fn` resolves, and work handed to `waitUntil`
 * may not have started. The runtime closes a request's sockets when it ends
 * either way; what the disconnect saves is memory: without it each client's
 * query compiler (in the isolate's one WASM instance, which never shrinks)
 * and pool are freed only when the garbage collector gets to them. A use
 * after the release would reconnect silently with a pool and compiler
 * nothing frees, so it is reported (`onLateUse`).
 *
 * Kept free of Prisma so it can be tested on Node with any factory.
 */
export interface RequestScopeOptions {
  /** The request's `ctx.waitUntil`: keeps work alive after the response. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface RequestScope<Client extends object, Adapter> {
  /** Forwards every access to the running request's client; throws outside one. */
  readonly client: Client;
  /**
   * Runs `fn` as a request whose client is built on `adapter` at its first
   * use inside the request (never, if nothing uses it).
   */
  run<T>(adapter: Adapter, fn: () => Promise<T>, options?: RequestScopeOptions): Promise<T>;
  /**
   * Hands `promise` to the running request's `waitUntil`. Returns false (and
   * does nothing) outside a request or when the run was given none.
   */
  waitUntil(promise: Promise<unknown>): boolean;
  /**
   * Called inside a request: a function that ends that request's use of the
   * database, once, by releasing its client if one was built by then (and
   * nothing otherwise). Call it after the response body is produced and the
   * request's `waitUntil` work has settled. Outside a request it does nothing.
   */
  releaser(): () => Promise<void>;
}

export interface CreateRequestScopeOptions<Client> {
  /** Ends a request's client (Prisma: `$disconnect()`). Rejections reach the caller. */
  release?: (client: Client) => Promise<unknown>;
  /** The client was used after its request released it (once per request). */
  onLateUse?: (prop: PropertyKey) => void;
}

interface Store<Client, Adapter> {
  adapter: Adapter;
  /** The request's client, once something has used it. */
  client?: Client;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Set by the request's releaser; a use after it is reported once. */
  released?: boolean;
  lateUseReported?: boolean;
}

export function createRequestScope<Client extends object, Adapter>(
  createClient: (adapter: Adapter) => Client,
  { release, onLateUse }: CreateRequestScopeOptions<Client> = {}
): RequestScope<Client, Adapter> {
  const storage = new AsyncLocalStorage<Store<Client, Adapter>>();

  const current = (prop: PropertyKey): Client => {
    const store = storage.getStore();
    if (!store) {
      throw new Error(
        `[database] Prisma used outside a request (property ${String(prop)}). On Workers every ` +
          'database call must run inside runWithPrisma().'
      );
    }
    if (store.released && !store.lateUseReported) {
      store.lateUseReported = true;
      onLateUse?.(prop);
    }
    // Synchronous, so two uses in one request never build two clients. A
    // factory that throws stores nothing, and the next use tries again.
    store.client ??= createClient(store.adapter);
    return store.client;
  };

  const client = new Proxy({} as Client, {
    get(_target, prop) {
      // Promise-resolution probes (`await getPrisma()`, a client returned from
      // an async function) must not throw outside a request, nor build a
      // client inside one.
      if (prop === 'then') return undefined;
      const target = current(prop);
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    has(_target, prop) {
      return Reflect.has(current(prop), prop);
    },
    set(_target, prop, value) {
      return Reflect.set(current(prop), prop, value);
    },
  });

  return {
    client,
    // No release here: see releaser().
    run: (adapter, fn, options = {}) => storage.run({ adapter, waitUntil: options.waitUntil }, fn),
    waitUntil(promise) {
      const waitUntil = storage.getStore()?.waitUntil;
      if (!waitUntil) return false;
      waitUntil(promise);
      return true;
    },
    releaser() {
      // Bound to this request now, so the call needs no async context.
      const store = storage.getStore();
      return async () => {
        if (!store || store.released) return;
        store.released = true;
        const built = store.client;
        if (built && release) await release(built);
      };
    },
  };
}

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
}

interface Store<Client, Adapter> {
  adapter: Adapter;
  /** The request's client, once something has used it. */
  client?: Client;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export function createRequestScope<Client extends object, Adapter>(
  createClient: (adapter: Adapter) => Client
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
    // No explicit disconnect: a streamed response can still be reading after
    // `fn` resolves, and the runtime closes the request's sockets when the
    // request ends. So a request that built no client has nothing to undo, and
    // one built late (in work handed to `waitUntil`) misses nothing.
    run: (adapter, fn, options = {}) => storage.run({ adapter, waitUntil: options.waitUntil }, fn),
    waitUntil(promise) {
      const waitUntil = storage.getStore()?.waitUntil;
      if (!waitUntil) return false;
      waitUntil(promise);
      return true;
    },
  };
}

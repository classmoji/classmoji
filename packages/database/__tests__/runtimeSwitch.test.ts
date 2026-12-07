/**
 * index.ts on Node vs on Cloudflare Workers. `@classmoji/database/client` is
 * replaced by a recording fake, and `process.on` is spied on (and swallowed,
 * so the real crash handlers never land in the test worker).
 *
 * Node: exactly as before Workers support: one client at import, built
 * without an adapter; the five process handlers; getPrisma() is that client;
 * runWithPrisma refuses.
 * Workers: nothing at import (no client, no handlers); getPrisma() forwards to
 * the client runWithPrisma builds on the request's adapter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const constructed: { options: unknown }[] = [];
  const disconnected: unknown[] = [];
  class PrismaClient {
    options: unknown;
    constructor(options?: unknown) {
      this.options = options;
      constructed.push(this);
    }
    $extends() {
      return {
        base: this,
        adapterName: (this.options as { adapter?: { name: string } } | undefined)?.adapter?.name,
        $disconnect: async () => {
          disconnected.push(this);
        },
        user: { findMany: async () => [] },
      };
    }
  }
  return { constructed, disconnected, PrismaClient };
});

vi.mock('@classmoji/database/client', () => ({ PrismaClient: fake.PrismaClient, Prisma: {} }));

let processOn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fake.constructed.length = 0;
  fake.disconnected.length = 0;
  vi.resetModules();
  processOn = vi.spyOn(process, 'on').mockImplementation(() => process);
});

afterEach(() => {
  processOn.mockRestore();
  vi.unstubAllGlobals();
});

describe('on Node', () => {
  it('builds one client at import, on a pg adapter, and installs the process handlers', async () => {
    const db = await import('../index.ts');
    expect(db.IS_WORKERD).toBe(false);
    expect(fake.constructed).toHaveLength(1);
    // Prisma 7 has no engine of its own: the Node client runs on node-postgres.
    expect(
      (fake.constructed[0].options as { adapter?: { adapterName?: string } })?.adapter?.adapterName
    ).toBe('@prisma/adapter-pg');
    const client = db.getPrisma() as unknown as { base: unknown; adapterName?: string };
    expect(client.base).toBe(fake.constructed[0]);
    expect(db.getPrisma()).toBe(client);
    expect(processOn.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      'SIGINT',
      'SIGTERM',
      'beforeExit',
      'uncaughtException',
      'unhandledRejection',
    ]);
  });

  it('crash handlers report the error, flush, and still exit 1', async () => {
    const { setErrorReporter } = await import('@classmoji/utils/error-report');
    const order: string[] = [];
    const captured: Array<{ error: unknown; context: unknown }> = [];
    setErrorReporter({
      capture: (error, context) => {
        order.push('capture');
        captured.push({ error, context });
      },
      flush: async () => {
        order.push('flush');
        return true;
      },
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      order.push('exit');
    }) as never);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await import('../index.ts');
      const handler = (event: string) =>
        processOn.mock.calls.find((call: unknown[]) => call[0] === event)?.[1] as (
          ...args: unknown[]
        ) => void;

      const error = new Error('boom');
      handler('uncaughtException')(error);
      await vi.waitFor(() => expect(exit).toHaveBeenCalled());
      expect(order).toEqual(['capture', 'flush', 'exit']);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(captured).toEqual([
        {
          error,
          context: { surface: 'process.uncaught_exception', level: 'fatal', handled: false },
        },
      ]);

      // A rejection afterwards is still reported, but the one-shot shutdown
      // never runs (or exits) twice.
      const reason = new Error('late');
      handler('unhandledRejection')(reason, Promise.resolve());
      expect(captured[1]).toEqual({
        error: reason,
        context: { surface: 'process.unhandled_rejection', level: 'fatal', handled: false },
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(exit).toHaveBeenCalledOnce();
    } finally {
      setErrorReporter(null);
      exit.mockRestore();
      consoleError.mockRestore();
    }
  });

  it('refuses runWithPrisma and the request releaser', async () => {
    const db = await import('../index.ts');
    expect(() => db.runWithPrisma({ name: 'x' }, async () => {})).toThrow(/Workers only/);
    expect(() => db.prismaRequestReleaser()).toThrow(/Workers only/);
  });

  it('waitUntil does nothing and builds no request scope', async () => {
    const db = await import('../index.ts');
    const work = Promise.resolve();
    expect(db.waitUntil(work)).toBeUndefined();
    expect(fake.constructed).toHaveLength(1);
  });
});

describe('on Cloudflare Workers', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
  });

  it('creates nothing and installs no handlers at import', async () => {
    const db = await import('../index.ts');
    expect(db.IS_WORKERD).toBe(true);
    expect(fake.constructed).toHaveLength(0);
    expect(processOn).not.toHaveBeenCalled();
  });

  it('forwards getPrisma() to the client built for the running request', async () => {
    const db = await import('../index.ts');
    // Captured before any request, like better-auth's prismaAdapter(getPrisma()).
    const prisma = db.getPrisma() as unknown as { adapterName?: string; user: unknown };
    expect(() => prisma.user).toThrow(/outside a request/);

    const seen = await Promise.all(
      ['a', 'b'].map(name =>
        db.runWithPrisma({ name }, async () => {
          await new Promise(resolve => setTimeout(resolve, 1));
          return prisma.adapterName;
        })
      )
    );
    expect(seen).toEqual(['a', 'b']);
    expect(fake.constructed.map(c => c.options)).toEqual([
      { adapter: { name: 'a' } },
      { adapter: { name: 'b' } },
    ]);
  });

  it('builds no client, and never calls the adapter factory, for a request without a database call', async () => {
    const db = await import('../index.ts');
    const makeAdapter = vi.fn(() => ({ name: 'never' }));
    const prisma = db.getPrisma();
    const results = await Promise.all(
      Array.from({ length: 3 }, (_, i) =>
        db.runWithPrisma(makeAdapter, async () => {
          // A promise-resolution probe is not a database call.
          await Promise.resolve(prisma);
          return i;
        })
      )
    );
    expect(results).toEqual([0, 1, 2]);
    expect(makeAdapter).not.toHaveBeenCalled();
    expect(fake.constructed).toHaveLength(0);
  });

  it("builds one client per request at its first database call, on the factory's adapter", async () => {
    const db = await import('../index.ts');
    const makeAdapter = vi.fn(() => ({ name: 'lazy' }));
    const prisma = db.getPrisma() as unknown as {
      adapterName?: string;
      user: { findMany(): Promise<unknown[]> };
    };
    const seen = await db.runWithPrisma(makeAdapter, async () => {
      expect(fake.constructed).toHaveLength(0);
      const rows = await prisma.user.findMany();
      await new Promise(resolve => setTimeout(resolve, 1));
      return [rows, prisma.adapterName, await prisma.user.findMany()];
    });
    expect(seen).toEqual([[], 'lazy', []]);
    expect(makeAdapter).toHaveBeenCalledOnce();
    expect(fake.constructed.map(c => c.options)).toEqual([{ adapter: { name: 'lazy' } }]);
    // Still a stand-in: outside the request it refuses again.
    expect(() => prisma.user).toThrow(/outside a request/);
  });

  it("waitUntil hands work to the running request's ctx.waitUntil, and only inside one", async () => {
    const db = await import('../index.ts');
    // The subpath auth uses is the same scope.
    const subpath = await import('../requestContext.ts');
    const handed: Promise<unknown>[] = [];
    const work = Promise.resolve('w');
    db.waitUntil(Promise.resolve('outside'));
    await db.runWithPrisma(
      { name: 'a' },
      async () => {
        db.waitUntil(work);
        subpath.waitUntil(work);
      },
      { waitUntil: promise => handed.push(promise) }
    );
    expect(handed).toEqual([work, work]);
  });

  it("disconnects the request's client when its releaser is called, and only then", async () => {
    const db = await import('../index.ts');
    const prisma = db.getPrisma() as unknown as { user: { findMany(): Promise<unknown[]> } };
    const release = await db.runWithPrisma({ name: 'a' }, async () => {
      await prisma.user.findMany();
      return db.prismaRequestReleaser();
    });
    expect(fake.disconnected).toHaveLength(0);
    await release();
    expect(fake.disconnected).toEqual([fake.constructed[0]]);
    // Nothing built: nothing to disconnect.
    await (
      await db.runWithPrisma({ name: 'b' }, async () => db.prismaRequestReleaser())
    )();
    expect(fake.disconnected).toHaveLength(1);
  });

  it('reports a use after the disconnect', async () => {
    const { setErrorReporter } = await import('@classmoji/utils/error-report');
    const captured: Array<{ error: unknown; context: unknown }> = [];
    setErrorReporter({
      capture: (error, context) => captured.push({ error, context }),
      flush: async () => true,
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const db = await import('../index.ts');
      const prisma = db.getPrisma() as unknown as { user: { findMany(): Promise<unknown[]> } };
      await db.runWithPrisma({ name: 'a' }, async () => {
        await prisma.user.findMany();
        await db.prismaRequestReleaser()();
        await prisma.user.findMany();
      });
      expect(captured).toHaveLength(1);
      expect(captured[0].context).toEqual({ surface: 'db.worker.use_after_release' });
      expect(String(captured[0].error)).toMatch(
        /used after its Worker request ended \(property user\)/
      );
    } finally {
      setErrorReporter(null);
      consoleError.mockRestore();
    }
  });
});

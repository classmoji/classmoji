/**
 * The per-request client stand-in Workers builds use (../requestScope.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import { createRequestScope } from '../requestScope.ts';

interface FakeClient {
  name: string;
  user: { who(): string };
  whoAmI(): string;
}

function scope() {
  let made = 0;
  const s = createRequestScope<FakeClient, string>(adapter => {
    made++;
    const client: FakeClient = {
      name: adapter,
      user: { who: () => adapter },
      whoAmI() {
        return this.name;
      },
    };
    return client;
  });
  return { ...s, made: () => made };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 1));

describe('createRequestScope', () => {
  it('creates no client until a request runs', () => {
    const s = scope();
    expect(s.made()).toBe(0);
  });

  it('throws a clear error when used outside a request', () => {
    const { client } = scope();
    expect(() => client.user).toThrow(/Prisma used outside a request \(property user\)/);
    expect(() => 'user' in client).toThrow(/outside a request/);
  });

  it('is not mistaken for a promise outside a request', async () => {
    const { client } = scope();
    expect((client as unknown as { then?: unknown }).then).toBeUndefined();
    await expect(Promise.resolve(client)).resolves.toBe(client);
  });

  it("resolves to the running request's client, methods bound to it", async () => {
    const s = scope();
    // Captured at "import time", before any request, like better-auth's adapter.
    const captured = s.client;
    const result = await s.run('a', async () => {
      const { whoAmI } = captured;
      return [captured.name, captured.user.who(), whoAmI(), 'user' in captured];
    });
    expect(result).toEqual(['a', 'a', 'a', true]);
    expect(s.made()).toBe(1);
  });

  it('builds a fresh client for every request that uses one', async () => {
    const s = scope();
    await s.run('a', async () => s.client.name);
    await s.run('a', async () => s.client.name);
    expect(s.made()).toBe(2);
  });

  describe('built on first use', () => {
    it('builds nothing for a request that never touches the client', async () => {
      const s = scope();
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) => s.run(`r${i}`, async () => i))
      );
      expect(results).toEqual([0, 1, 2, 3, 4]);
      expect(s.made()).toBe(0);
    });

    it('builds nothing for a promise-resolution probe inside a request', async () => {
      const s = scope();
      await s.run('a', async () => {
        expect((s.client as unknown as { then?: unknown }).then).toBeUndefined();
        await expect(Promise.resolve(s.client)).resolves.toBe(s.client);
      });
      expect(s.made()).toBe(0);
    });

    it('builds exactly one client per request and reuses it across awaits and traps', async () => {
      const s = scope();
      const seen = await s.run('a', async () => {
        const first = s.client.whoAmI();
        await tick();
        const second = s.client.user.who();
        const has = 'name' in s.client;
        (s.client as { name: string }).name = 'a-renamed';
        await tick();
        return [first, second, has, s.client.name];
      });
      expect(seen).toEqual(['a', 'a', true, 'a-renamed']);
      expect(s.made()).toBe(1);
    });

    it('builds one client per concurrent request, each on its own adapter', async () => {
      const s = scope();
      const names = await Promise.all(
        ['a', 'b', 'c'].map(name =>
          s.run(name, async () => {
            await tick();
            const first = s.client.name;
            await tick();
            return [first, s.client.name];
          })
        )
      );
      expect(names).toEqual([
        ['a', 'a'],
        ['b', 'b'],
        ['c', 'c'],
      ]);
      expect(s.made()).toBe(3);
    });

    it('builds a client first used in work that outlives the response, and reuses it there', async () => {
      const s = scope();
      const handed: Promise<unknown>[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      await s.run(
        'a',
        async () => {
          // Not awaited, handed to waitUntil: it runs on after `run` resolved.
          s.waitUntil(
            (async () => {
              await gate;
              return [s.client.name, s.client.whoAmI()];
            })()
          );
        },
        { waitUntil: promise => handed.push(promise) }
      );
      expect(s.made()).toBe(0);
      release();
      await expect(handed[0]).resolves.toEqual(['a', 'a']);
      expect(s.made()).toBe(1);
    });

    it('stores nothing when building fails, and tries again on the next use', async () => {
      let attempts = 0;
      const s = createRequestScope<{ name: string }, string>(adapter => {
        attempts++;
        if (attempts === 1) throw new Error('adapter refused');
        return { name: adapter };
      });
      const result = await s.run('a', async () => {
        expect(() => s.client.name).toThrow('adapter refused');
        return s.client.name;
      });
      expect(result).toBe('a');
      expect(attempts).toBe(2);
    });
  });

  it('keeps concurrent requests isolated across awaits', async () => {
    const s = scope();
    const request = (name: string) =>
      s.run(name, async () => {
        const seen: string[] = [];
        for (let i = 0; i < 5; i++) {
          seen.push(s.client.name);
          await tick();
        }
        return seen;
      });
    const [a, b, c] = await Promise.all([request('a'), request('b'), request('c')]);
    expect(a).toEqual(Array(5).fill('a'));
    expect(b).toEqual(Array(5).fill('b'));
    expect(c).toEqual(Array(5).fill('c'));
  });

  it('is unusable again once the request is over', async () => {
    const s = scope();
    let later: Promise<unknown> = Promise.resolve();
    await s.run('a', async () => {
      later = Promise.resolve();
    });
    await later;
    expect(() => s.client.name).toThrow(/outside a request/);
  });

  describe('waitUntil', () => {
    it('does nothing outside a request', () => {
      const s = scope();
      expect(s.waitUntil(Promise.resolve())).toBe(false);
    });

    it("hands work to the running request's waitUntil", async () => {
      const s = scope();
      const handed: Promise<unknown>[] = [];
      const work = Promise.resolve('done');
      const result = await s.run('a', async () => s.waitUntil(work), {
        waitUntil: promise => handed.push(promise),
      });
      expect(result).toBe(true);
      expect(handed).toEqual([work]);
    });

    it('does nothing in a request run without one', async () => {
      const s = scope();
      await expect(s.run('a', async () => s.waitUntil(Promise.resolve()))).resolves.toBe(false);
    });

    it('keeps concurrent requests apart', async () => {
      const s = scope();
      const seen: Record<string, number> = { a: 0, b: 0 };
      await Promise.all(
        ['a', 'b'].map(name =>
          s.run(
            name,
            async () => {
              await tick();
              s.waitUntil(Promise.resolve());
              s.waitUntil(Promise.resolve());
            },
            { waitUntil: () => (seen[name] += name === 'a' ? 1 : 10) }
          )
        )
      );
      expect(seen).toEqual({ a: 2, b: 20 });
    });
  });

  describe('releaser', () => {
    function releasing() {
      const released: string[] = [];
      const late: PropertyKey[] = [];
      const s = createRequestScope<FakeClient, string>(
        adapter => ({ name: adapter, user: { who: () => adapter }, whoAmI: () => adapter }),
        {
          release: async client => {
            released.push(client.name);
          },
          onLateUse: prop => late.push(prop),
        }
      );
      return { s, released, late };
    }

    it("releases the request's client once, after the run, from outside its context", async () => {
      const { s, released } = releasing();
      const release = await s.run('a', async () => {
        void s.client.name;
        return s.releaser();
      });
      expect(released).toEqual([]);
      // Called with no request running: bound when it was made.
      await release();
      await release();
      expect(released).toEqual(['a']);
    });

    it('releases nothing for a request that built no client', async () => {
      const { s, released } = releasing();
      const release = await s.run('a', async () => s.releaser());
      await release();
      expect(released).toEqual([]);
    });

    it('releases a client built late, in work after the run', async () => {
      const { s, released } = releasing();
      let late!: Promise<void>;
      const release = await s.run('a', async () => {
        late = (async () => {
          await tick();
          void s.client.name;
        })();
        return s.releaser();
      });
      await late;
      await release();
      expect(released).toEqual(['a']);
    });

    it('releases only its own request', async () => {
      const { s, released } = releasing();
      const [a, b] = await Promise.all(
        ['a', 'b'].map(name =>
          s.run(name, async () => {
            await tick();
            void s.client.name;
            return s.releaser();
          })
        )
      );
      await b();
      expect(released).toEqual(['b']);
      await a();
      expect(released).toEqual(['b', 'a']);
    });

    it('reports a use after the release, once per request, and still answers', async () => {
      const { s, late } = releasing();
      await s.run('a', async () => {
        void s.client.name;
        await s.releaser()();
        expect(s.client.user.who()).toBe('a');
        void s.client.name;
      });
      expect(late).toEqual(['user']);
    });

    it("passes the release's rejection to the caller", async () => {
      const s = createRequestScope<FakeClient, string>(
        adapter => ({ name: adapter, user: { who: () => adapter }, whoAmI: () => adapter }),
        { release: vi.fn(async () => Promise.reject(new Error('end failed'))) }
      );
      const release = await s.run('a', async () => {
        void s.client.name;
        return s.releaser();
      });
      await expect(release()).rejects.toThrow('end failed');
    });

    it('does nothing outside a request', async () => {
      const { s, released } = releasing();
      await s.releaser()();
      expect(released).toEqual([]);
    });
  });
});

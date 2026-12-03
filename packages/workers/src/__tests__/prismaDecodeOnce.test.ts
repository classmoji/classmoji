/**
 * The carried Prisma decode-once patch (../prismaDecodeOnce.ts), against the
 * runtime file actually installed, and the plugin hooks that apply it to
 * Workers builds only (../vite.ts).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { parseAst } from 'vite';
import { describe, expect, it, vi } from 'vitest';

import {
  assertPatchedPrismaVersion,
  DECODED_GRAPHS_FIELD,
  NOT_APPLIED_MESSAGE,
  PATCHED_PRISMA_VERSION,
  patchParamGraphDeserialize,
  PRISMA_RUNTIME_FILE,
} from '../prismaDecodeOnce.ts';
import { classmojiWorkerSwaps } from '../vite.ts';

// The runtime the generated Workers client imports, resolved the way the
// database package resolves it (the Worker bundle's copy).
const requireFromDatabase = createRequire(
  join(import.meta.dirname, '../../../database/package.json')
);
const clientPackage = requireFromDatabase.resolve('@prisma/client/package.json');
const runtimeFile = join(dirname(clientPackage), 'runtime/wasm-compiler-edge.mjs');
const runtime = await readFile(runtimeFile, 'utf8');
const installedVersion: unknown = JSON.parse(await readFile(clientPackage, 'utf8')).version;

const generatedClass = await readFile(
  join(import.meta.dirname, '../../../database/generated/worker/internal/class.ts'),
  'utf8'
);

/** The class expression that declares `deserialize`, sliced out of `code` by its AST. */
function paramGraphClass(code: string): string {
  let found: { start: number; end: number } | undefined;
  const visit = (node: unknown): void => {
    if (found || !node || typeof node !== 'object') return;
    const n = node as { type?: string; body?: { body?: unknown[] }; start: number; end: number };
    if (
      (n.type === 'ClassExpression' || n.type === 'ClassDeclaration') &&
      n.body?.body?.some(
        m =>
          (m as { static?: boolean; key?: { name?: string } }).static &&
          (m as { key?: { name?: string } }).key?.name === 'deserialize'
      )
    ) {
      found = n;
      return;
    }
    for (const value of Object.values(n)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  };
  visit(parseAst(code));
  if (!found) throw new Error('no class with a static deserialize');
  return code.slice(found.start, found.end);
}

/**
 * The real (patched or not) ParamGraph class from the runtime, run with a
 * stand-in decoder that counts its calls.
 */
function loadParamGraph(code: string) {
  const source = paramGraphClass(code);
  // The decoder's name, read from the unpatched function (the patch keeps it).
  const decoder = /static deserialize\([\w$]+,[\w$]+\)\{let [\w$]+=([\w$]+)\(/.exec(runtime)?.[1];
  if (!decoder) throw new Error('decoder name not found');
  const decode = vi.fn((serialized: { strings: string[]; fail?: boolean }) => {
    if (serialized.fail) throw new Error('bad graph');
    return { strings: serialized.strings, inputNodes: [], outputNodes: [], roots: {} };
  });
  const ParamGraph = new Function(decoder, `return (${source});`)(decode) as {
    deserialize(
      serialized: object,
      lookup: (name: string) => unknown
    ): { getString(i: number): string; enumValues(edge: object): unknown };
  };
  return { ParamGraph, decode };
}

describe('the installed Prisma runtime', () => {
  it('is the release the patch was written for', () => {
    expect(installedVersion).toBe(PATCHED_PRISMA_VERSION);
    expect(() => assertPatchedPrismaVersion(installedVersion)).not.toThrow();
  });

  it('is the one the generated Workers client imports', () => {
    expect(generatedClass).toContain('from "@prisma/client/runtime/wasm-compiler-edge"');
    expect(PRISMA_RUNTIME_FILE.test(runtimeFile)).toBe(true);
  });

  it('takes the rewrite exactly once and still parses', () => {
    const patched = patchParamGraphDeserialize(runtime, runtimeFile);
    expect(patched).not.toBe(runtime);
    expect(patched.split(`static ${DECODED_GRAPHS_FIELD}=new WeakMap;`)).toHaveLength(2);
    expect(patched).not.toMatch(/static deserialize\(\w+,\w+\)\{let \w+=\w+\(\w+\);return new/);
    // Nothing else moved.
    expect(patched.length - runtime.length).toBeLessThan(300);
    expect(() => parseAst(patched)).not.toThrow();
  });

  it('refuses a runtime without the function, or with it twice', () => {
    expect(() => patchParamGraphDeserialize('const x = 1;')).toThrow(/found 0.*prisma#30687/);
    const original = /static deserialize\([^)]*\)\{[^}]*\}/.exec(runtime)?.[0] ?? '';
    expect(() => patchParamGraphDeserialize(`${original};${original}`)).toThrow(/found 2/);
    // Already patched: no longer matches, so a second pass cannot stack.
    expect(() => patchParamGraphDeserialize(patchParamGraphDeserialize(runtime))).toThrow(
      /found 0/
    );
  });

  it('refuses another Prisma version', () => {
    expect(() => assertPatchedPrismaVersion('7.11.0', 'x.mjs')).toThrow(
      /written for @prisma\/client 7\.10\.1, but x\.mjs belongs to 7\.11\.0\. If the installed @prisma\/client is 7\.11\.0 or later.*delete packages\/workers/
    );
  });
});

describe('the patched ParamGraph.deserialize (the real class)', () => {
  const patched = patchParamGraphDeserialize(runtime);

  it('decodes one serialized schema once, and gives every call its own wrapper', () => {
    const { ParamGraph, decode } = loadParamGraph(patched);
    const schema = { strings: ['where', 'Status'], graph: 'x' };
    const first = ParamGraph.deserialize(schema, () => undefined);
    const second = ParamGraph.deserialize(schema, () => undefined);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(first).not.toBe(second);
    expect(second.getString(1)).toBe('Status');
  });

  it('keys by object identity: different objects get their own entries', () => {
    const { ParamGraph, decode } = loadParamGraph(patched);
    const a = { strings: ['a'], graph: 'x' };
    const b = { strings: ['b'], graph: 'x' };
    const copy = { ...a };
    expect(ParamGraph.deserialize(a, () => undefined).getString(0)).toBe('a');
    expect(ParamGraph.deserialize(b, () => undefined).getString(0)).toBe('b');
    ParamGraph.deserialize(copy, () => undefined);
    ParamGraph.deserialize(a, () => undefined);
    ParamGraph.deserialize(b, () => undefined);
    expect(decode).toHaveBeenCalledTimes(3);
  });

  it("keeps each wrapper's enum lookup its own", () => {
    const { ParamGraph } = loadParamGraph(patched);
    const schema = { strings: ['Status'], graph: 'x' };
    const one = ParamGraph.deserialize(schema, () => 'one');
    const two = ParamGraph.deserialize(schema, () => 'two');
    expect(one.enumValues({ enumNameIndex: 0 })).toBe('one');
    expect(two.enumValues({ enumNameIndex: 0 })).toBe('two');
  });

  it('caches no failed decode', () => {
    const { ParamGraph, decode } = loadParamGraph(patched);
    const schema = { strings: [], graph: '', fail: true };
    expect(() => ParamGraph.deserialize(schema, () => undefined)).toThrow('bad graph');
    expect(() => ParamGraph.deserialize(schema, () => undefined)).toThrow('bad graph');
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it('unpatched, decodes on every call (what the patch changes)', () => {
    const { ParamGraph, decode } = loadParamGraph(runtime);
    const schema = { strings: ['a'], graph: 'x' };
    ParamGraph.deserialize(schema, () => undefined);
    ParamGraph.deserialize(schema, () => undefined);
    expect(decode).toHaveBeenCalledTimes(2);
  });
});

type Hook = (...args: unknown[]) => unknown;

function plugin(command: 'build' | 'serve' = 'build') {
  const p = classmojiWorkerSwaps();
  (p.configResolved as Hook)({ root: '/repo/apps/admin', command });
  const ctx = (name: string) => ({
    environment: { name },
    error: vi.fn((message: string) => {
      throw new Error(message);
    }),
  });
  return {
    transform: (env: string, code: string, id: string) =>
      (p.transform as Hook).call(ctx(env), code, id) as Promise<{ code: string } | null>,
    buildEnd: (env: string, error?: Error) => (p.buildEnd as Hook).call(ctx(env), error),
  };
}

/** A copy of the runtime file under an @prisma/client claiming `version`. */
async function fakeClient(version: string) {
  const dir = await mkdtemp(join(tmpdir(), 'prisma-patch-'));
  const runtimeDir = join(dir, 'node_modules/@prisma/client/runtime');
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(
    join(dir, 'node_modules/@prisma/client/package.json'),
    JSON.stringify({ version })
  );
  return { dir, file: join(runtimeDir, 'wasm-compiler-edge.mjs') };
}

describe('classmojiWorkerSwaps applies the patch', () => {
  it('to the Prisma runtime in the Worker environment only', async () => {
    const { transform } = plugin();
    expect((await transform('ssr', runtime, runtimeFile))?.code).toContain(DECODED_GRAPHS_FIELD);
    await expect(transform('client', runtime, runtimeFile)).resolves.toBeNull();
    await expect(
      transform('ssr', runtime, '/repo/node_modules/@prisma/client/runtime/client.mjs')
    ).resolves.toBeNull();
    await expect(
      transform('ssr', 'export {}', '/repo/apps/admin/app/root.tsx')
    ).resolves.toBeNull();
  });

  it('fails the build when the function is not there', async () => {
    const { transform } = plugin();
    await expect(transform('ssr', 'export const x = 1;', runtimeFile)).rejects.toThrow(
      /expected ParamGraph\.deserialize exactly once/
    );
  });

  it('fails the build when the runtime belongs to another Prisma release', async () => {
    const { dir, file } = await fakeClient('7.11.0');
    try {
      await expect(plugin().transform('ssr', runtime, file)).rejects.toThrow(
        /written for @prisma\/client 7\.10\.1, but .* belongs to 7\.11\.0/
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails a Worker build that never patched anything, and nothing else', () => {
    const build = plugin('build');
    expect(() => build.buildEnd('ssr')).toThrow(NOT_APPLIED_MESSAGE);
    // The client build, a build already failing, and the dev server are left alone.
    expect(() => build.buildEnd('client')).not.toThrow();
    expect(() => build.buildEnd('ssr', new Error('earlier'))).not.toThrow();
    expect(() => plugin('serve').buildEnd('ssr')).not.toThrow();
  });

  it('passes a Worker build that patched the runtime', async () => {
    const build = plugin('build');
    await build.transform('ssr', runtime, runtimeFile);
    expect(() => build.buildEnd('ssr')).not.toThrow();
  });
});

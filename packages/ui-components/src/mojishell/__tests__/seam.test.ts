import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as real from '../index.js';
import * as standIn from '../unavailable.js';
import { MOJISHELL_DEPENDENCIES, mojishellPlugin, mojishellState } from '../vite.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');
const SEAM = '@classmoji/ui-components/mojishell';
const REAL = path.resolve(import.meta.dirname, '../index.js');
const here = mojishellState();

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A repo root whose submodule holds the given files. */
function repoWith(files: string[]) {
  const root = mkdtempSync(path.join(tmpdir(), 'mojishell-seam-'));
  roots.push(root);
  // What git leaves for a submodule nobody fetched: an empty directory.
  mkdirSync(path.join(root, 'vendor/mojishell'), { recursive: true });
  for (const file of files) {
    const full = path.join(root, 'vendor/mojishell/packages', file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, '');
  }
  return root;
}
const manifests = ['contract/package.json', 'core/package.json', 'react/package.json'];
const compiled = ['contract/dist/index.js', 'core/dist/index.js', 'react/dist/index.js'];

/**
 * What the plugin answers for `source` in a browser or server environment;
 * null leaves it to the package's `exports`, the stand-in.
 */
function resolve(root: string, consumer: 'client' | 'server', source = SEAM) {
  const plugin = mojishellPlugin({ root });
  plugin.configResolved();
  const context = { environment: { config: { consumer } } };
  return plugin.resolveId.call(context as never, source);
}

describe('mojishellState', () => {
  it('tells an empty submodule from an uncompiled and a compiled one', () => {
    expect(mojishellState(repoWith([]))).toBe('empty');
    expect(mojishellState(repoWith(manifests))).toBe('uncompiled');
    expect(mojishellState(repoWith([...manifests, compiled[0]]))).toBe('uncompiled');
    expect(mojishellState(repoWith([...manifests, ...compiled]))).toBe('ready');
  });
});

describe('mojishellPlugin', () => {
  it('gives the browser Mojishell when the submodule is populated', () => {
    expect(resolve(repoWith([...manifests, ...compiled]), 'client')).toBe(REAL);
  });

  it('leaves the browser the stand-in when the submodule is empty', () => {
    expect(resolve(repoWith([]), 'client')).toBeNull();
  });

  it('leaves the server the stand-in either way', () => {
    expect(resolve(repoWith([]), 'server')).toBeNull();
    expect(resolve(repoWith([...manifests, ...compiled]), 'server')).toBeNull();
  });

  it('refuses a populated submodule that is not compiled', () => {
    expect(() => resolve(repoWith(manifests), 'client')).toThrow(/not compiled/);
  });

  it('leaves every other import alone', () => {
    const root = repoWith([...manifests, ...compiled]);
    expect(resolve(root, 'client', '@classmoji/ui-components')).toBeNull();
    expect(resolve(root, 'client', `${SEAM}/vite`)).toBeNull();
  });
});

describe('pre-bundling in the dev server', () => {
  const configOf = (files: string[], command: 'serve' | 'build') =>
    mojishellPlugin({ root: repoWith(files) }).config({}, { command });

  it("lists Mojishell's packages when the submodule is populated", () => {
    expect(configOf([...manifests, ...compiled], 'serve')).toEqual({
      optimizeDeps: { include: MOJISHELL_DEPENDENCIES },
    });
  });

  it('lists nothing for a build, or without a compiled submodule', () => {
    expect(configOf([...manifests, ...compiled], 'build')).toBeUndefined();
    expect(configOf([], 'serve')).toBeUndefined();
    expect(configOf(manifests, 'serve')).toBeUndefined();
  });
});

describe('the stand-in', () => {
  it('is what the package path resolves to without the plugin', () => {
    expect(createRequire(import.meta.url).resolve(SEAM)).toBe(
      path.resolve(import.meta.dirname, '../unavailable.js')
    );
  });

  it('has the same exports as the real entry', () => {
    expect(Object.keys(standIn).sort()).toEqual(Object.keys(real).sort());
  });

  it('says Mojishell is unavailable, and rejects a load', async () => {
    expect(standIn.mojishellAvailable).toBe(false);
    await expect(standIn.loadMojishell()).rejects.toThrow(/not in this build/);
  });
});

describe.skipIf(here === 'empty')('with the submodule populated', () => {
  it('loads what index.d.ts promises', async () => {
    expect(real.mojishellAvailable).toBe(true);
    const mojishell = await real.loadMojishell();
    expect(Object.keys(mojishell).sort()).toEqual([
      'Sandbox',
      'createSandboxRegistry',
      'deckLevel',
      'loadAuthoring',
      'loadRunner',
      'preloadEditor',
    ]);
    for (const value of Object.values(mojishell)) expect(value).toBeTypeOf('function');
    expect(await mojishell.loadRunner()).toHaveProperty('createFrameRunnerClient');
    const authoring = await mojishell.loadAuthoring();
    for (const name of ['createExercise', 'editExercise', 'normaliseExercise'] as const) {
      expect(authoring[name]).toBeTypeOf('function');
    }
  });

  it('pre-bundles every package the compiled submodule imports', () => {
    const imported = new Set<string>();
    for (const name of ['contract', 'core', 'react']) {
      const dist = path.join(REPO_ROOT, 'vendor/mojishell/packages', name, 'dist');
      for (const file of readdirSync(dist, { recursive: true, encoding: 'utf8' })) {
        if (!file.endsWith('.js')) continue;
        const code = readFileSync(path.join(dist, file), 'utf8');
        for (const [, source] of code.matchAll(
          /(?:\bfrom|\bimport|\bimport\()\s*['"]([@\w][^'"\s]*)['"]/g
        )) {
          imported.add(source);
        }
      }
    }
    const others = [...imported].filter(
      source => !source.startsWith('@mojishell/') && !/^react(-dom)?(\/|$)/.test(source)
    );
    expect(others.sort()).toEqual(MOJISHELL_DEPENDENCIES);
  });

  it("pins the CodeMirror versions Mojishell's own root pins", () => {
    const overridesOf = (file: string): Record<string, unknown> =>
      JSON.parse(readFileSync(path.join(REPO_ROOT, file), 'utf8')).overrides;
    const editorOnly = (overrides: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(overrides).filter(([name]) => /^@(codemirror|lezer)\//.test(name))
      );
    const theirs = editorOnly(overridesOf('vendor/mojishell/package.json'));
    expect(Object.keys(theirs)).not.toHaveLength(0);
    expect(editorOnly(overridesOf('package.json'))).toEqual(theirs);
  });
});

describe('package-lock.json', () => {
  const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  const paths = Object.keys(lock.packages);

  it('holds one copy of every CodeMirror and Lezer package', () => {
    const copies = paths.filter(p => /(^|\/)node_modules\/@(codemirror|lezer)\/[^/]+$/.test(p));
    expect(copies).not.toHaveLength(0);
    expect(copies.filter(p => !/^node_modules\/@/.test(p))).toEqual([]);
  });

  // `npm install` with the submodule empty can remove these entries from the
  // working copy; pr-lockfile-check guards the committed file. What only
  // Mojishell's own tests need may be nested: no build here takes it in.
  it.skipIf(here === 'empty')('holds the Mojishell workspaces, nothing we ship nested', () => {
    const vendor = paths.filter(p => p.startsWith('vendor/mojishell/'));
    expect(vendor.filter(p => !lock.packages[p].dev).sort()).toEqual([
      'vendor/mojishell/packages/contract',
      'vendor/mojishell/packages/core',
      'vendor/mojishell/packages/react',
    ]);
    const names = vendor.map(p => p.split('/node_modules/')[1]);
    expect(names.filter(name => /^(@types\/)?react(-dom)?$/.test(name))).toEqual([]);
  });
});

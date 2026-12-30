import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as real from '../index.js';
import * as standIn from '../unavailable.js';
import { mojishellPlugin, mojishellState } from '../vite.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');
const SEAM = '@classmoji/ui-components/mojishell';
const STAND_IN = path.resolve(import.meta.dirname, '../unavailable.js');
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

/** What the plugin answers for `source` in a browser or server environment. */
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
    expect(resolve(repoWith([...manifests, ...compiled]), 'client')).toBeNull();
  });

  it('gives the browser the stand-in when the submodule is empty', () => {
    expect(resolve(repoWith([]), 'client')).toBe(STAND_IN);
  });

  it('gives the server the stand-in either way', () => {
    expect(resolve(repoWith([]), 'server')).toBe(STAND_IN);
    expect(resolve(repoWith([...manifests, ...compiled]), 'server')).toBe(STAND_IN);
  });

  it('refuses a populated submodule that is not compiled', () => {
    expect(() => resolve(repoWith(manifests), 'client')).toThrow(/not compiled/);
  });

  it('leaves every other import alone', () => {
    const root = repoWith([]);
    expect(resolve(root, 'client', '@classmoji/ui-components')).toBeNull();
    expect(resolve(root, 'server', `${SEAM}/vite`)).toBeNull();
  });
});

describe('the stand-in', () => {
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
      'loadRunner',
      'preloadEditor',
    ]);
    for (const value of Object.values(mojishell)) expect(value).toBeTypeOf('function');
    expect(await mojishell.loadRunner()).toHaveProperty('createFrameRunnerClient');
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

  it('holds the Mojishell workspaces, with nothing nested under them', () => {
    const vendor = paths.filter(p => p.startsWith('vendor/mojishell/')).sort();
    expect(vendor).toEqual([
      'vendor/mojishell/packages/contract',
      'vendor/mojishell/packages/core',
      'vendor/mojishell/packages/react',
    ]);
  });
});

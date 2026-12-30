import { existsSync } from 'node:fs';
import path from 'node:path';

const SEAM = '@classmoji/ui-components/mojishell';
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const REAL = path.resolve(import.meta.dirname, 'index.js');

/**
 * The state of the `vendor/mojishell` submodule: `empty` (not fetched),
 * `uncompiled` (fetched, no `dist/`) or `ready`.
 *
 * @param {string} [root] the repo root
 * @returns {'empty' | 'uncompiled' | 'ready'}
 */
export function mojishellState(root = REPO_ROOT) {
  const packages = path.join(root, 'vendor/mojishell/packages');
  if (!existsSync(path.join(packages, 'react/package.json'))) return 'empty';
  const compiled = ['contract', 'core', 'react'].every(name =>
    existsSync(path.join(packages, name, 'dist/index.js'))
  );
  return compiled ? 'ready' : 'uncompiled';
}

/**
 * Vite plugin for an app that imports `@classmoji/ui-components/mojishell`.
 * That path is the stand-in (package.json `exports`); in browser code, with
 * the submodule populated, the plugin answers it with the real entry. Server
 * code keeps the stand-in: Mojishell runs only in a browser, and the images do
 * not hold it.
 *
 * A submodule that is populated but not compiled is an error here. An empty
 * one is not: it builds with the stand-in. The deploy jobs refuse that with
 * REQUIRE_MOJISHELL=1, which scripts/compile-mojishell.mjs reads.
 *
 * @param {{ root?: string }} [options]
 */
export function mojishellPlugin({ root } = {}) {
  let state;
  return {
    name: 'classmoji:mojishell',
    enforce: 'pre',
    configResolved() {
      state = mojishellState(root);
      if (state === 'uncompiled') {
        throw new Error(
          'vendor/mojishell is populated but not compiled. Run `node scripts/compile-mojishell.mjs`.'
        );
      }
    },
    resolveId(source) {
      if (source !== SEAM) return null;
      const browser = this.environment.config.consumer === 'client';
      return browser && state === 'ready' ? REAL : null;
    },
  };
}

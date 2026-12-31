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
 * The packages Mojishell imports, for the dev server to pre-bundle at its
 * start. Its editor and language packs load when an exercise is first drawn;
 * found only then, Vite bundles its dependencies again and reloads the page.
 * seam.test.ts checks this list against the compiled submodule.
 */
export const MOJISHELL_DEPENDENCIES = [
  '@codemirror/autocomplete',
  '@codemirror/commands',
  '@codemirror/lang-css',
  '@codemirror/lang-html',
  '@codemirror/lang-javascript',
  '@codemirror/lang-python',
  '@codemirror/lang-sql',
  '@codemirror/language',
  '@codemirror/lint',
  '@codemirror/search',
  '@codemirror/state',
  '@codemirror/view',
  '@lezer/highlight',
];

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
    config(_config, { command }) {
      if (command !== 'serve' || mojishellState(root) !== 'ready') return;
      return { optimizeDeps: { include: MOJISHELL_DEPENDENCIES } };
    },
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

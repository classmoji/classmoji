// `@classmoji/ui-components/mojishell`: the one place Classmoji imports
// Mojishell (the `vendor/mojishell` submodule) from. Nothing else in the repo
// may name an `@mojishell/*` package.
//
// That path is unavailable.js, a stand-in with the same exports. This file is
// what `mojishellPlugin` (vite.js) answers it with in browser code when the
// submodule is populated, so an app without the plugin in its Vite config has
// no exercises. Never import this file itself, inside ui-components either:
// use the package path, or the stand-in is bypassed.
//
// JavaScript, with hand-written types (index.d.ts), so the type check reads
// no `@mojishell/*` types and gives the same answer either way.

/** Whether code exercises can be offered and run in this build. */
export const mojishellAvailable = true;

/** Loads the editor, sandbox and styles, in a chunk of their own. */
export const loadMojishell = () => import('./load.js');

export { mojishellRelease } from './release.js';

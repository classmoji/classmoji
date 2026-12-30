// `@classmoji/ui-components/mojishell`: the one place Classmoji imports
// Mojishell (the `vendor/mojishell` submodule) from. Nothing else in the repo
// may name an `@mojishell/*` package.
//
// This is the version a browser build gets when the submodule is populated.
// When it is empty, and in every server build, `mojishellPlugin` (vite.js)
// answers this import with unavailable.js, which has the same exports. An app
// that imports this entry must have the plugin in its Vite config. The plugin
// matches the package path only: code inside ui-components imports it by that
// path too, never relatively, or it would bypass the stand-in.
//
// JavaScript, with hand-written types (index.d.ts), so the type check reads
// no `@mojishell/*` types and gives the same answer either way.

/** Whether code exercises can be offered and run in this build. */
export const mojishellAvailable = true;

/** Loads the editor, sandbox and styles, in a chunk of their own. */
export const loadMojishell = () => import('./load.js');

export { mojishellRelease } from './release.js';

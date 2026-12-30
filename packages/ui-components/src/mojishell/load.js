// What `loadMojishell()` (index.js) resolves to. Imported only from there, and
// only dynamically, so a page without an exercise fetches none of this.
import '@mojishell/react/styles.css';

export { Sandbox, preloadEditor } from '@mojishell/react';
// The lint rule does not follow `export *` in an ignored directory; the "with
// the submodule populated" tests check that these exports exist.
// oxlint-disable-next-line import/named
export { createSandboxRegistry, deckLevel } from '@mojishell/core';

/** The connection to the runner site; load it when a sandbox becomes live. */
export const loadRunner = () => import('@mojishell/core/runner');

/** Making and changing exercises (the starters among it): for authors only. */
export const loadAuthoring = () => import('@mojishell/contract/authoring');

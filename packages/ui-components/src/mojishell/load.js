// What `loadMojishell()` (index.js) resolves to. Imported only from there, and
// only dynamically, so a page without an exercise fetches none of this.
import '@mojishell/react/styles.css';

export { Sandbox, preloadEditor } from '@mojishell/react';
export { createSandboxRegistry } from '@mojishell/core';

/** The connection to the runner site; load it when a sandbox becomes live. */
export const loadRunner = () => import('@mojishell/core/runner');

// Types for index.js and its stand-in, unavailable.js. Written by hand and
// importing nothing from `@mojishell/*`, so the type check is the same whether
// or not the submodule is populated. Add to it what Classmoji uses.
import type { ComponentType } from 'react';

/** What `loadMojishell()` resolves to (load.js). */
export interface MojishellModule {
  Sandbox: ComponentType<Record<string, unknown>>;
  /** Fetches the editor's code before a sandbox mounts. */
  preloadEditor: (path?: string, template?: string) => void;
  createSandboxRegistry: (options: Record<string, unknown>) => unknown;
  loadRunner: () => Promise<Record<string, unknown>>;
}

/**
 * Whether code exercises can be offered and run in this build. Always false in
 * server code, so do not let it change what is rendered before hydration.
 */
export const mojishellAvailable: boolean;

/** Rejects when `mojishellAvailable` is false. */
export const loadMojishell: () => Promise<MojishellModule>;

/** The runner release this build talks to (release.js); null while there is no record. */
export const mojishellRelease: null;

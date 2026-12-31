// Types for index.js and its stand-in, unavailable.js. Written by hand and
// importing nothing from `@mojishell/*`, so the type check is the same whether
// or not the submodule is populated. Add to it what Classmoji uses.
import type { ComponentType } from 'react';

export type MojishellFileRole = 'starter' | 'support' | 'hidden' | 'read-only';

export interface MojishellFile {
  path: string;
  content: string;
  role: MojishellFileRole;
}

/** An exercise in Mojishell's format: what Classmoji reads of it. */
export interface MojishellExercise {
  id: string;
  revision: number;
  title: string;
  instructions?: string;
  /** Set for a web page, which has a preview. */
  template?: string;
  files: MojishellFile[];
  /** The file that runs; a web page starts from its index.html without one. */
  entry?: string;
  tabOrder?: string[];
  /** The file that makes a SQL exercise's tables; never open to edit in a sandbox. */
  seed?: string;
  display?: { layout?: string } & Record<string, unknown>;
  [field: string]: unknown;
}

export interface MojishellProblem {
  field: string;
  /** A sentence for the author. It may quote the input: show it as text. */
  message: string;
  /** The file's path, when the problem is with one file. */
  file?: string;
}

export type MojishellResult =
  | { ok: true; exercise: MojishellExercise }
  | { ok: false; problems: MojishellProblem[] };

export type MojishellFileChange =
  | { type: 'add'; path: string; content?: string; role?: MojishellFileRole }
  | { type: 'remove'; path: string }
  | { type: 'rename'; path: string; to: string }
  | { type: 'change'; path: string; content?: string; role?: MojishellFileRole };

export interface MojishellEdit {
  title?: string;
  instructions?: string | null;
  files?: MojishellFileChange[];
  entry?: string;
  display?: { layout?: string | null };
}

export type MojishellStarter =
  | 'web'
  | 'web-ts'
  | 'react'
  | 'react-ts'
  | 'javascript'
  | 'python'
  | 'sql';

/** What `loadAuthoring()` resolves to. */
export interface MojishellAuthoring {
  STARTER_KINDS: MojishellStarter[];
  createExercise(kind: MojishellStarter, options?: { title?: string }): MojishellResult;
  normaliseExercise(input: unknown): MojishellResult;
  editExercise(exercise: unknown, edit: MojishellEdit): MojishellResult;
}

/** The sandboxes of one page and the runner connection they share. */
export interface MojishellRegistry {
  get(id: string): { getFiles(): Record<string, string> } | undefined;
  /**
   * Deletes the code kept on this device for `user`, and stops every sandbox
   * of theirs in the document, in any registry, from saving again.
   */
  clearUserSaves(user: string): void;
}

/** Where a sandbox is in a deck: only `current` runs on its own. */
export type MojishellLive = 'current' | 'near' | 'dormant';

export interface MojishellSandboxProps {
  registry: MojishellRegistry;
  exercise: unknown;
  options: { id?: string; user?: string | null };
  theme?: string;
  surface?: 'page' | 'slides';
  live?: MojishellLive;
  className?: string;
}

/** What `loadMojishell()` resolves to (load.js). */
export interface MojishellModule {
  Sandbox: ComponentType<MojishellSandboxProps>;
  /** Fetches the editor's code before a sandbox mounts. */
  preloadEditor: (path?: string, template?: string) => void;
  createSandboxRegistry: (options: { runner: () => Promise<unknown> }) => MojishellRegistry;
  /** The level of the sandboxes on slide `slide` (an index). */
  deckLevel: (slide: number, view: { current: number; overview?: boolean }) => MojishellLive;
  loadRunner: () => Promise<{
    createFrameRunnerClient(options: {
      release: { id: string; site: string; preview: string };
      tokens: () => Promise<string>;
    }): unknown;
  }>;
  loadAuthoring: () => Promise<MojishellAuthoring>;
}

/**
 * Whether code exercises can be offered and run in this build. Always false in
 * server code, so do not let it change what is rendered before hydration.
 */
export const mojishellAvailable: boolean;

/** Rejects when `mojishellAvailable` is false. */
export const loadMojishell: () => Promise<MojishellModule>;

/** The runner release this build was made with and its sites (release.js); null in the stand-in. */
export const mojishellRelease: { id: string; site: string; preview: string } | null;

import {
  loadMojishell,
  mojishellAvailable,
  mojishellRelease,
  type MojishellModule,
  type MojishellRegistry,
} from '@classmoji/ui-components/mojishell';

/** What a page or deck needs to run its exercises. Its server decides whether to give one. */
export interface CodeExerciseRunner {
  /** The runner release to ask for; null = this build's own, where these sites serve it. */
  release: string | null;
  site: string;
  preview: string;
  /** This deployment's own apps, the only sites the runner lets hold its frame. */
  origins: string[];
  /** Answers `{ token }` to whoever may view this page or deck. */
  tokenUrl: string;
  /** Where each reader's own code is kept on their device; null = signed out, kept nowhere. */
  user: string | null;
}

/** The release to ask `runner` for. This build's own is served only by the sites in its record. */
const releaseOf = ({ release, site, preview }: CodeExerciseRunner): string | null => {
  if (release !== null) return release;
  const built = mojishellRelease;
  return built?.site === site && built.preview === preview ? built.id : null;
};

/**
 * Whether another site holds this document in a frame, at any depth: the browser
 * would then refuse the runner's. One that cannot tell (Firefox) finds out by trying.
 */
const framedElsewhere = ({ origins }: CodeExerciseRunner): boolean =>
  Array.from(window.location.ancestorOrigins ?? []).some(origin => !origins.includes(origin));

/** Whether exercises run here. False on a server: it must not change the first render. */
export const canRun = (runner: CodeExerciseRunner | null): runner is CodeExerciseRunner =>
  mojishellAvailable && runner !== null && releaseOf(runner) !== null && !framedElsewhere(runner);

async function fetchToken(url: string): Promise<string> {
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`No token for code exercises (${response.status})`);
  const { token } = (await response.json()) as { token: string };
  return token;
}

/**
 * One registry per runner for the life of the document: its connection may be
 * made only once, and exercises on a page share it. A document moves between
 * pages without a reload, so the token address is the latest page's.
 */
const registries = new Map<string, MojishellRegistry>();
const tokenUrls = new Map<string, string>();

export function registryFor(
  mojishell: MojishellModule,
  runner: CodeExerciseRunner
): MojishellRegistry {
  const { site, preview, tokenUrl } = runner;
  const id = releaseOf(runner) ?? '';
  const key = JSON.stringify([id, site, preview]);
  tokenUrls.set(key, tokenUrl);
  let registry = registries.get(key);
  if (!registry) {
    registry = mojishell.createSandboxRegistry({
      runner: async () =>
        (await mojishell.loadRunner()).createFrameRunnerClient({
          release: { id, site, preview },
          tokens: () => fetchToken(tokenUrls.get(key) ?? tokenUrl),
        }),
    });
    registries.set(key, registry);
  }
  return registry;
}

let loading: Promise<MojishellModule> | null = null;

/** Mojishell, fetched once; a failed fetch is tried again by the next call. */
export function loadOnce(): Promise<MojishellModule> {
  loading ??= loadMojishell().catch(error => {
    loading = null;
    throw error;
  });
  return loading;
}

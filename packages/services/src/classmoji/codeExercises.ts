/**
 * `@classmoji/services/code-exercises` — SERVER-ONLY: where code exercises run
 * and the tokens that let a browser run them.
 *
 * Code runs on a runner site of its own. A browser may use it with a token
 * signed here: a few minutes long, naming the Classmoji origins that may hold
 * the frame and nothing about the person. The runner checks it against the
 * public key set the webapp serves (`/code-exercises/jwks.json`).
 *
 * A deployment has a runner when all four are set:
 *  - `MOJISHELL_RUNNER_URL`    the runner site; also the tokens' audience
 *  - `MOJISHELL_PREVIEW_URL`   the site a web page exercise is shown on
 *  - `MOJISHELL_TOKEN_ISSUER`  the issuer the runner expects
 *  - `MOJISHELL_TOKEN_KEY`     the signing key: a private Ed25519 JWK with a `kid`
 *
 * In development `MOJISHELL_RUNNER_RECORD` names the record file the local
 * runner writes instead (vendor/mojishell/scripts/local-runner.mjs). It is read
 * each time, since a restarted runner may have other keys, and never when
 * NODE_ENV is production.
 *
 * Nothing here imports Mojishell: server images do not hold it.
 */

import { readFileSync } from 'node:fs';
import { SignJWT, importJWK, type JWK } from 'jose';

type Env = Record<string, string | undefined>;

/** The version of the message format between page and runner the tokens name. */
export const CODE_EXERCISE_CONTRACT_VERSION = 1;

/** How long a token is good for. The runner refuses more than ten minutes. */
export const CODE_EXERCISE_TOKEN_SECONDS = 5 * 60;

/** The most origins one token may name. */
const MAX_ORIGINS = 16;

/** What a browser needs to know to find the runner. Nothing in it is secret. */
export interface CodeExerciseRunnerInfo {
  /** The runner release to ask for; null = the one this build was made with. */
  release: string | null;
  site: string;
  preview: string;
}

export interface CodeExerciseRunner extends CodeExerciseRunnerInfo {
  issuer: string;
  contractVersion: number;
  /** The origins a token names: this deployment's own apps. */
  origins: string[];
  privateJwk: JWK;
  kid: string;
}

function originOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

function ownOrigins(env: Env): string[] {
  const origins = [env.WEBAPP_URL, env.PAGES_URL, env.SLIDES_URL]
    .map(originOf)
    .filter((origin): origin is string => origin !== null);
  return [...new Set(origins)].slice(0, MAX_ORIGINS);
}

function isSigningKey(jwk: unknown): jwk is JWK {
  const key = jwk as JWK | null;
  return (
    typeof key === 'object' &&
    key !== null &&
    key.kty === 'OKP' &&
    key.crv === 'Ed25519' &&
    typeof key.x === 'string' &&
    typeof key.d === 'string'
  );
}

/** The local runner's record (development only), or null when it cannot be used. */
function runnerFromRecord(file: string, env: Env): CodeExerciseRunner | null {
  try {
    const record = JSON.parse(readFileSync(file, 'utf8'));
    const site = originOf(record.runner);
    const preview = originOf(record.preview);
    if (record.format !== 1 || record.dev !== true || !site || !preview) return null;
    const { privateJwk } = JSON.parse(readFileSync(record.token.keyFile, 'utf8'));
    if (!isSigningKey(privateJwk) || typeof record.token.kid !== 'string') return null;
    const hosts: unknown[] = Array.isArray(record.hosts) ? record.hosts : [];
    // The runner refuses a token naming an origin it was not started with.
    const origins = ownOrigins(env).filter(origin => hosts.includes(origin));
    if (origins.length === 0) return null;
    return {
      release: String(record.release),
      site,
      preview,
      issuer: String(record.token.issuer),
      contractVersion: Number(record.contractVersion),
      origins,
      privateJwk,
      kid: record.token.kid,
    };
  } catch {
    // No local runner has been started, or its files are gone.
    return null;
  }
}

/** The runner this deployment is set up with, or null when it has none. */
export function resolveCodeExerciseRunner(env: Env = process.env): CodeExerciseRunner | null {
  const site = originOf(env.MOJISHELL_RUNNER_URL);
  const preview = originOf(env.MOJISHELL_PREVIEW_URL);
  const issuer = env.MOJISHELL_TOKEN_ISSUER?.trim();
  const key = env.MOJISHELL_TOKEN_KEY?.trim();
  if (site && preview && issuer && key) {
    let privateJwk: unknown;
    try {
      privateJwk = JSON.parse(key);
    } catch {
      return null;
    }
    const origins = ownOrigins(env);
    if (!isSigningKey(privateJwk) || !privateJwk.kid || origins.length === 0) return null;
    return {
      release: null,
      site,
      preview,
      issuer,
      contractVersion: CODE_EXERCISE_CONTRACT_VERSION,
      origins,
      privateJwk,
      kid: privateJwk.kid,
    };
  }

  const record = env.MOJISHELL_RUNNER_RECORD?.trim();
  if (record && env.NODE_ENV !== 'production') return runnerFromRecord(record, env);
  return null;
}

/** Whether this deployment has a runner: the class setting is shown only then. */
export const codeExercisesConfigured = (env: Env = process.env): boolean =>
  resolveCodeExerciseRunner(env) !== null;

/**
 * The pages an app opens when it signs someone out, so that the code they kept
 * on the device is deleted (`clearSavedCodeAt`): the pages and slides apps each
 * have their own. None without a runner, when no code is kept.
 */
export function savedCodeUrls(env: Env = process.env): string[] {
  if (!codeExercisesConfigured(env)) return [];
  return [env.PAGES_URL, env.SLIDES_URL]
    .map(originOf)
    .filter(origin => origin !== null)
    .map(origin => `${origin}/code-exercises/signed-out`);
}

/**
 * What the browser is told when a class's exercises may run, else null: the
 * deployment has a runner, the class has the switch on, and the reader is not
 * in an LMS session (whose frames the runner does not accept).
 */
export function codeExerciseRunnerFor(
  classroom: { code_exercises_enabled?: boolean | null } | null | undefined,
  { confined = false }: { confined?: boolean } = {},
  env: Env = process.env
): CodeExerciseRunnerInfo | null {
  if (classroom?.code_exercises_enabled !== true || confined) return null;
  const runner = resolveCodeExerciseRunner(env);
  return runner && { release: runner.release, site: runner.site, preview: runner.preview };
}

/** Signs a token for one runner frame. The caller has checked who is asking. */
export async function signCodeExerciseToken(
  runner: CodeExerciseRunner,
  now: Date = new Date()
): Promise<string> {
  const issuedAt = Math.floor(now.getTime() / 1000);
  const key = await importJWK(runner.privateJwk, 'Ed25519');
  return new SignJWT({
    ori: runner.origins,
    net: 'closed',
    ver: runner.contractVersion,
  })
    .setProtectedHeader({ alg: 'Ed25519', typ: 'mojishell-browser+jwt', kid: runner.kid })
    .setIssuer(runner.issuer)
    .setAudience(runner.site)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + CODE_EXERCISE_TOKEN_SECONDS)
    .sign(key);
}

/** The public half of the signing key, as a key set. Empty without a runner. */
export function codeExerciseKeySet(env: Env = process.env): { keys: JWK[] } {
  const runner = resolveCodeExerciseRunner(env);
  if (!runner) return { keys: [] };
  const { kty, crv, x } = runner.privateJwk;
  return { keys: [{ kty, crv, x, kid: runner.kid, alg: 'Ed25519', use: 'sig' }] };
}

/** The answer of a token route: never kept by a browser or a proxy. */
const NO_STORE = { 'cache-control': 'private, no-store' };

/**
 * A token route's answer, after its own access check: 403 when the class's
 * exercises may not run here, else `{ token }`.
 */
export async function codeExerciseTokenResponse(
  classroom: { code_exercises_enabled?: boolean | null } | null | undefined,
  { confined = false }: { confined?: boolean } = {},
  env: Env = process.env
): Promise<Response> {
  const runner = resolveCodeExerciseRunner(env);
  if (!runner || !codeExerciseRunnerFor(classroom, { confined }, env)) {
    return Response.json(
      { error: 'Code exercises are not available here.' },
      { status: 403, headers: NO_STORE }
    );
  }
  return Response.json({ token: await signCodeExerciseToken(runner) }, { headers: NO_STORE });
}

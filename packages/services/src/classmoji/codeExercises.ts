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
 * and `WEBAPP_URL`, `PAGES_URL` and `SLIDES_URL` name the three apps. One that
 * is wrong counts as no runner, and the log says which.
 *
 * To change the key without a gap, `MOJISHELL_TOKEN_OTHER_KEYS` holds public
 * keys (a JSON list of JWKs) that are published and never sign. The signing key
 * may be listed too, so each step changes one variable:
 *  1. list the public halves of the signing key and the next one, in every app;
 *  2. wait until no cache holds the older key set (an hour, its `max-age`);
 *  3. make the next key `MOJISHELL_TOKEN_KEY`;
 *  4. ten minutes after every app runs with that, empty the list: the last
 *     key's tokens have expired by then (`CODE_EXERCISE_TOKEN_SECONDS`), also
 *     by a clock that is a little behind.
 *
 * In development `MOJISHELL_RUNNER_RECORD` names the record file the local
 * runner writes instead (vendor/mojishell/scripts/local-runner.mjs). It is read
 * each time, since a restarted runner may have other keys, and never when
 * NODE_ENV is production.
 *
 * Nothing here imports Mojishell: the webapp's image does not hold it.
 */

import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SignJWT, importJWK, type JWK } from 'jose';

type Env = Record<string, string | undefined>;

/** The version of the message format between page and runner the tokens name. */
export const CODE_EXERCISE_CONTRACT_VERSION = 1;

/** How long a token is good for. The runner refuses more than ten minutes. */
export const CODE_EXERCISE_TOKEN_SECONDS = 5 * 60;

/** The most origins one token may name, for the runner. */
const MAX_ORIGINS = 8;

/** The most keys the runner takes in one published set. */
const MAX_KEYS = 16;

/** What the runner takes as a key id; one starting `dev-` only from a development key set. */
const KEY_ID = /^(?!dev-)[A-Za-z0-9_-]{1,64}$/;

/** What a browser needs to know to find the runner. Nothing in it is secret. */
export interface CodeExerciseRunnerInfo {
  /** The runner release to ask for; null = the one this build was made with. */
  release: string | null;
  site: string;
  preview: string;
  /** The origins a token names: this deployment's own apps, which may hold the frame. */
  origins: string[];
}

export interface CodeExerciseRunner extends CodeExerciseRunnerInfo {
  issuer: string;
  contractVersion: number;
  privateJwk: JWK;
  kid: string;
  /** Published beside the signing key: the next one, or the last. */
  otherKeys: { x: string; kid: string }[];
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

/** This deployment's own apps, which may hold the runner's frame. */
const APPS = ['WEBAPP_URL', 'PAGES_URL', 'SLIDES_URL'] as const;

function ownOrigins(env: Env): string[] {
  const origins = APPS.map(name => originOf(env[name])).filter(
    (origin): origin is string => origin !== null
  );
  return [...new Set(origins)].slice(0, MAX_ORIGINS);
}

function isPublicKey(jwk: unknown): jwk is JWK & { x: string } {
  const key = jwk as JWK | null;
  return (
    typeof key === 'object' &&
    key !== null &&
    key.kty === 'OKP' &&
    key.crv === 'Ed25519' &&
    typeof key.x === 'string' &&
    /^[A-Za-z0-9_-]{43}$/.test(key.x)
  );
}

/** A whole private key, whose public half is its own. */
function isSigningKey(jwk: unknown): jwk is JWK & { x: string } {
  if (!isPublicKey(jwk) || typeof jwk.d !== 'string') return false;
  try {
    const { kty, crv, x, d } = jwk;
    const key = createPrivateKey({ key: { kty, crv, x, d }, format: 'jwk' });
    return createPublicKey(key).export({ format: 'jwk' }).x === x;
  } catch {
    return false;
  }
}

const isKeyId = (kid: unknown): kid is string => typeof kid === 'string' && KEY_ID.test(kid);

function parsed(json: string | undefined): unknown {
  try {
    return JSON.parse(json ?? '');
  } catch {
    return null;
  }
}

/**
 * The further public keys, without the signing key when it is listed too; null
 * when the runner would not take the set: one id for two keys, or too many.
 */
function otherKeysFrom(
  json: string | undefined,
  signing: { x: string; kid: string } | null
): { x: string; kid: string }[] | null {
  if (!json?.trim()) return [];
  const list = parsed(json);
  if (!Array.isArray(list)) return null;
  const keys = new Map<string, string>(signing ? [[signing.kid, signing.x]] : []);
  for (const key of list) {
    if (!isPublicKey(key) || !isKeyId(key.kid)) return null;
    if ((keys.get(key.kid) ?? key.x) !== key.x) return null;
    keys.set(key.kid, key.x);
  }
  if (keys.size > MAX_KEYS) return null;
  if (signing) keys.delete(signing.kid);
  return [...keys].map(([kid, x]) => ({ x, kid }));
}

const said = new Set<string>();
/** Says once per process which variables keep the runner off; never a value. */
function sayWrong(names: string[]) {
  const line = names.join(', ');
  if (said.has(line)) return;
  said.add(line);
  console.error(`Code exercises are off. Missing or malformed: ${line}`);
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
      otherKeys: [],
    };
  } catch {
    // No local runner has been started, or its files are gone.
    return null;
  }
}

const SETTINGS = [
  'MOJISHELL_RUNNER_URL',
  'MOJISHELL_PREVIEW_URL',
  'MOJISHELL_TOKEN_ISSUER',
  'MOJISHELL_TOKEN_KEY',
] as const;

/** The deployed runner. Everything the runner would refuse a token for is refused here. */
function runnerFromSettings(env: Env): CodeExerciseRunner | null {
  const address = (name: string) => {
    const origin = originOf(env[name]);
    return origin?.startsWith('http:') && env.NODE_ENV === 'production' ? null : origin;
  };
  const site = address('MOJISHELL_RUNNER_URL');
  const preview = address('MOJISHELL_PREVIEW_URL');
  const issuer = env.MOJISHELL_TOKEN_ISSUER?.trim();
  const key = parsed(env.MOJISHELL_TOKEN_KEY);
  const privateJwk = isSigningKey(key) ? key : null;
  const kid = isKeyId(privateJwk?.kid) ? privateJwk.kid : null;
  const otherKeys = otherKeysFrom(
    env.MOJISHELL_TOKEN_OTHER_KEYS,
    privateJwk && kid ? { x: privateJwk.x, kid } : null
  );
  if (site && preview && issuer && privateJwk && kid && otherKeys && APPS.every(address)) {
    return {
      release: null,
      site,
      preview,
      issuer,
      contractVersion: CODE_EXERCISE_CONTRACT_VERSION,
      origins: ownOrigins(env),
      privateJwk,
      kid,
      otherKeys,
    };
  }
  sayWrong([
    ...(site ? [] : ['MOJISHELL_RUNNER_URL']),
    ...(preview ? [] : ['MOJISHELL_PREVIEW_URL']),
    ...(issuer ? [] : ['MOJISHELL_TOKEN_ISSUER']),
    ...(kid ? [] : ['MOJISHELL_TOKEN_KEY']),
    ...(otherKeys ? [] : ['MOJISHELL_TOKEN_OTHER_KEYS']),
    ...APPS.filter(name => !address(name)),
  ]);
  return null;
}

/** The runner this deployment is set up with, or null when it has none. */
export function resolveCodeExerciseRunner(env: Env = process.env): CodeExerciseRunner | null {
  if (SETTINGS.some(name => env[name]?.trim())) return runnerFromSettings(env);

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
 * have their own. None without a runner, when no code is kept. The addresses
 * are all it needs: an app that only signs people out has no signing key.
 */
export function savedCodeUrls(env: Env = process.env): string[] {
  const local = env.NODE_ENV !== 'production' && env.MOJISHELL_RUNNER_RECORD?.trim();
  if (!originOf(env.MOJISHELL_RUNNER_URL) && !local) return [];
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
  if (!runner) return null;
  const { release, site, preview, origins } = runner;
  return { release, site, preview, origins };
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

/** The keys tokens may be signed with, public halves only. Empty without a runner. */
export function codeExerciseKeySet(env: Env = process.env): { keys: JWK[] } {
  const runner = resolveCodeExerciseRunner(env);
  if (!runner) return { keys: [] };
  return {
    keys: [{ x: runner.privateJwk.x, kid: runner.kid }, ...runner.otherKeys].map(({ x, kid }) => ({
      kty: 'OKP',
      crv: 'Ed25519',
      x,
      kid,
      alg: 'Ed25519',
      use: 'sig',
    })),
  };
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

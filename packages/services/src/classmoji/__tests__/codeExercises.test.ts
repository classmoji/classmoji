/**
 * Where code exercises run, and the tokens for it: which environments count as
 * having a runner, that a token verifies against the published key set and
 * holds only what the runner accepts, and when a class gets one.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  codeExerciseKeySet,
  codeExerciseRunnerFor,
  codeExerciseTokenResponse,
  codeExercisesConfigured,
  resolveCodeExerciseRunner,
  savedCodeUrls,
  signCodeExerciseToken,
} from '../codeExercises.ts';

let privateJwk: JWK;
let dir: string;

const APPS = {
  WEBAPP_URL: 'https://app.example.test',
  PAGES_URL: 'https://pages.example.test/',
  SLIDES_URL: 'https://slides.example.test',
};

const deployed = () => ({
  ...APPS,
  NODE_ENV: 'production',
  MOJISHELL_RUNNER_URL: 'https://runner.test',
  MOJISHELL_PREVIEW_URL: 'https://preview.test',
  MOJISHELL_TOKEN_ISSUER: 'example',
  MOJISHELL_TOKEN_KEY: JSON.stringify({ ...privateJwk, kid: 'key-1' }),
});

beforeAll(async () => {
  const pair = await generateKeyPair('Ed25519', { extractable: true });
  privateJwk = await exportJWK(pair.privateKey);
  dir = mkdtempSync(path.join(tmpdir(), 'code-exercises-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('signing out', () => {
  it('opens the pages and slides apps, where there is a runner', () => {
    expect(savedCodeUrls(deployed())).toEqual([
      'https://pages.example.test/code-exercises/signed-out',
      'https://slides.example.test/code-exercises/signed-out',
    ]);
    expect(savedCodeUrls({ ...APPS })).toEqual([]);
  });
});

describe('the deployment', () => {
  it('has a runner only with all four values', () => {
    expect(codeExercisesConfigured(deployed())).toBe(true);
    expect(codeExercisesConfigured({ ...APPS })).toBe(false);
    for (const name of [
      'MOJISHELL_RUNNER_URL',
      'MOJISHELL_PREVIEW_URL',
      'MOJISHELL_TOKEN_ISSUER',
      'MOJISHELL_TOKEN_KEY',
    ]) {
      expect(codeExercisesConfigured({ ...deployed(), [name]: '' }), name).toBe(false);
    }
  });

  it.each([
    ['not JSON', 'nonsense'],
    ['a public key', JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'abc', kid: 'k' })],
    ['a key of another kind', JSON.stringify({ kty: 'RSA', n: 'a', e: 'b', d: 'c', kid: 'k' })],
  ])('has none when the key is %s', (_name, key) => {
    expect(codeExercisesConfigured({ ...deployed(), MOJISHELL_TOKEN_KEY: key })).toBe(false);
    expect(codeExerciseKeySet({ ...deployed(), MOJISHELL_TOKEN_KEY: key })).toEqual({ keys: [] });
  });
});

describe('a token', () => {
  it('verifies against the published key set and names origins, never a person', async () => {
    const env = deployed();
    const token = await signCodeExerciseToken(resolveCodeExerciseRunner(env)!);
    const { payload, protectedHeader } = await jwtVerify(
      token,
      createLocalJWKSet(codeExerciseKeySet(env)),
      { issuer: 'example', audience: 'https://runner.test', typ: 'mojishell-browser+jwt' }
    );
    expect(protectedHeader).toEqual({
      alg: 'Ed25519',
      typ: 'mojishell-browser+jwt',
      kid: 'key-1',
    });
    expect(Object.keys(payload).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'net', 'ori', 'ver']);
    expect(payload.ori).toEqual([
      'https://app.example.test',
      'https://pages.example.test',
      'https://slides.example.test',
    ]);
    expect(payload.net).toBe('closed');
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(600);
  });

  it('publishes no private member', () => {
    const { keys } = codeExerciseKeySet(deployed());
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toHaveProperty('d');
  });
});

describe('a class', () => {
  const on = { code_exercises_enabled: true };

  it('runs exercises only with the switch on, a runner, and outside an LMS session', () => {
    const env = deployed();
    expect(codeExerciseRunnerFor(on, {}, env)).toEqual({
      release: null,
      site: 'https://runner.test',
      preview: 'https://preview.test',
    });
    expect(codeExerciseRunnerFor({ code_exercises_enabled: false }, {}, env)).toBeNull();
    expect(codeExerciseRunnerFor({}, {}, env)).toBeNull();
    expect(codeExerciseRunnerFor(null, {}, env)).toBeNull();
    expect(codeExerciseRunnerFor(on, { confined: true }, env)).toBeNull();
    expect(codeExerciseRunnerFor(on, {}, { ...APPS })).toBeNull();
  });

  it('gets a token under the same rule, never stored', async () => {
    const env = deployed();
    const given = await codeExerciseTokenResponse(on, {}, env);
    expect(given.status).toBe(200);
    expect(given.headers.get('cache-control')).toBe('private, no-store');
    expect(typeof (await given.json()).token).toBe('string');

    for (const refused of [
      await codeExerciseTokenResponse({ code_exercises_enabled: false }, {}, env),
      await codeExerciseTokenResponse(on, { confined: true }, env),
      await codeExerciseTokenResponse(on, {}, { ...APPS }),
    ]) {
      expect(refused.status).toBe(403);
      expect(await refused.json()).not.toHaveProperty('token');
    }
  });
});

describe("the local runner's record", () => {
  const LOCAL = {
    WEBAPP_URL: 'http://localhost:3020',
    PAGES_URL: 'http://localhost:7120',
    SLIDES_URL: 'http://localhost:6520',
  };
  const writeRecord = (change: Record<string, unknown> = {}) => {
    const keyFile = path.join(dir, 'key.json');
    writeFileSync(keyFile, JSON.stringify({ privateJwk }));
    const file = path.join(dir, 'record.json');
    writeFileSync(
      file,
      JSON.stringify({
        format: 1,
        dev: true,
        release: 'abc123',
        contractVersion: 1,
        runner: 'http://127.0.0.1:8900',
        preview: 'http://[::1]:8901',
        hosts: ['http://localhost:3020', 'http://localhost:7120'],
        token: { issuer: 'dev', kid: 'dev-key', keyFile },
        ...change,
      })
    );
    return file;
  };

  it('gives the runner, with only the origins it was started for', () => {
    const env = { ...LOCAL, NODE_ENV: 'development', MOJISHELL_RUNNER_RECORD: writeRecord() };
    expect(resolveCodeExerciseRunner(env)).toMatchObject({
      release: 'abc123',
      site: 'http://127.0.0.1:8900',
      issuer: 'dev',
      kid: 'dev-key',
      origins: ['http://localhost:3020', 'http://localhost:7120'],
    });
  });

  it('is never read in production', () => {
    const env = { ...LOCAL, NODE_ENV: 'production', MOJISHELL_RUNNER_RECORD: writeRecord() };
    expect(resolveCodeExerciseRunner(env)).toBeNull();
  });

  it('counts for nothing when missing or not a development record', () => {
    const env = { ...LOCAL, NODE_ENV: 'development' };
    const at = (file: string) =>
      resolveCodeExerciseRunner({ ...env, MOJISHELL_RUNNER_RECORD: file });
    expect(at(path.join(dir, 'none.json'))).toBeNull();
    expect(at(writeRecord({ dev: false }))).toBeNull();
    expect(at(writeRecord({ hosts: ['http://localhost:1'] }))).toBeNull();
  });
});

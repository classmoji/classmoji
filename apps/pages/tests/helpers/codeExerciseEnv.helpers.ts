import { generateKeyPairSync } from 'node:crypto';

const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });

/** The variables of a deployment with a code exercise runner. */
export const RUNNER_ENV: Record<string, string> = {
  WEBAPP_URL: 'https://app.example.test',
  PAGES_URL: 'https://pages.example.test',
  SLIDES_URL: 'https://slides.example.test',
  MOJISHELL_RUNNER_URL: 'https://runner.test',
  MOJISHELL_PREVIEW_URL: 'https://preview.test',
  MOJISHELL_TOKEN_ISSUER: 'example',
  MOJISHELL_TOKEN_KEY: JSON.stringify({ ...key, kid: 'k' }),
};

const NAMES = [...Object.keys(RUNNER_ENV), 'MOJISHELL_TOKEN_OTHER_KEYS', 'MOJISHELL_RUNNER_RECORD'];
const before = Object.fromEntries(NAMES.map(name => [name, process.env[name]]));

function setEnv(values: Record<string, string | undefined>) {
  for (const name of NAMES) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** This process has a runner, or none, until `restoreRunner`. */
export const withRunner = () => setEnv(RUNNER_ENV);
export const withoutRunner = () => setEnv({});
export const restoreRunner = () => setEnv(before);

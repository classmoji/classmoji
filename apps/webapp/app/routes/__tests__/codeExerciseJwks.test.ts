/**
 * GET /code-exercises/jwks.json: the public halves of the keys that sign code
 * exercise tokens, readable from any origin, and never a private member.
 */

import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loader } from '../code-exercises.jwks[.]json/route.ts';

const newKey = (kid: string) => ({
  ...generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }),
  kid,
});

const setKeys = (key: string, others = '') => {
  const on = (value: string) => (key ? value : '');
  vi.stubEnv('WEBAPP_URL', 'https://app.example.test');
  vi.stubEnv('PAGES_URL', 'https://pages.example.test');
  vi.stubEnv('SLIDES_URL', 'https://slides.example.test');
  vi.stubEnv('MOJISHELL_RUNNER_URL', on('https://runner.test'));
  vi.stubEnv('MOJISHELL_PREVIEW_URL', on('https://preview.test'));
  vi.stubEnv('MOJISHELL_TOKEN_ISSUER', on('example'));
  vi.stubEnv('MOJISHELL_TOKEN_KEY', key);
  vi.stubEnv('MOJISHELL_TOKEN_OTHER_KEYS', others);
  vi.stubEnv('MOJISHELL_RUNNER_RECORD', '');
};
afterEach(() => vi.unstubAllEnvs());

describe('GET /code-exercises/jwks.json', () => {
  it('answers the public members of the signing key and the other keys, cacheable', async () => {
    const [signing, next] = [newKey('key-1'), newKey('key-2')];
    // A whole key given as another key: its private half is not published either.
    setKeys(JSON.stringify(signing), JSON.stringify([next]));

    const res = await loader();
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    const text = await res.text();
    const published = ({ x, kid }: { x?: string; kid: string }) => ({
      kty: 'OKP',
      crv: 'Ed25519',
      x,
      kid,
      alg: 'Ed25519',
      use: 'sig',
    });
    expect(JSON.parse(text)).toEqual({ keys: [published(signing), published(next)] });
    expect(text).not.toContain(signing.d);
    expect(text).not.toContain(next.d);
  });

  it('answers the signing key once when it is also listed among the others', async () => {
    const [signing, next] = [newKey('key-1'), newKey('key-2')];
    setKeys(JSON.stringify(signing), JSON.stringify([signing, next]));
    const { keys } = (await (await loader()).json()) as { keys: { kid: string }[] };
    expect(keys.map(key => key.kid)).toEqual(['key-1', 'key-2']);
  });

  it('is an empty set, not an error, without a runner or with a key that is none', async () => {
    for (const key of ['', 'not json', '{"kty":"OKP"}']) {
      setKeys(key);
      const res = await loader();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ keys: [] });
    }
  });
});

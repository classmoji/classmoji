/**
 * The signing key on a real database (ltiAgs.ts `signingKey`): of the tool
 * keys, the newest one that is already signing, not retired, and whose
 * private half opens under the current secret. A key not yet signing, one
 * retired, one with no private half and one sealed under another secret are
 * all passed over.
 *
 * `lti_tool_keys` is shared with other suites, so every key here signs from a
 * time long before any real key and is read at that time; each carries the
 * suite's suffix in its kid and is deleted in afterAll.
 *
 * Runs only against a local database that is not the shared dev one.
 */

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('signingKey (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const { signingKey } = await import('../ltiAgs.ts');
  const { sealPrivateJwk } = await import('../ltiToolKeySeal.ts');
  const db = getPrisma();
  const suite = `agskey-${randomBytes(4).toString('hex')}`;
  const NOW = new Date('2001-06-01T00:00:00Z');
  const at = (iso: string) => new Date(iso);

  const jwkPair = () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    return {
      public_jwk: publicKey.export({ format: 'jwk' }) as object,
      private_jwk: privateKey.export({ format: 'jwk' }) as Record<string, unknown>,
    };
  };
  const good = jwkPair();

  const key = async (
    tag: string,
    data: { signs_from: Date; retired_at?: Date | null; private_key?: string | null }
  ) => {
    const pair = tag === 'good' ? good : jwkPair();
    await db.ltiToolKey.create({
      data: {
        kid: `${suite}-${tag}`,
        public_jwk: pair.public_jwk,
        private_key:
          data.private_key === undefined ? sealPrivateJwk(pair.private_jwk) : data.private_key,
        signs_from: data.signs_from,
        retired_at: data.retired_at ?? null,
      },
    });
  };

  beforeAll(async () => {
    await key('good', {
      signs_from: at('2001-05-01T00:00:00Z'),
      retired_at: at('2001-08-01T00:00:00Z'),
    });
    await key('not-yet', { signs_from: at('2001-07-01T00:00:00Z') });
    await key('retired', {
      signs_from: at('2001-05-30T00:00:00Z'),
      retired_at: at('2001-05-31T00:00:00Z'),
    });
    await key('retired-exactly-now', { signs_from: at('2001-05-29T00:00:00Z'), retired_at: NOW });
    await key('no-private', { signs_from: at('2001-05-31T12:00:00Z'), private_key: null });
    await key('other-secret', {
      signs_from: at('2001-05-31T00:00:00Z'),
      private_key: sealPrivateJwk(jwkPair().private_jwk, 'an-earlier-secret-of-32-chars-or-more'),
    });
  });

  afterAll(async () => {
    await db.ltiToolKey.deleteMany({ where: { kid: { startsWith: suite } } });
  });

  it('passes over keys not yet signing, retired, without a private half or sealed under another secret', async () => {
    const chosen = await signingKey(NOW, db);
    expect(chosen?.kid).toBe(`${suite}-good`);
    expect(chosen?.jwk).toEqual(good.private_jwk);
  });

  it('a key signs from its signs_from on, and not before', async () => {
    expect((await signingKey(at('2001-07-01T00:00:00Z'), db))?.kid).toBe(`${suite}-not-yet`);
  });

  it('nothing signs before the first key', async () => {
    expect(await signingKey(at('2001-04-01T00:00:00Z'), db)).toBeNull();
  });
});

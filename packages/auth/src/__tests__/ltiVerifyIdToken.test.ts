/**
 * The launch's id_token check (`verifyIdToken`), each check failing on its
 * own, and the platform keys cache: an unknown kid or a failed signature
 * refetches the keys once, then not again until a minute has passed. Uses the
 * verifier's test seams (the keys fetch and the clock); no network.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT, type JWK, type KeyLike } from 'jose';
import { LtiFetchError } from '@classmoji/services/lti-fetch';
import {
  forgetPlatformKeys,
  IdTokenError,
  KEYS_REFETCH_MIN_MS,
  KEYS_STALE_MAX_MS,
  KEYS_TTL_MS,
  verifyIdToken,
} from '../lti/verifyIdToken.ts';

const ISS = 'https://lms.example';
const CLIENT_ID = 'client-1';
const NONCE = 'nonce-1';
const STAMP = 1_765_000_000_000;
let keysUrlSeq = 0;
const freshKeysUrl = () => `https://lms.example/jwks-${++keysUrlSeq}`;

let keyA: { privateKey: KeyLike; jwk: JWK };
let keyB: { privateKey: KeyLike; jwk: JWK };

async function makeKey(kid: string) {
  const pair = await generateKeyPair('RS256');
  return {
    privateKey: pair.privateKey,
    jwk: { ...(await exportJWK(pair.publicKey)), kid, alg: 'RS256', use: 'sig' },
  };
}

beforeAll(async () => {
  keyA = await makeKey('kid-a');
  keyB = await makeKey('kid-b');
});

afterEach(() => {
  vi.useRealTimers();
  forgetPlatformKeys();
});

interface TokenOptions {
  kid?: string;
  key?: KeyLike;
  iss?: string;
  aud?: string | string[];
  azp?: string;
  nonce?: string | null;
  iat?: number;
  exp?: number | null;
  sub?: string;
}

function token(options: TokenOptions = {}) {
  const now = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {};
  if (options.nonce !== null) claims.nonce = options.nonce ?? NONCE;
  if (options.azp !== undefined) claims.azp = options.azp;
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: options.kid ?? 'kid-a' })
    .setIssuer(options.iss ?? ISS)
    .setAudience(options.aud ?? CLIENT_ID)
    .setSubject(options.sub ?? 'sub-1')
    .setIssuedAt(options.iat ?? now);
  if (options.exp !== null) jwt.setExpirationTime(options.exp ?? now + 300);
  return jwt.sign(options.key ?? keyA.privateKey);
}

function verify(idToken: string, keys: JWK[] = [keyA.jwk], extra: { keysUrl?: string } = {}) {
  const fetchKeys = vi.fn(async () => ({ keys }));
  const promise = verifyIdToken({
    idToken,
    issuer: ISS,
    keysUrl: extra.keysUrl ?? freshKeysUrl(),
    stamp: STAMP,
    clientId: CLIENT_ID,
    nonce: NONCE,
    fetchKeys,
  });
  return { promise, fetchKeys };
}

const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof IdTokenError) return error.code;
    throw error;
  }
  return 'passed';
};

describe('verifyIdToken: each check failing on its own', () => {
  it('passes a well-formed token', async () => {
    const { promise } = verify(await token());
    await expect(promise).resolves.toMatchObject({ sub: 'sub-1', nonce: NONCE });
  });

  it('refuses a malformed token', async () => {
    expect(await refusal(verify('not-a-jwt').promise)).toBe('malformed');
    expect(await refusal(verify('a.b.c').promise)).toBe('malformed');
    expect(await refusal(verify(`${'x'.repeat(16_400)}.a.b`).promise)).toBe('malformed');
  });

  it('refuses any algorithm but RS256', async () => {
    const unsigned = new UnsecuredJWT({ nonce: NONCE })
      .setIssuer(ISS)
      .setAudience(CLIENT_ID)
      .setSubject('s')
      .setIssuedAt()
      .setExpirationTime('5m')
      .encode();
    expect(await refusal(verify(unsigned).promise)).toBe('bad_alg');
    const hs = await new SignJWT({ nonce: NONCE })
      .setProtectedHeader({ alg: 'HS256', kid: 'kid-a' })
      .setIssuer(ISS)
      .setAudience(CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('a-shared-secret-of-enough-length-000'));
    expect(await refusal(verify(hs).promise)).toBe('bad_alg');
  });

  it('refuses a signature by another key under a known kid', async () => {
    expect(await refusal(verify(await token({ key: keyB.privateKey })).promise)).toBe(
      'bad_signature'
    );
  });

  it('refuses an unknown kid', async () => {
    expect(await refusal(verify(await token({ kid: 'kid-x' })).promise)).toBe('no_key');
  });

  it('refuses another issuer', async () => {
    expect(await refusal(verify(await token({ iss: 'https://other.example' })).promise)).toBe(
      'bad_iss'
    );
  });

  it('refuses an audience without our client ID', async () => {
    expect(await refusal(verify(await token({ aud: 'someone-else' })).promise)).toBe('bad_aud');
    expect(await refusal(verify(await token({ aud: ['a', 'b'] })).promise)).toBe('bad_aud');
  });

  it('refuses an audience naming anyone besides our client ID, whatever azp says', async () => {
    for (const aud of [
      [CLIENT_ID, 'other'],
      ['other', CLIENT_ID],
    ]) {
      expect(await refusal(verify(await token({ aud })).promise)).toBe('bad_aud');
      expect(await refusal(verify(await token({ aud, azp: CLIENT_ID })).promise)).toBe('bad_aud');
    }
  });

  it('takes our client ID alone in a list', async () => {
    await expect(verify(await token({ aud: [CLIENT_ID] })).promise).resolves.toBeDefined();
    await expect(
      verify(await token({ aud: [CLIENT_ID], azp: CLIENT_ID })).promise
    ).resolves.toBeDefined();
  });

  it('refuses azp other than our client ID, and takes it or none', async () => {
    expect(await refusal(verify(await token({ azp: 'someone-else' })).promise)).toBe('bad_azp');
    expect(
      await refusal(verify(await token({ aud: [CLIENT_ID], azp: 'someone-else' })).promise)
    ).toBe('bad_azp');
    await expect(verify(await token({ azp: CLIENT_ID })).promise).resolves.toBeDefined();
  });

  it('refuses an expired token and one with no expiry', async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await refusal(verify(await token({ iat: now - 400, exp: now - 120 })).promise)).toBe(
      'expired'
    );
    expect(await refusal(verify(await token({ exp: null })).promise)).toBe('expired');
  });

  it('refuses an iat older than ten minutes or ahead of the clock', async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await refusal(verify(await token({ iat: now - 11 * 60 })).promise)).toBe('bad_iat');
    expect(await refusal(verify(await token({ iat: now + 10 * 60 })).promise)).toBe('bad_iat');
  });

  it('refuses a nonce other than the login state’s, or none', async () => {
    expect(await refusal(verify(await token({ nonce: 'other' })).promise)).toBe('bad_nonce');
    expect(await refusal(verify(await token({ nonce: null })).promise)).toBe('bad_nonce');
  });

  it('answers keys_unreachable when the keys fetch fails or holds no keys', async () => {
    const idToken = await token();
    const failing = verifyIdToken({
      idToken,
      issuer: ISS,
      keysUrl: freshKeysUrl(),
      stamp: STAMP,
      clientId: CLIENT_ID,
      nonce: NONCE,
      fetchKeys: async () => {
        throw new Error('down');
      },
    });
    expect(await refusal(failing)).toBe('keys_unreachable');
    expect(await refusal(verify(idToken, []).promise)).toBe('keys_unreachable');
    // The key-set check the platform save runs too (`ltiSigningKeys`): no
    // signing key in the set is no keys.
    const encOnly = { ...keyA.jwk, use: 'enc' } as JWK;
    expect(await refusal(verify(idToken, [encOnly], { keysUrl: freshKeysUrl() }).promise)).toBe(
      'keys_unreachable'
    );
  });
});

describe('the keys cache', () => {
  it('reuses fetched keys for later launches', async () => {
    const keysUrl = freshKeysUrl();
    const fetchKeys = vi.fn(async () => ({ keys: [keyA.jwk] }));
    const input = {
      issuer: ISS,
      keysUrl,
      stamp: STAMP,
      clientId: CLIENT_ID,
      nonce: NONCE,
      fetchKeys,
    };
    await verifyIdToken({ ...input, idToken: await token() });
    await verifyIdToken({ ...input, idToken: await token() });
    expect(fetchKeys).toHaveBeenCalledTimes(1);
  });

  it('keys fetched before a platform edit (a later stamp) are fetched again at once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T11:00:00Z'));
    const keysUrl = freshKeysUrl();
    let served: JWK[] = [keyA.jwk];
    const fetchKeys = vi.fn(async () => ({ keys: served }));
    const input = {
      issuer: ISS,
      keysUrl,
      stamp: Date.now() - 60 * 60 * 1000,
      clientId: CLIENT_ID,
      nonce: NONCE,
      fetchKeys,
    };
    await verifyIdToken({ ...input, idToken: await token() });
    expect(fetchKeys).toHaveBeenCalledTimes(1);

    // The edit, within the minute, moves the stamp past that fetch: the old
    // keys are not used, and the keys are fetched again once.
    vi.setSystemTime(Date.now() + 5_000);
    const edited = Date.now();
    vi.setSystemTime(Date.now() + 5_000);
    served = [keyB.jwk];
    expect(await refusal(verifyIdToken({ ...input, stamp: edited, idToken: await token() }))).toBe(
      'no_key'
    );
    expect(fetchKeys).toHaveBeenCalledTimes(2);
    const signedB = await token({ kid: 'kid-b', key: keyB.privateKey });
    await expect(
      verifyIdToken({ ...input, stamp: edited, idToken: signedB })
    ).resolves.toBeDefined();
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it('platforms sharing a keys URL share its fetch: alternating stamps fetch once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T11:30:00Z'));
    const keysUrl = freshKeysUrl();
    const fetchKeys = vi.fn(async () => ({ keys: [keyA.jwk] }));
    const base = { issuer: ISS, keysUrl, clientId: CLIENT_ID, nonce: NONCE, fetchKeys };
    const stampA = Date.now() - 2 * 60 * 1000;
    const stampB = Date.now() - 60 * 1000;
    for (let i = 0; i < 6; i++) {
      await verifyIdToken({ ...base, stamp: i % 2 ? stampB : stampA, idToken: await token() });
    }
    expect(fetchKeys).toHaveBeenCalledTimes(1);

    // One of them edited after that fetch: one fetch for the edit, then the
    // other platform's launches use the new keys too.
    vi.setSystemTime(Date.now() + 1_000);
    const editedA = Date.now();
    vi.setSystemTime(Date.now() + 1_000);
    for (let i = 0; i < 6; i++) {
      await verifyIdToken({ ...base, stamp: i % 2 ? stampB : editedA, idToken: await token() });
    }
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it('a fetch that finishes after a later one never replaces its keys', async () => {
    const keysUrl = freshKeysUrl();
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>(resolve => (releaseSlow = resolve));
    let calls = 0;
    const fetchKeys = vi.fn(async () => {
      // The first fetch (for the older stamp) answers last.
      if (++calls === 1) await slowGate;
      return { keys: [keyA.jwk] };
    });
    const base = { issuer: ISS, keysUrl, clientId: CLIENT_ID, nonce: NONCE, fetchKeys };
    const older = verifyIdToken({ ...base, stamp: STAMP, idToken: await token() });
    // A platform edit after that fetch started: the next launch fetches again.
    const edited = Date.now() + 60_000;
    await verifyIdToken({ ...base, stamp: edited, idToken: await token() });
    releaseSlow();
    await older;
    expect(fetchKeys).toHaveBeenCalledTimes(2);
    // The edited platform's launches still use the later fetch, with no
    // fetch of their own (the minute has not passed).
    await expect(
      verifyIdToken({ ...base, stamp: edited, idToken: await token() })
    ).resolves.toBeDefined();
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it('an unknown kid refetches once (a rotation is picked up), then waits out the minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
    const keysUrl = freshKeysUrl();
    let served: JWK[] = [keyA.jwk];
    const fetchKeys = vi.fn(async () => ({ keys: served }));
    const input = {
      issuer: ISS,
      keysUrl,
      stamp: STAMP,
      clientId: CLIENT_ID,
      nonce: NONCE,
      fetchKeys,
    };

    await verifyIdToken({ ...input, idToken: await token() });
    expect(fetchKeys).toHaveBeenCalledTimes(1);

    // The platform rotates to kid-b. Within the minute, a kid-b token waits.
    served = [keyB.jwk];
    const rotated = await token({ kid: 'kid-b', key: keyB.privateKey });
    expect(await refusal(verifyIdToken({ ...input, idToken: rotated }))).toBe('no_key');
    expect(fetchKeys).toHaveBeenCalledTimes(1);

    // After the minute, one refetch picks it up.
    vi.setSystemTime(Date.now() + KEYS_REFETCH_MIN_MS);
    const later = await token({ kid: 'kid-b', key: keyB.privateKey });
    await expect(verifyIdToken({ ...input, idToken: later })).resolves.toBeDefined();
    expect(fetchKeys).toHaveBeenCalledTimes(2);

    // A forged kid right after refetches nothing: it waits out the minute.
    for (let i = 0; i < 5; i++) {
      const forged = await token({ kid: `forged-${i}`, key: keyB.privateKey });
      expect(await refusal(verifyIdToken({ ...input, idToken: forged }))).toBe('no_key');
    }
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it('a failed signature refetches once, then not again within the minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T13:00:00Z'));
    const keysUrl = freshKeysUrl();
    const fetchKeys = vi.fn(async () => ({ keys: [keyA.jwk] }));
    const input = {
      issuer: ISS,
      keysUrl,
      stamp: STAMP,
      clientId: CLIENT_ID,
      nonce: NONCE,
      fetchKeys,
    };
    await verifyIdToken({ ...input, idToken: await token() });

    vi.setSystemTime(Date.now() + KEYS_REFETCH_MIN_MS);
    const forged = await token({ key: keyB.privateKey });
    expect(await refusal(verifyIdToken({ ...input, idToken: forged }))).toBe('bad_signature');
    expect(fetchKeys).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 5; i++) {
      expect(
        await refusal(verifyIdToken({ ...input, idToken: await token({ key: keyB.privateKey }) }))
      ).toBe('bad_signature');
    }
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it('a failed keys fetch is not retried within the minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T14:00:00Z'));
    const keysUrl = freshKeysUrl();
    const fetchKeys = vi.fn(async () => {
      throw new LtiFetchError('TIMEOUT');
    });
    const input = {
      issuer: ISS,
      keysUrl,
      stamp: STAMP,
      clientId: CLIENT_ID,
      nonce: NONCE,
      fetchKeys,
    };
    expect(await refusal(verifyIdToken({ ...input, idToken: await token() }))).toBe(
      'keys_unreachable'
    );
    expect(await refusal(verifyIdToken({ ...input, idToken: await token() }))).toBe(
      'keys_unreachable'
    );
    expect(fetchKeys).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + KEYS_REFETCH_MIN_MS);
    expect(await refusal(verifyIdToken({ ...input, idToken: await token() }))).toBe(
      'keys_unreachable'
    );
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  describe('the keys address stops answering', () => {
    /** Launches against one keys URL whose answers the test sets; time moves by hand. */
    function platform() {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-14T15:00:00Z'));
      const keysUrl = freshKeysUrl();
      const state = {
        up: true,
        /** What the address answers with while it is not up. */
        failure: new LtiFetchError('FETCH_FAILED') as Error,
        served: [keyA.jwk] as unknown,
        stamp: STAMP,
        /** While set, a fetch waits for it before it answers. */
        gate: null as Promise<void> | null,
      };
      const fetchKeys = vi.fn(async () => {
        await state.gate;
        if (!state.up) throw state.failure;
        return { keys: state.served };
      });
      const launch = async (options: TokenOptions = {}) =>
        refusal(
          verifyIdToken({
            idToken: await token(options),
            issuer: ISS,
            keysUrl,
            stamp: state.stamp,
            clientId: CLIENT_ID,
            nonce: NONCE,
            fetchKeys,
          })
        );
      const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);
      /** Launches arriving while one fetch is open, which then answers. */
      const together = async (launches: TokenOptions[]) => {
        let answer!: () => void;
        state.gate = new Promise<void>(resolve => (answer = resolve));
        const all = Promise.all(launches.map(launch));
        await vi.waitFor(() => expect(fetchKeys).toHaveBeenCalled());
        await new Promise(resolve => setTimeout(resolve, 50));
        answer();
        state.gate = null;
        return all;
      };
      return { state, fetchKeys, launch, wait, together };
    }
    const rotated = () => ({ kid: 'kid-b', key: keyB.privateKey });
    const many = (n: number, options: TokenOptions = {}) =>
      Array.from({ length: n }, () => options);

    it.each([
      ['no address found', new LtiFetchError('DNS_FAILED')],
      ['no connection', new LtiFetchError('FETCH_FAILED')],
      ['a timeout', new LtiFetchError('TIMEOUT')],
      ['a 500', new LtiFetchError('HTTP_ERROR', 500)],
      ['a 503', new LtiFetchError('HTTP_ERROR', 503)],
      ['a 429', new LtiFetchError('HTTP_ERROR', 429)],
      ['a 403', new LtiFetchError('HTTP_ERROR', 403)],
      ['a redirect', new LtiFetchError('REDIRECT_REFUSED', 302)],
      ['a page', new LtiFetchError('BAD_RESPONSE')],
    ])('keys that cannot be read (%s) leave the cached keys in use', async (_label, failure) => {
      const { state, launch, wait } = platform();
      expect(await launch()).toBe('passed');
      Object.assign(state, { up: false, failure });
      wait(KEYS_TTL_MS + 1);
      expect(await launch()).toBe('passed');
      expect(await launch()).toBe('passed');
    });

    it.each<[string, { up: boolean; failure?: Error; served?: unknown }]>([
      ['no keys', { up: true, served: [] }],
      ['no key set', { up: true, served: undefined }],
      ['no key a launch may use', { up: true, served: [{ kty: 'EC', kid: 'kid-a' }] }],
      ['a 404', { up: false, failure: new LtiFetchError('HTTP_ERROR', 404) }],
      ['a 410', { up: false, failure: new LtiFetchError('HTTP_ERROR', 410) }],
    ])('an answer that they are gone (%s) withdraws the cached keys', async (_label, answer) => {
      const { state, fetchKeys, launch, wait } = platform();
      expect(await launch()).toBe('passed');
      Object.assign(state, answer);
      wait(KEYS_TTL_MS + 1);
      expect(await launch()).toBe('keys_unreachable');
      expect(await launch()).toBe('keys_unreachable');
      expect(fetchKeys).toHaveBeenCalledTimes(2);
      // An outage after it brings nothing back.
      Object.assign(state, { up: false, failure: new LtiFetchError('TIMEOUT') });
      wait(KEYS_REFETCH_MIN_MS);
      expect(await launch()).toBe('keys_unreachable');
      Object.assign(state, { up: true, served: [keyA.jwk] });
      wait(KEYS_REFETCH_MIN_MS);
      expect(await launch()).toBe('passed');
    });

    it('a made-up key cannot take the cached keys away within their hour', async () => {
      const { state, launch, wait } = platform();
      expect(await launch()).toBe('passed');
      Object.assign(state, { up: false, failure: new LtiFetchError('HTTP_ERROR', 404) });
      wait(KEYS_REFETCH_MIN_MS);
      expect(await launch(rotated())).toBe('keys_unreachable');
      expect(await launch()).toBe('passed');
      // Nor is that answer forgotten: an outage at the hour keeps nothing in use.
      Object.assign(state, { failure: new LtiFetchError('TIMEOUT') });
      wait(KEYS_TTL_MS);
      expect(await launch()).toBe('keys_unreachable');
      Object.assign(state, { up: true });
      wait(KEYS_REFETCH_MIN_MS);
      expect(await launch()).toBe('passed');
    });

    it('a class launching as the key changes shares one fetch, and passes', async () => {
      const { state, fetchKeys, launch, wait, together } = platform();
      expect(await launch()).toBe('passed');
      state.served = [keyB.jwk];
      fetchKeys.mockClear();
      wait(KEYS_REFETCH_MIN_MS);
      expect(await together(many(20, rotated()))).toEqual(many(20).map(() => 'passed'));
      expect(fetchKeys).toHaveBeenCalledTimes(1);
      // A key of neither set waits for nothing.
      expect(await launch({ kid: 'kid-c', key: keyB.privateKey })).toBe('no_key');
      expect(await launch({ kid: 'kid-b' })).toBe('bad_signature');
      expect(fetchKeys).toHaveBeenCalledTimes(1);
    });

    it('a key changed under the same id is picked up by everyone launching', async () => {
      const { state, fetchKeys, launch, wait, together } = platform();
      expect(await launch()).toBe('passed');
      state.served = [{ ...keyB.jwk, kid: 'kid-a' }];
      fetchKeys.mockClear();
      wait(KEYS_REFETCH_MIN_MS);
      expect(await together(many(10, { key: keyB.privateKey }))).toEqual(
        many(10).map(() => 'passed')
      );
      expect(fetchKeys).toHaveBeenCalledTimes(1);
    });

    it('while the new key cannot be fetched, everyone holding it reads the outage', async () => {
      const { state, fetchKeys, launch, wait, together } = platform();
      expect(await launch()).toBe('passed');
      state.up = false;
      fetchKeys.mockClear();
      wait(KEYS_REFETCH_MIN_MS);
      expect(await together([...many(10, rotated()), {}])).toEqual([
        ...many(10).map(() => 'keys_unreachable'),
        'passed',
      ]);
      // The fetch done, for the rest of its minute too.
      expect(await launch(rotated())).toBe('keys_unreachable');
      expect(await launch()).toBe('passed');
      expect(fetchKeys).toHaveBeenCalledTimes(1);
    });

    it('every launch passes on the cached keys up to the limit, trying the address once a minute', async () => {
      const { state, fetchKeys, launch, wait } = platform();
      expect(await launch()).toBe('passed');
      state.up = false;
      wait(KEYS_TTL_MS + 1);
      // The launch whose refetch fails, and the ones within its minute.
      expect(await launch()).toBe('passed');
      expect(await launch()).toBe('passed');
      expect(fetchKeys).toHaveBeenCalledTimes(2);
      wait(KEYS_REFETCH_MIN_MS);
      expect(await launch()).toBe('passed');
      expect(fetchKeys).toHaveBeenCalledTimes(3);
      wait(KEYS_STALE_MAX_MS - KEYS_TTL_MS - KEYS_REFETCH_MIN_MS - 1);
      expect(await launch()).toBe('passed');
      expect(await launch()).toBe('passed');
    });

    it('past the limit every launch is refused until the address answers', async () => {
      const { state, fetchKeys, launch, wait } = platform();
      expect(await launch()).toBe('passed');
      state.up = false;
      wait(KEYS_STALE_MAX_MS + 1);
      // The launch whose refetch fails, and the ones within its minute.
      expect(await launch()).toBe('keys_unreachable');
      expect(await launch()).toBe('keys_unreachable');
      expect(fetchKeys).toHaveBeenCalledTimes(2);
      state.up = true;
      wait(KEYS_REFETCH_MIN_MS);
      expect(await launch()).toBe('passed');
      expect(await launch()).toBe('passed');
      expect(fetchKeys).toHaveBeenCalledTimes(3);
    });

    it('keys fetched before the platform’s last edit are never used', async () => {
      const { state, launch, wait } = platform();
      expect(await launch()).toBe('passed');
      wait(1000);
      state.stamp = Date.now();
      state.up = false;
      wait(1000);
      expect(await launch()).toBe('keys_unreachable');
      expect(await launch()).toBe('keys_unreachable');
    });

    it('a key the cached set does not hold is refetched, and refused as unreachable', async () => {
      const { state, fetchKeys, launch, wait } = platform();
      expect(await launch()).toBe('passed');
      state.up = false;
      // Keys within their hour, then past it: one fetch each.
      wait(KEYS_REFETCH_MIN_MS);
      expect(await launch(rotated())).toBe('keys_unreachable');
      expect(fetchKeys).toHaveBeenCalledTimes(2);
      wait(KEYS_TTL_MS);
      expect(await launch(rotated())).toBe('keys_unreachable');
      expect(fetchKeys).toHaveBeenCalledTimes(3);
      expect(await launch()).toBe('passed');
      // Answering again, the address gives the new key.
      state.up = true;
      state.served = [keyB.jwk];
      wait(KEYS_REFETCH_MIN_MS);
      expect(await launch(rotated())).toBe('passed');
      expect(await launch()).toBe('no_key');
      expect(fetchKeys).toHaveBeenCalledTimes(4);
    });
  });

  it.each([
    ['no keys cached', false],
    ['keys cached past the limit', true],
  ])('launches arriving together share one fetch: %s', async (_label, cached) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T08:00:00Z'));
    const keysUrl = freshKeysUrl();
    let answer!: () => void;
    let gate: Promise<void> | null = null;
    const fetchKeys = vi.fn(async () => {
      await gate;
      return { keys: [keyA.jwk] };
    });
    const launch = async () =>
      refusal(
        verifyIdToken({
          idToken: await token(),
          issuer: ISS,
          keysUrl,
          stamp: STAMP,
          clientId: CLIENT_ID,
          nonce: NONCE,
          fetchKeys,
        })
      );
    if (cached) {
      expect(await launch()).toBe('passed');
      vi.setSystemTime(Date.now() + 12 * 60 * 60 * 1000);
      fetchKeys.mockClear();
    }
    gate = new Promise<void>(resolve => (answer = resolve));
    const launches = Promise.all([launch(), launch(), launch()]);
    await vi.waitFor(() => expect(fetchKeys).toHaveBeenCalled());
    // The others have asked for the keys while the fetch is still open.
    await new Promise(resolve => setTimeout(resolve, 50));
    answer();
    expect(await launches).toEqual(['passed', 'passed', 'passed']);
    expect(fetchKeys).toHaveBeenCalledTimes(1);
  });
});

/**
 * Classmoji's AGS client against the fake platform (scripts/lti-fake-platform.mjs)
 * over real http on localhost: the token request's client assertion is
 * checked by the fake platform with jose against the tool's public key, and
 * each score lands in its list. ltiFetch's test seams answer a public
 * address and carry each request to the local server, so everything after
 * DNS and TLS is the real exchange.
 */

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgsError, clearTokenCache, postScore, type AgsFetchSeams } from '../ltiAgs.ts';
import { sealPrivateJwk, type ToolKeyJwk } from '../ltiToolKeySeal.ts';

const ISSUER = 'https://lms.fake.test';
const CLIENT = 'fake-client';
const LINEITEM = `${ISSUER}/api/lti/courses/fake-course/line_items/rl-assignment-hw1`;

type Score = {
  lineitem: string;
  userId: string;
  scoreGiven?: number;
  scoreMaximum?: number;
  status: number;
};

const fakePlatformPath = new URL('../../../../../scripts/lti-fake-platform.mjs', import.meta.url);

function toolKey() {
  const kid = `tool-${randomUUID()}`;
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    kid,
    jwks: { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] },
    db: {
      ltiToolKey: {
        findMany: vi.fn(async () => [
          { kid, private_key: sealPrivateJwk(privateKey.export({ format: 'jwk' }) as ToolKeyJwk) },
        ]),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
    } as never,
  };
}

let server: Server | undefined;

async function startPlatform(
  jwks: object,
  extra: Record<string, unknown> = {}
): Promise<{ scores: Score[]; seams: AgsFetchSeams }> {
  const { serve } = await import(fakePlatformPath.href);
  const scores: Score[] = [];
  server = (await serve(
    { tool: 'https://tool.fake.test', public: ISSUER, port: 0, ...extra },
    { toolJwks: jwks, scores }
  )) as Server;
  const port = (server.address() as AddressInfo).port;
  const seams: AgsFetchSeams = {
    resolveAll: async () => [{ address: '93.184.216.34', family: 4 }],
    send: (url, _pinned, init) =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            method: init.method,
            path: url.pathname + url.search,
            headers: init.headers,
            signal: init.signal,
          },
          res =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              chunks: res,
              destroy: () => res.destroy(),
            })
        );
        req.on('error', reject);
        if (init.body) req.write(init.body);
        req.end();
      }),
  };
  return { scores, seams };
}

const install = {
  id: `install-${randomUUID()}`,
  client_id: CLIENT,
  token_url: `${ISSUER}/token`,
  stamp: 1,
};
const post = (score: number | null, lmsUserId: string, seams: AgsFetchSeams, db: never) =>
  postScore(
    {
      install,
      apiOrigin: ISSUER,
      lineitemUrl: LINEITEM,
      lmsUserId,
      score,
      handedInAt: null,
      canvas: true,
      timestamp: new Date(),
    },
    { db, __testOnly: seams }
  );

afterEach(async () => {
  clearTokenCache();
  vi.spyOn(console, 'log').mockRestore();
  await new Promise(resolve => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
});

describe('the AGS client against the fake platform', () => {
  it('gets a token with a client assertion the platform verifies, then posts and clears a score', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const key = toolKey();
    const { scores, seams } = await startPlatform(key.jwks);

    expect(await post(87.5, 'learner-1', seams, key.db)).toEqual({ posted: true });
    expect(await post(null, 'learner-1', seams, key.db)).toEqual({ posted: true });

    expect(scores).toMatchObject([
      { lineitem: LINEITEM, userId: 'learner-1', scoreGiven: 87.5, scoreMaximum: 100, status: 200 },
      { lineitem: LINEITEM, userId: 'learner-1', status: 200 },
    ]);
    expect(scores[1]).not.toHaveProperty('scoreGiven');
  });

  it('is refused a token when the assertion is signed by a key the platform does not publish', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const published = toolKey();
    const other = toolKey();
    const { scores, seams } = await startPlatform(published.jwks);

    const error = await post(90, 'learner-1', seams, other.db).catch(e => e);
    expect(error).toBeInstanceOf(AgsError);
    expect(error).toMatchObject({ code: 'token_http_error', status: 401, retry: true });
    expect(scores).toEqual([]);
  });

  it('answers an auditor refusal as refused, not retried', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const key = toolKey();
    const { scores, seams } = await startPlatform(key.jwks, { refuse: ['auditor-1'] });

    expect(await post(70, 'auditor-1', seams, key.db)).toEqual({
      posted: false,
      refused: 'http_error',
      status: 403,
    });
    expect(scores.map(s => s.status)).toEqual([403]);
  });

  it('throws a retryable error on a 503, and the next try posts', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const key = toolKey();
    const { scores, seams } = await startPlatform(key.jwks, { 'fail-scores': 1 });

    const error = await post(60, 'learner-2', seams, key.db).catch(e => e);
    expect(error).toMatchObject({ code: 'score_http_error', status: 503, retry: true });
    expect(await post(60, 'learner-2', seams, key.db)).toEqual({ posted: true });
    expect(scores.map(s => s.status)).toEqual([503, 200]);
  });
});

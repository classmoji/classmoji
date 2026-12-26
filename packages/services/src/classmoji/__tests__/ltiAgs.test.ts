/**
 * Classmoji's AGS client (ltiAgs.ts), against a fake LMS behind ltiFetch's
 * test seams (DNS answers a public address; `send` answers each request):
 *   - the client assertion: RS256 verifying with the tool key's public half,
 *     `iss` = `sub` = the client id, `aud` the token URL, a five-minute life,
 *     the key's `kid`, a fresh `jti`;
 *   - the token request: form-encoded client credentials with the jwt-bearer
 *     assertion and the score scope; the token cached per install until 60 s
 *     before it expires; no key → `no_tool_key`, not retried;
 *   - the signing key: skips one sealed under another secret, and asks only
 *     for keys already signing and not retired;
 *   - the score: posted to `<line item>/scores` (query kept), as
 *     `application/vnd.ims.lis.v1.score+json`, the bearer only to the API
 *     origin; a 401 is tried once more with a new token; 408/429/5xx and
 *     transport failures throw a retryable `AgsError`; any other refusal is
 *     answered `{ posted: false, refused }`;
 *   - a 403 whose body is Canvas's rate limit is retried like a 429, on every
 *     call; any other 403 is final;
 *   - which refusals are of the score itself (`refusesScore`): a 4xx other
 *     than 401 and 403; never an auth or permission answer, nor a refusal
 *     with no HTTP status.
 */

import { generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGS_SCORE_SCOPE,
  AgsError,
  clearTokenCache,
  createLineItem,
  findLineItem,
  lineItemExists,
  NRPS_SCOPE,
  postScore,
  readPages,
  refusesScore,
  CANVAS_SUBMISSION_KEY,
  scoreBody,
  scoresUrl,
  serviceToken,
  signClientAssertion,
  signingKey,
  type AgsFetchSeams,
} from '../ltiAgs.ts';
import { sealPrivateJwk, type ToolKeyJwk } from '../ltiToolKeySeal.ts';

const LMS = 'https://lms.example.com';
const TOKEN_URL = `${LMS}/login/oauth2/token`;
const INSTALL = { id: 'install-1', client_id: 'client-123', token_url: TOKEN_URL, stamp: 1 };

function rsaKey(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, publicKey, jwk: privateKey.export({ format: 'jwk' }) as ToolKeyJwk };
}
const KEY = rsaKey('kid-current');

/** A fake `ltiToolKey` answering `rows` and recording the query. */
function keyDb(rows: { kid: string; private_key: string | null }[]) {
  const findMany = vi.fn(async (_args: unknown) => rows);
  const updateMany = vi.fn(async (_args: unknown) => ({ count: 0 }));
  return { db: { ltiToolKey: { findMany, updateMany } } as never, findMany, updateMany };
}
const goodDb = () => keyDb([{ kid: KEY.kid, private_key: sealPrivateJwk(KEY.jwk) }]);

type Answer = { status: number; body?: string; headers?: Record<string, string> };
interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** A fake LMS: `answer` decides each response; every request is recorded. */
function fakeLms(answer: (req: Seen, n: number) => Answer | Promise<Answer>) {
  const requests: Seen[] = [];
  const seams: AgsFetchSeams = {
    resolveAll: async () => [{ address: '93.184.216.34', family: 4 }],
    send: async (url, _pinned, init) => {
      const req = {
        url: url.toString(),
        method: init.method,
        headers: init.headers,
        body: init.body,
      };
      requests.push(req);
      const a = await answer(req, requests.length);
      return {
        status: a.status,
        headers: a.headers ?? {},
        chunks: (async function* () {
          if (a.body) yield a.body;
        })(),
        destroy() {},
      };
    },
  };
  return { seams, requests };
}

let tokenSerial = 0;
/** Token URL → a fresh token; anything else → `score`. */
const lmsWith = (score: (req: Seen, n: number) => Answer, expiresIn = 3600) =>
  fakeLms((req, n) =>
    req.url === TOKEN_URL
      ? {
          status: 200,
          body: JSON.stringify({ access_token: `tok-${++tokenSerial}`, expires_in: expiresIn }),
        }
      : score(req, n)
  );

function decodeJwt(jwt: string) {
  const [h, p, s] = jwt.split('.');
  return {
    header: JSON.parse(Buffer.from(h!, 'base64url').toString()),
    payload: JSON.parse(Buffer.from(p!, 'base64url').toString()),
    input: `${h}.${p}`,
    signature: Buffer.from(s!, 'base64url'),
  };
}
const verifies = (jwt: string, publicKey: KeyObject) => {
  const { input, signature } = decodeJwt(jwt);
  return verify('RSA-SHA256', Buffer.from(input), publicKey, signature);
};

beforeEach(() => clearTokenCache());

describe('signClientAssertion', () => {
  const now = new Date('2026-12-14T12:00:00Z');

  it('verifies with the public key, iss = sub = client id, aud the token URL, 300 s, kid', async () => {
    const jwt = await signClientAssertion({
      clientId: 'client-123',
      tokenUrl: TOKEN_URL,
      key: KEY,
      now,
    });
    expect(verifies(jwt, KEY.publicKey)).toBe(true);
    const { header, payload } = decodeJwt(jwt);
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'kid-current' });
    expect(payload.iss).toBe('client-123');
    expect(payload.sub).toBe('client-123');
    expect(payload.aud).toBe(TOKEN_URL);
    expect(payload.iat).toBe(Math.floor(now.getTime() / 1000));
    expect(payload.exp - payload.iat).toBe(300);
    expect(payload.jti).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('does not verify with another key', async () => {
    const other = rsaKey('other');
    const jwt = await signClientAssertion({ clientId: 'c', tokenUrl: TOKEN_URL, key: KEY, now });
    expect(verifies(jwt, other.publicKey)).toBe(false);
  });

  it('a fresh jti each time', async () => {
    const a = decodeJwt(
      await signClientAssertion({ clientId: 'c', tokenUrl: TOKEN_URL, key: KEY, now })
    );
    const b = decodeJwt(
      await signClientAssertion({ clientId: 'c', tokenUrl: TOKEN_URL, key: KEY, now })
    );
    expect(a.payload.jti).not.toBe(b.payload.jti);
  });
});

describe('signingKey', () => {
  it('asks only for keys with a private half, already signing and not retired, newest first', async () => {
    const { db, findMany } = goodDb();
    const now = new Date('2026-12-14T00:00:00Z');
    await signingKey(now, db);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        private_key: { not: null },
        signs_from: { lte: now },
        OR: [{ retired_at: null }, { retired_at: { gt: now } }],
      },
      orderBy: { signs_from: 'desc' },
      select: { kid: true, private_key: true },
    });
  });

  it("drops a retired key's private half before it reads the keys", async () => {
    const { db, findMany, updateMany } = goodDb();
    const now = new Date('2026-12-14T00:00:00Z');
    await signingKey(now, db);
    expect(updateMany).toHaveBeenCalledWith({
      where: { retired_at: { lte: now }, private_key: { not: null } },
      data: { private_key: null },
    });
    expect(updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      findMany.mock.invocationCallOrder[0]!
    );
  });

  it('skips a key sealed under another secret and signs with the next', async () => {
    const newer = rsaKey('kid-other-secret');
    const { db } = keyDb([
      {
        kid: newer.kid,
        private_key: sealPrivateJwk(newer.jwk, 'an-earlier-secret-of-32-chars-or-more'),
      },
      { kid: KEY.kid, private_key: sealPrivateJwk(KEY.jwk) },
    ]);
    const key = await signingKey(new Date(), db);
    expect(key?.kid).toBe(KEY.kid);
    expect(key?.jwk).toEqual(KEY.jwk);
  });

  it('null when no key opens', async () => {
    const { db } = keyDb([
      { kid: 'x', private_key: sealPrivateJwk(KEY.jwk, 'an-earlier-secret-of-32-chars-or-more') },
      { kid: 'y', private_key: 'garbage' },
    ]);
    expect(await signingKey(new Date(), db)).toBeNull();
  });
});

describe('serviceToken', () => {
  it('posts form-encoded client credentials with a verifying assertion and the score scope', async () => {
    const { seams, requests } = lmsWith(() => ({ status: 500 }));
    const token = await serviceToken(INSTALL, { db: goodDb().db, __testOnly: seams });
    expect(token).toMatch(/^tok-/);
    expect(requests).toHaveLength(1);
    const [req] = requests;
    expect(req!.url).toBe(TOKEN_URL);
    expect(req!.method).toBe('POST');
    expect(req!.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(req!.headers.authorization).toBeUndefined();
    const form = new URLSearchParams(req!.body);
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('client_assertion_type')).toBe(
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
    );
    expect(form.get('scope')).toBe(AGS_SCORE_SCOPE);
    expect(AGS_SCORE_SCOPE).toBe('https://purl.imsglobal.org/spec/lti-ags/scope/score');
    const assertion = form.get('client_assertion')!;
    expect(verifies(assertion, KEY.publicKey)).toBe(true);
    expect(decodeJwt(assertion).payload).toMatchObject({
      iss: INSTALL.client_id,
      sub: INSTALL.client_id,
      aud: TOKEN_URL,
    });
  });

  it('caches the token per install until 60 s before it expires', async () => {
    const { seams, requests } = lmsWith(() => ({ status: 500 }), 120);
    const db = goodDb().db;
    const t0 = new Date('2026-12-14T12:00:00Z');
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    const first = await serviceToken(INSTALL, { now: t0, db, __testOnly: seams });
    expect(await serviceToken(INSTALL, { now: at(59), db, __testOnly: seams })).toBe(first);
    expect(requests).toHaveLength(1);
    // Another install has its own token.
    const other = await serviceToken(
      { ...INSTALL, id: 'install-2' },
      { now: at(1), db, __testOnly: seams }
    );
    expect(other).not.toBe(first);
    expect(requests).toHaveLength(2);
    // 120 s token, dropped 60 s early: gone at 60 s.
    const renewed = await serviceToken(INSTALL, { now: at(60), db, __testOnly: seams });
    expect(renewed).not.toBe(first);
    expect(requests).toHaveLength(3);
  });

  it('a token cached under another platform stamp, client ID or token URL is asked for again', async () => {
    const { seams, requests } = lmsWith(() => ({ status: 500 }), 3600);
    const db = goodDb().db;
    const now = new Date('2026-12-14T12:00:00Z');
    const first = await serviceToken(INSTALL, { now, db, __testOnly: seams });
    expect(await serviceToken(INSTALL, { now, db, __testOnly: seams })).toBe(first);
    expect(requests).toHaveLength(1);
    // A platform edit moves the stamp.
    const afterEdit = await serviceToken({ ...INSTALL, stamp: 2 }, { now, db, __testOnly: seams });
    expect(afterEdit).not.toBe(first);
    expect(requests).toHaveLength(2);
    // The token asked under the new stamp is the one kept.
    expect(await serviceToken({ ...INSTALL, stamp: 2 }, { now, db, __testOnly: seams })).toBe(
      afterEdit
    );
    expect(requests).toHaveLength(2);
    await serviceToken(
      { ...INSTALL, stamp: 2, client_id: 'client-456' },
      { now, db, __testOnly: seams }
    );
    expect(requests).toHaveLength(3);
    // The fake LMS answers only TOKEN_URL with a token: the new URL is asked, and refuses.
    await expect(
      serviceToken(
        { ...INSTALL, stamp: 2, client_id: 'client-456', token_url: `${LMS}/other/token` },
        { now, db, __testOnly: seams }
      )
    ).rejects.toMatchObject({ code: 'token_http_error' });
    expect(requests).toHaveLength(4);
    expect(requests[3]!.url).toBe(`${LMS}/other/token`);
  });

  it('no key that can sign → no_tool_key, not retried, nothing sent', async () => {
    const { seams, requests } = lmsWith(() => ({ status: 200 }));
    const error = await serviceToken(INSTALL, { db: keyDb([]).db, __testOnly: seams }).catch(
      e => e
    );
    expect(error).toBeInstanceOf(AgsError);
    expect(error).toMatchObject({ code: 'no_tool_key', retry: false });
    expect(requests).toHaveLength(0);
  });

  it.each([
    [401, true],
    [429, true],
    [500, true],
    [503, true],
    [400, false],
    [403, false],
  ])('a token answer of %i → AgsError retry %s', async (status, retry) => {
    const { seams } = fakeLms(() => ({ status }));
    const error = await serviceToken(INSTALL, { db: goodDb().db, __testOnly: seams }).catch(e => e);
    expect(error).toBeInstanceOf(AgsError);
    expect(error).toMatchObject({ code: 'token_http_error', status, retry });
  });

  it('a token answer without a token is a retryable bad response', async () => {
    const { seams } = fakeLms(() => ({ status: 200, body: '{"token_type":"bearer"}' }));
    await expect(
      serviceToken(INSTALL, { db: goodDb().db, __testOnly: seams })
    ).rejects.toMatchObject({ code: 'token_bad_response', retry: true });
  });
});

describe('scoresUrl and scoreBody', () => {
  it('appends /scores to the path and keeps the query after it', () => {
    expect(scoresUrl(`${LMS}/api/lti/courses/1/line_items/7?type_id=9`)).toBe(
      `${LMS}/api/lti/courses/1/line_items/7/scores?type_id=9`
    );
    expect(scoresUrl(`${LMS}/lineitems/7/`)).toBe(`${LMS}/lineitems/7/scores`);
  });

  const ts = new Date('2026-12-14T12:00:00Z');
  const handedInAt = new Date('2026-12-10T09:30:15.250Z');

  it('a number posts fully graded out of 100, with when the work was handed in', () => {
    const graded = {
      userId: 'sub-1',
      scoreGiven: 87.5,
      scoreMaximum: 100,
      activityProgress: 'Completed',
      gradingProgress: 'FullyGraded',
      timestamp: ts.toISOString(),
      submission: { submittedAt: '2026-12-10T09:30:15.250Z' },
    };
    // MUTATION: leave `submission` out → Canvas dates the work by the grading.
    for (const canvas of [true, false]) {
      expect(scoreBody({ lmsUserId: 'sub-1', score: 87.5, handedInAt, canvas }, ts)).toEqual(
        graded
      );
    }
  });

  it('a hand-in time ahead of the score is sent as the score’s own time', () => {
    const ahead = new Date(ts.getTime() + 3_600_000);
    // MUTATION: send it as it is → Canvas answers 400 and the score is refused.
    expect(
      scoreBody({ lmsUserId: 'sub-1', score: 50, handedInAt: ahead, canvas: true }, ts)
    ).toMatchObject({ submission: { submittedAt: ts.toISOString() } });
  });

  it('a score with no work behind it tells Canvas nothing was submitted, and another LMS only the score', () => {
    const zero = {
      userId: 'sub-1',
      scoreGiven: 0,
      scoreMaximum: 100,
      activityProgress: 'Completed',
      gradingProgress: 'FullyGraded',
      timestamp: ts.toISOString(),
    };
    const input = { lmsUserId: 'sub-1', score: 0, handedInAt: null };
    expect(scoreBody({ ...input, canvas: true }, ts)).toEqual({
      ...zero,
      [CANVAS_SUBMISSION_KEY]: { new_submission: false },
    });
    expect(scoreBody({ ...input, canvas: false }, ts)).toEqual(zero);
  });

  it('null posts a clear without scoreGiven, and nothing about a submission', () => {
    for (const canvas of [true, false]) {
      expect(scoreBody({ lmsUserId: 'sub-1', score: null, handedInAt, canvas }, ts)).toEqual({
        userId: 'sub-1',
        activityProgress: 'Initialized',
        gradingProgress: 'NotReady',
        timestamp: ts.toISOString(),
      });
    }
  });
});

describe('postScore', () => {
  const LINEITEM = `${LMS}/api/lti/courses/1/line_items/7?type_id=9`;
  const ts = new Date('2026-12-14T12:00:00Z');
  const input = (over: Partial<Parameters<typeof postScore>[0]> = {}) => ({
    install: INSTALL,
    apiOrigin: LMS,
    lineitemUrl: LINEITEM,
    lmsUserId: 'sub-1',
    score: 92.3,
    handedInAt: new Date('2026-12-10T09:30:15.250Z'),
    canvas: true,
    timestamp: ts,
    ...over,
  });

  it('posts the score body to <line item>/scores with the score content type and the bearer', async () => {
    const { seams, requests } = lmsWith(() => ({ status: 200, body: '{}' }));
    expect(await postScore(input(), { db: goodDb().db, __testOnly: seams })).toEqual({
      posted: true,
    });
    const score = requests.find(r => r.url !== TOKEN_URL)!;
    expect(score.url).toBe(`${LMS}/api/lti/courses/1/line_items/7/scores?type_id=9`);
    expect(score.method).toBe('POST');
    expect(score.headers['content-type']).toBe('application/vnd.ims.lis.v1.score+json');
    expect(score.headers.authorization).toMatch(/^Bearer tok-\d+$/);
    expect(JSON.parse(score.body!)).toEqual(
      scoreBody(
        { lmsUserId: 'sub-1', score: 92.3, handedInAt: input().handedInAt, canvas: true },
        ts
      )
    );
  });

  it('a score with no hand-in says so to Canvas only', async () => {
    for (const canvas of [true, false]) {
      const { seams, requests } = lmsWith(() => ({ status: 200 }));
      await postScore(input({ score: 0, handedInAt: null, canvas }), {
        db: goodDb().db,
        __testOnly: seams,
      });
      const body = JSON.parse(requests.find(r => r.url !== TOKEN_URL)!.body!);
      expect(CANVAS_SUBMISSION_KEY in body).toBe(canvas);
    }
  });

  it('a clear posts no scoreGiven', async () => {
    const { seams, requests } = lmsWith(() => ({ status: 200 }));
    await postScore(input({ score: null }), { db: goodDb().db, __testOnly: seams });
    const body = JSON.parse(requests.find(r => r.url !== TOKEN_URL)!.body!);
    expect(body).not.toHaveProperty('scoreGiven');
    expect(body.gradingProgress).toBe('NotReady');
  });

  it('never sends the bearer off the API origin: a line item elsewhere is refused, not sent', async () => {
    const { seams, requests } = lmsWith(() => ({ status: 200 }));
    const outcome = await postScore(
      input({ lineitemUrl: 'https://evil.example.net/lineitems/7' }),
      { db: goodDb().db, __testOnly: seams }
    );
    expect(outcome).toEqual({ posted: false, refused: 'bearer_origin_refused' });
    expect(requests.some(r => r.url.startsWith('https://evil.example.net'))).toBe(false);
  });

  it('a 401 drops the cached token and tries once more with a new one', async () => {
    const { seams, requests } = lmsWith((_req, n) => ({ status: n === 2 ? 401 : 200 }));
    expect(await postScore(input(), { db: goodDb().db, __testOnly: seams })).toEqual({
      posted: true,
    });
    expect(requests.map(r => (r.url === TOKEN_URL ? 'token' : 'score'))).toEqual([
      'token',
      'score',
      'token',
      'score',
    ]);
    expect(requests[1]!.headers.authorization).not.toBe(requests[3]!.headers.authorization);
  });

  it('a second 401 throws a retryable AgsError', async () => {
    const { seams, requests } = lmsWith(() => ({ status: 401 }));
    await expect(postScore(input(), { db: goodDb().db, __testOnly: seams })).rejects.toMatchObject({
      name: 'AgsError',
      status: 401,
      retry: true,
    });
    expect(requests.filter(r => r.url !== TOKEN_URL)).toHaveLength(2);
  });

  it.each([408, 429, 500, 502, 503])('a %i throws a retryable AgsError', async status => {
    const { seams } = lmsWith(() => ({ status }));
    const error = await postScore(input(), { db: goodDb().db, __testOnly: seams }).catch(e => e);
    expect(error).toBeInstanceOf(AgsError);
    expect(error).toMatchObject({ code: 'score_http_error', status, retry: true });
  });

  it('a transport failure throws a retryable AgsError', async () => {
    const { seams } = lmsWith(() => {
      throw new Error('socket hang up');
    });
    await expect(postScore(input(), { db: goodDb().db, __testOnly: seams })).rejects.toMatchObject({
      code: 'score_fetch_failed',
      retry: true,
    });
  });

  it.each([400, 403, 404, 422])('a %i is refused for good, not thrown', async status => {
    const { seams } = lmsWith(() => ({ status }));
    expect(await postScore(input(), { db: goodDb().db, __testOnly: seams })).toEqual({
      posted: false,
      refused: 'http_error',
      status,
    });
  });

  const UNPUBLISHED = {
    errors: { type: 'unprocessable_entity', message: 'This assignment is still unpublished' },
  };

  it('a 422 whose message says the assignment is unpublished is refused as unpublished', async () => {
    const { seams } = lmsWith(() => ({ status: 422, body: JSON.stringify(UNPUBLISHED) }));
    expect(await postScore(input(), { db: goodDb().db, __testOnly: seams })).toEqual({
      posted: false,
      refused: 'unpublished',
      status: 422,
    });
  });

  it.each([
    [
      'another 422',
      422,
      JSON.stringify({ errors: { message: 'User not found in course or is not a student' } }),
    ],
    ['a 400 saying unpublished', 400, JSON.stringify(UNPUBLISHED)],
    ['a 422 that is not JSON', 422, 'This assignment is still unpublished'],
    [
      'a 422 of another shape',
      422,
      JSON.stringify({ errors: ['This assignment is still unpublished'] }),
    ],
    [
      'a 422 past the bytes read',
      422,
      JSON.stringify({ errors: { message: `${'x'.repeat(64 * 1024)} still unpublished` } }),
    ],
  ])('%s is a plain refusal', async (_name, status, body) => {
    const { seams } = lmsWith(() => ({ status, body }));
    expect(await postScore(input(), { db: goodDb().db, __testOnly: seams })).toEqual({
      posted: false,
      refused: 'http_error',
      status,
    });
  });

  it('a redirect is refused, not followed', async () => {
    const { seams, requests } = lmsWith(() => ({
      status: 302,
      headers: { location: 'https://elsewhere.example.net/' },
    }));
    expect(await postScore(input(), { db: goodDb().db, __testOnly: seams })).toEqual({
      posted: false,
      refused: 'redirect_refused',
      status: 302,
    });
    expect(requests.some(r => r.url.includes('elsewhere'))).toBe(false);
  });

  it('a line item that is not a URL is refused before anything is sent', async () => {
    const { seams, requests } = lmsWith(() => ({ status: 200 }));
    expect(
      await postScore(input({ lineitemUrl: 'not a url' }), { db: goodDb().db, __testOnly: seams })
    ).toEqual({ posted: false, refused: 'bad_url' });
    expect(requests).toHaveLength(0);
  });

  it('no tool key throws AgsError retry false', async () => {
    const { seams } = lmsWith(() => ({ status: 200 }));
    await expect(postScore(input(), { db: keyDb([]).db, __testOnly: seams })).rejects.toMatchObject(
      { code: 'no_tool_key', retry: false }
    );
  });
});

describe("a 403 that is Canvas's rate limit", () => {
  // The header is no sign of it: a refused call can show room left, and every
  // answer carries one.
  const THROTTLED = {
    status: 403,
    body: '403 Forbidden (Rate Limit Exceeded)\n',
    headers: { 'content-type': 'text/plain', 'x-rate-limit-remaining': '50.0' },
  };
  const FORBIDDEN = {
    status: 403,
    body: JSON.stringify({ errors: [{ message: 'user not authorized to perform that action' }] }),
    headers: { 'content-type': 'application/json', 'x-rate-limit-remaining': '0.0' },
  };
  const at = { install: INSTALL, apiOrigin: LMS };
  const ITEMS = `${LMS}/api/lti/courses/1/line_items`;
  type Options = Parameters<typeof postScore>[1];
  const post = (options: Options) =>
    postScore(
      {
        ...at,
        lineitemUrl: `${ITEMS}/7`,
        lmsUserId: 'sub-1',
        score: 90,
        handedInAt: null,
        canvas: true,
        timestamp: new Date(),
      },
      options
    );
  const calls: [string, string, (options: Options) => Promise<unknown>][] = [
    [
      'a paged read',
      'roster_http_error',
      options =>
        readPages(
          {
            ...at,
            url: `${LMS}/api/lti/courses/1/names_and_roles`,
            scope: NRPS_SCOPE,
            accept: 'application/json',
            prefix: 'roster',
          },
          options
        ),
    ],
    [
      'finding a line item',
      'lineitems_http_error',
      options => findLineItem({ ...at, lineitemsUrl: ITEMS, resourceId: 'a1', tag: 't' }, options),
    ],
    [
      'making a line item',
      'lineitem_http_error',
      options =>
        createLineItem(
          { ...at, lineitemsUrl: ITEMS, label: 'Lab', resourceId: 'a1', tag: 't' },
          options
        ),
    ],
    [
      'reading a line item',
      'lineitem_http_error',
      options => lineItemExists({ ...at, lineitemUrl: `${ITEMS}/7` }, options),
    ],
  ];
  const failure = (call: Promise<unknown>) =>
    call.then(
      () => null,
      e => e
    );

  it('a throttled score is retried; an ordinary 403 is refused for good', async () => {
    const throttled = await failure(
      post({ db: goodDb().db, __testOnly: lmsWith(() => THROTTLED).seams })
    );
    expect(throttled).toBeInstanceOf(AgsError);
    expect(throttled).toMatchObject({ code: 'score_http_error', status: 403, retry: true });
    expect(await post({ db: goodDb().db, __testOnly: lmsWith(() => FORBIDDEN).seams })).toEqual({
      posted: false,
      refused: 'http_error',
      status: 403,
    });
  });

  it.each([
    ['throttled', THROTTLED, true],
    ['ordinary', FORBIDDEN, false],
  ])('an access-token request answered an %s 403 → retry %s', async (_name, answer, retry) => {
    const { seams } = fakeLms(() => answer);
    const error = await failure(serviceToken(INSTALL, { db: goodDb().db, __testOnly: seams }));
    expect(error).toMatchObject({ code: 'token_http_error', status: 403, retry });
  });

  it.each(calls)('%s: throttled is retried, ordinary is final', async (_name, code, call) => {
    for (const [answer, retry] of [
      [THROTTLED, true],
      [FORBIDDEN, false],
    ] as const) {
      clearTokenCache();
      const { seams } = lmsWith(() => answer);
      const error = await failure(call({ db: goodDb().db, __testOnly: seams }));
      expect(error).toBeInstanceOf(AgsError);
      expect(error).toMatchObject({ code, status: 403, retry });
    }
  });
});

describe('refusesScore', () => {
  it.each([400, 404, 409, 410, 422])('a %i is a refusal of the score itself', status => {
    expect(refusesScore({ status })).toBe(true);
  });

  it.each([
    ['a 401 (auth)', { status: 401 }],
    ['a 403 (permission)', { status: 403 }],
    ['a refusal with no HTTP status (the URL, the address, the answer)', {}],
    ['a 5xx', { status: 503 }],
  ])('%s is not', (_label, outcome) => {
    expect(refusesScore(outcome)).toBe(false);
  });
});

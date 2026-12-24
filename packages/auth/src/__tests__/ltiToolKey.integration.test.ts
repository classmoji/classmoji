/**
 * LTI tool keys on a real database (`lti_tool_keys`), through the real
 * exported `auth`:
 *   - the first key signs at once; a rotation's key is published at once and
 *     signs only after TOOL_KEY_CACHE_WAIT_MS;
 *   - /lti/jwks.json's set carries public members only, and a retired key's
 *     public half stays published for TOOL_KEY_CACHE_WAIT_MS after it retired;
 *   - a rotation retires the older keys at its key's signs_from; the next key
 *     made after a key retired deletes its private half, and listing or
 *     publishing the keys writes nothing (a retired key never counts as able
 *     to sign);
 *   - a platform row passed with a create is written with it;
 *   - a tool key is never in `auth.api.getJwks()` (the jwt plugin's `jwks`
 *     table), and an access token it signs is refused by the check the MCP
 *     server runs (`verifyJwsAccessToken` over getJwks, apps/mcp
 *     jwtAccessToken.ts).
 *
 * Runs only against a local database that is not the shared dev one
 * (`/classmoji`): it deletes every tool key.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignJWT, importJWK } from 'jose';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

process.env.WEBAPP_URL ??= 'http://localhost:3000';
process.env.BETTER_AUTH_SECRET = 'lti-tool-key-test-secret-at-least-32-chars';

const HOUR = 60 * 60 * 1000;

describe.skipIf(!RUN)('LTI tool keys (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const keys = await import('../ltiToolKey.ts');
  const { auth, verifyJwsAccessToken } = await import('../server.ts');
  const { AUTH_ISSUER, MCP_RESOURCE } = await import('../mcpResource.ts');
  const db = getPrisma();
  const t0 = new Date('2026-12-01T12:00:00Z');
  let actorId: string;

  beforeAll(async () => {
    await db.ltiToolKey.deleteMany({});
    const actor = await db.user.create({
      data: { name: 'Tool key test admin', email: `toolkey-${Date.now()}@example.test` },
    });
    actorId = actor.id;
  });

  afterAll(async () => {
    await db.ltiToolKey.deleteMany({});
    await db.platformAuditLog.deleteMany({ where: { actor_id: actorId } });
    await db.user.delete({ where: { id: actorId } });
  });

  let first: Awaited<ReturnType<typeof keys.createToolKey>>;
  let second: Awaited<ReturnType<typeof keys.createToolKey>>;

  it('the first key signs at once, with its platform row written in the same step', async () => {
    first = await keys.createToolKey({
      now: t0,
      audit: {
        actor_id: actorId,
        action: 'lti.key.create',
        target_type: 'lti_tool_key',
        target_id: null,
        classroom_id: null,
        data: {},
      },
    });
    expect(first.signsFrom.getTime()).toBe(t0.getTime());
    expect(first.canSign).toBe(true);
    const rows = await db.platformAuditLog.findMany({ where: { actor_id: actorId } });
    expect(rows.map(r => r.action)).toEqual(['lti.key.create']);
  });

  it('a rotation publishes the new key at once and lets it sign a day later', async () => {
    const at = new Date(t0.getTime() + HOUR);
    second = await keys.createToolKey({ now: at });
    expect(second.signsFrom.getTime()).toBe(at.getTime() + keys.TOOL_KEY_CACHE_WAIT_MS);

    const published = await keys.publishedJwks(at);
    expect(published.keys.map(k => k.kid).sort()).toEqual([first.kid, second.kid].sort());
    for (const key of published.keys) {
      expect(Object.keys(key).sort()).toEqual(['alg', 'e', 'kid', 'kty', 'n', 'use']);
    }

    // The older key retires when the new one takes over, and keeps its private half till then.
    const older = await db.ltiToolKey.findUniqueOrThrow({ where: { kid: first.kid } });
    expect(older.retired_at?.getTime()).toBe(second.signsFrom.getTime());
    expect(older.private_key).not.toBeNull();
  });

  it("a retired key's public half stays published a day after it retired; listing and publishing write nothing", async () => {
    const retiredAt = second.signsFrom;
    const justBefore = new Date(retiredAt.getTime() - 1000);
    expect(
      (await keys.listToolKeys({ now: justBefore })).find(k => k.kid === first.kid)
    ).toMatchObject({ canSign: true });
    const justAfter = new Date(retiredAt.getTime() + 1000);
    expect((await keys.publishedJwks(justAfter)).keys.map(k => k.kid)).toContain(first.kid);
    expect(
      (await keys.listToolKeys({ now: justAfter })).find(k => k.kid === first.kid)
    ).toMatchObject({ canSign: false });
    // Neither read deleted the private half; the next key made does.
    expect(
      (await db.ltiToolKey.findUniqueOrThrow({ where: { kid: first.kid } })).private_key
    ).not.toBeNull();
    const dayLater = new Date(retiredAt.getTime() + keys.TOOL_KEY_CACHE_WAIT_MS - 1000);
    expect((await keys.publishedJwks(dayLater)).keys.map(k => k.kid)).toContain(first.kid);
    const pastIt = new Date(retiredAt.getTime() + keys.TOOL_KEY_CACHE_WAIT_MS + 1000);
    expect((await keys.publishedJwks(pastIt)).keys.map(k => k.kid)).toEqual([second.kid]);
  });

  it("a rotation keeps a retiring key's private half until it retires", async () => {
    const at = new Date(second.signsFrom.getTime() + HOUR);
    const third = await keys.createToolKey({ now: at });
    const rows = await db.ltiToolKey.findMany({});
    const byKid = new Map(rows.map(r => [r.kid, r]));
    expect(byKid.get(first.kid)?.private_key).toBeNull();
    expect(byKid.get(second.kid)?.private_key).not.toBeNull();
    expect(byKid.get(second.kid)?.retired_at?.getTime()).toBe(third.signsFrom.getTime());
    expect(byKid.get(third.kid)?.retired_at).toBeNull();
  });

  it('is never in getJwks, and a token it signs is refused by the MCP server check', async () => {
    const jwks = (await auth.api.getJwks()) as { keys: { kid?: string }[] };
    const kids = jwks.keys.map(k => k.kid);
    expect(kids).not.toContain(first.kid);
    expect(kids).not.toContain(second.kid);

    const row = await db.ltiToolKey.findUniqueOrThrow({ where: { kid: second.kid } });
    const key = await importJWK(keys.openPrivateJwk(row.private_key!), 'RS256');
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ azp: 'some-client', scope: 'read write' })
      .setProtectedHeader({ alg: 'RS256', kid: second.kid, typ: 'at+jwt' })
      .setIssuer(AUTH_ISSUER)
      .setAudience(MCP_RESOURCE)
      .setSubject('someone')
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(key);
    await expect(
      verifyJwsAccessToken(token, {
        jwksFetch: (() => auth.api.getJwks()) as never,
        jwksCacheKey: {},
        verifyOptions: {
          issuer: AUTH_ISSUER,
          audience: MCP_RESOURCE,
          typ: 'at+jwt',
          requiredClaims: ['sub', 'azp', 'iat', 'exp'],
        },
      })
    ).rejects.toThrow();
  });

  it('a second rotation within a day retires the waiting key and leaves the earlier retirement', async () => {
    const third = (await keys.listToolKeys()).find(k => !k.retiredAt)!;
    const at = new Date(third.createdAt.getTime() + HOUR);
    const fourth = await keys.createToolKey({ now: at });
    const rows = new Map((await db.ltiToolKey.findMany({})).map(r => [r.kid, r]));
    expect(rows.get(third.kid)?.retired_at?.getTime()).toBe(fourth.signsFrom.getTime());
    expect(rows.get(second.kid)?.retired_at?.getTime()).toBe(third.signsFrom.getTime());
  });

  it('after a secret change no key can sign, so a new key signs at once and the old ones retire', async () => {
    const original = process.env.BETTER_AUTH_SECRET;
    process.env.BETTER_AUTH_SECRET = 'a-different-secret-for-the-tool-key-test!';
    try {
      expect((await keys.listToolKeys()).some(k => k.canSign)).toBe(false);
      const at = new Date(t0.getTime() + 10 * 24 * HOUR);
      const fresh = await keys.createToolKey({ now: at });
      expect(fresh.signsFrom.getTime()).toBe(at.getTime());
      expect(fresh.canSign).toBe(true);
      const others = await db.ltiToolKey.findMany({ where: { kid: { not: fresh.kid } } });
      for (const row of others) {
        expect(row.retired_at!.getTime()).toBeLessThanOrEqual(at.getTime());
        expect(row.private_key).toBeNull();
      }
    } finally {
      process.env.BETTER_AUTH_SECRET = original;
    }
  });
});

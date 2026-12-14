/**
 * Classmoji's own signing keys as an LTI tool (`lti_tool_keys`), published at
 * `/lti/jwks.json` for the LMSs that verify what Classmoji signs (the client
 * assertions of its LMS service calls). Never the jwt plugin's `jwks` table,
 * whose keys sign MCP access tokens: a tool key is not in `getJwks`, and the MCP
 * server refuses a token it signed (it trusts the `jwks` table only).
 *
 * Keys are RS256 (2048-bit), made with jose's WebCrypto, so apps/admin (a
 * Cloudflare Worker) can generate them. The private JWK is stored encrypted
 * (AES-256-GCM) under a key derived from BETTER_AUTH_SECRET with a label of its
 * own (`classmoji:lti-tool-key`); the public development secret is used only
 * when NODE_ENV is development or test.
 *
 * Rotation publishes the new key at once and lets it sign only after
 * TOOL_KEY_CACHE_WAIT_MS (`signs_from`), so every LMS's cached copy of the key
 * set has it by then; the older keys retire at that moment (`retired_at`).
 * A key may sign from its `signs_from` until its `retired_at`. A retired key's
 * public half stays published for TOOL_KEY_CACHE_WAIT_MS after `retired_at`;
 * its private half is deleted by the next key made, or the next pick of a key
 * to sign, after `retired_at` (`dropRetiredPrivateHalves`, from
 * `@classmoji/services/lti-tool-key-retire`), never by listing or publishing.
 */

import { randomUUID } from 'node:crypto';
import getPrisma from '@classmoji/database';
import type { PlatformAuditRow } from '@classmoji/services/audit';
import { dropRetiredPrivateHalves } from '@classmoji/services/lti-tool-key-retire';
import {
  openPrivateJwk as openSealed,
  opensUnderCurrentSecret as opens,
  sealPrivateJwk as sealJwk,
} from '@classmoji/services/lti-tool-key-seal';
import { exportJWK, generateKeyPair, type JWK } from 'jose';

/** How long LMS key caches get to fetch a new key before it signs. */
export const TOOL_KEY_CACHE_WAIT_MS = 24 * 60 * 60 * 1000;

/** Seals a private JWK under `secret` (the current one by default). */
export const sealPrivateJwk = (jwk: JWK, secret?: string): string =>
  secret === undefined ? sealJwk({ ...jwk }) : sealJwk({ ...jwk }, secret);

/** Opens a private JWK sealed under the current secret. */
export const openPrivateJwk = (sealed: string): JWK => openSealed(sealed) as unknown as JWK;

/** The public members of an RSA JWK, as published. */
const publicMembers = (jwk: JWK, kid: string): JWK => ({
  kty: jwk.kty,
  n: jwk.n,
  e: jwk.e,
  kid,
  alg: 'RS256',
  use: 'sig',
});

type ToolKeyDb = Pick<
  ReturnType<typeof getPrisma>,
  'ltiToolKey' | 'platformAuditLog' | '$transaction'
>;

export interface ToolKeyView {
  id: string;
  kid: string;
  createdAt: Date;
  signsFrom: Date;
  retiredAt: Date | null;
  /**
   * Whether it can sign: not retired, and its private half stored and opening
   * under the current secret.
   */
  canSign: boolean;
}

const toView = (
  row: {
    id: string;
    kid: string;
    created_at: Date;
    signs_from: Date;
    retired_at: Date | null;
    private_key: string | null;
  },
  now: Date
): ToolKeyView => ({
  id: row.id,
  kid: row.kid,
  createdAt: row.created_at,
  signsFrom: row.signs_from,
  retiredAt: row.retired_at,
  canSign: (row.retired_at === null || row.retired_at > now) && opens(row.private_key),
});

/** The keys as apps/admin lists them. A read only: it deletes no private half. */
export async function listToolKeys(
  { now = new Date() }: { now?: Date } = {},
  db: ToolKeyDb = getPrisma()
): Promise<ToolKeyView[]> {
  const rows = await db.ltiToolKey.findMany({ orderBy: { created_at: 'desc' } });
  return rows.map(row => toView(row, now));
}

/**
 * Makes a key. While another key is current (no `retired_at`, and a private
 * half that opens under the current secret), the new one may sign after
 * TOOL_KEY_CACHE_WAIT_MS and every older key retires at that moment (a
 * rotation). Otherwise (the first key, or none that can sign, as after a
 * secret change) the new key may sign at once and the older keys retire at
 * once. The private halves of keys retired by then are deleted. All in one
 * transaction, with the platform row when `audit` is given (all or nothing).
 */
export async function createToolKey(
  { audit, now = new Date() }: { audit?: PlatformAuditRow; now?: Date } = {},
  db: ToolKeyDb = getPrisma()
): Promise<ToolKeyView> {
  const { publicKey, privateKey } = await generateKeyPair('RS256', {
    extractable: true,
    modulusLength: 2048,
  });
  const kid = randomUUID();
  const publicJwk = publicMembers(await exportJWK(publicKey), kid);
  const privateJwk = { ...(await exportJWK(privateKey)), kid, alg: 'RS256' };
  const current = await db.ltiToolKey.findMany({
    where: { private_key: { not: null }, retired_at: null },
    select: { private_key: true },
  });
  const signer = current.some(k => opens(k.private_key));
  const signsFrom = signer ? new Date(now.getTime() + TOOL_KEY_CACHE_WAIT_MS) : now;
  const [row] = await db.$transaction([
    db.ltiToolKey.create({
      data: {
        kid,
        public_jwk: publicJwk as object,
        private_key: sealPrivateJwk(privateJwk),
        signs_from: signsFrom,
        created_at: now,
      },
    }),
    db.ltiToolKey.updateMany({
      where: { kid: { not: kid }, retired_at: null },
      data: { retired_at: signsFrom },
    }),
    dropRetiredPrivateHalves(now, db),
    ...(audit ? [db.platformAuditLog.create({ data: audit })] : []),
  ]);
  return toView(row as Parameters<typeof toView>[0], now);
}

/** The key set published at /lti/jwks.json: public members only. A read only: it writes nothing. */
export async function publishedJwks(
  now = new Date(),
  db: ToolKeyDb = getPrisma()
): Promise<{ keys: JWK[] }> {
  const rows = await db.ltiToolKey.findMany({
    where: {
      OR: [
        { retired_at: null },
        { retired_at: { gt: new Date(now.getTime() - TOOL_KEY_CACHE_WAIT_MS) } },
      ],
    },
    orderBy: { created_at: 'desc' },
    select: { kid: true, public_jwk: true },
  });
  return { keys: rows.map(row => publicMembers(row.public_jwk as unknown as JWK, row.kid)) };
}

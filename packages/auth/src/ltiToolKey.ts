/**
 * Classmoji's own signing keys as an LTI tool (`lti_tool_keys`), published at
 * `/lti/jwks.json` for the LMSs that verify what Classmoji signs (the client
 * assertions of its service calls, PR 2). Never the jwt plugin's `jwks` table,
 * whose keys sign MCP access tokens: a tool key is not in `getJwks`, and the MCP
 * server refuses a token it signed (it trusts the `jwks` table only).
 *
 * Keys are RS256 (2048-bit), made with jose's WebCrypto, so apps/admin (a
 * Cloudflare Worker) can generate them. The private JWK is stored encrypted
 * (AES-256-GCM) under a key derived from BETTER_AUTH_SECRET with a label of its
 * own (`classmoji:lti-tool-key`); the public development secret is used only
 * when NODE_ENV is development or test. When BETTER_AUTH_SECRET is rotated,
 * set BETTER_AUTH_SECRET_PREVIOUS to the old value until each key has been
 * read once: a key the current secret cannot open is opened with the previous
 * one and stored again under the current one.
 *
 * Rotation publishes the new key at once and lets it sign only after
 * TOOL_KEY_CACHE_WAIT_MS, so every LMS's cached copy of the key set has it by
 * then. The first signing read after that retires the older keys: their private
 * halves are deleted, and their public halves stay published for
 * TOOL_KEY_CACHE_WAIT_MS more.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import getPrisma from '@classmoji/database';
import type { PlatformAuditRow } from '@classmoji/services/audit';
import { exportJWK, generateKeyPair, importJWK, type JWK, type KeyLike } from 'jose';

/** How long LMS key caches get to fetch a new key before it signs. */
export const TOOL_KEY_CACHE_WAIT_MS = 24 * 60 * 60 * 1000;

const DEV_SECRET = 'dev-secret-change-in-production-32chars!';
const CIPHER_VERSION = 'v1';

/** The secret a key is sealed under; never the development one outside development and tests. */
function currentSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (secret) return secret;
  if (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') return DEV_SECRET;
  throw new Error('BETTER_AUTH_SECRET is not set: LTI tool keys cannot be sealed or opened');
}

const cipherKey = (secret: string): Buffer =>
  createHash('sha256').update(`classmoji:lti-tool-key:${secret}`).digest();

/** Seals a private JWK under `secret` (the current one by default). */
export function sealPrivateJwk(jwk: JWK, secret = currentSecret()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cipherKey(secret), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(jwk), 'utf8'), cipher.final()]);
  return [CIPHER_VERSION, iv, cipher.getAuthTag(), data]
    .map(part => (typeof part === 'string' ? part : part.toString('base64url')))
    .join('.');
}

function openWith(sealed: string, secret: string): JWK {
  const [version, iv, tag, data] = sealed.split('.');
  if (version !== CIPHER_VERSION || !iv || !tag || data === undefined) {
    throw new Error('Unrecognized sealed tool key');
  }
  const decipher = createDecipheriv('aes-256-gcm', cipherKey(secret), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  const plain = Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]);
  return JSON.parse(plain.toString('utf8')) as JWK;
}

/**
 * Opens a sealed private JWK: with the current secret, else with
 * BETTER_AUTH_SECRET_PREVIOUS (`resealed` then holds it sealed under the
 * current secret, for the caller to store).
 */
export function openPrivateJwk(sealed: string): { jwk: JWK; resealed: string | null } {
  try {
    return { jwk: openWith(sealed, currentSecret()), resealed: null };
  } catch (error) {
    const previous = process.env.BETTER_AUTH_SECRET_PREVIOUS;
    if (!previous) throw error;
    const jwk = openWith(sealed, previous);
    return { jwk, resealed: sealPrivateJwk(jwk) };
  }
}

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
  /** Whether its private half is still stored. */
  canSign: boolean;
}

const toView = (row: {
  id: string;
  kid: string;
  created_at: Date;
  signs_from: Date;
  retired_at: Date | null;
  private_key: string | null;
}): ToolKeyView => ({
  id: row.id,
  kid: row.kid,
  createdAt: row.created_at,
  signsFrom: row.signs_from,
  retiredAt: row.retired_at,
  canSign: row.private_key !== null,
});

export async function listToolKeys(db: ToolKeyDb = getPrisma()): Promise<ToolKeyView[]> {
  const rows = await db.ltiToolKey.findMany({ orderBy: { created_at: 'desc' } });
  return rows.map(toView);
}

/**
 * Makes a key: the first one signs at once; while another key can sign, the
 * new one signs after TOOL_KEY_CACHE_WAIT_MS (a rotation). With `audit`, the
 * platform row is saved in the same transaction (both or neither).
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
  const signer = await db.ltiToolKey.findFirst({
    where: { private_key: { not: null }, retired_at: null },
    select: { id: true },
  });
  const signsFrom = signer ? new Date(now.getTime() + TOOL_KEY_CACHE_WAIT_MS) : now;
  const create = db.ltiToolKey.create({
    data: {
      kid,
      public_jwk: publicJwk as object,
      private_key: sealPrivateJwk(privateJwk),
      signs_from: signsFrom,
      created_at: now,
    },
  });
  const row = audit
    ? (await db.$transaction([create, db.platformAuditLog.create({ data: audit })]))[0]
    : await create;
  return toView(row);
}

/** The key set published at /lti/jwks.json: public members only. */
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

/**
 * The key Classmoji signs with now: the newest one whose `signs_from` has
 * passed. Retires every older key (deletes its private half) once a newer one
 * signs. Null when no key can sign.
 */
export async function signingToolKey(
  now = new Date(),
  db: ToolKeyDb = getPrisma()
): Promise<{ kid: string; key: KeyLike | Uint8Array } | null> {
  const row = await db.ltiToolKey.findFirst({
    where: { private_key: { not: null }, retired_at: null, signs_from: { lte: now } },
    orderBy: { signs_from: 'desc' },
  });
  if (!row?.private_key) return null;
  await db.ltiToolKey.updateMany({
    where: { id: { not: row.id }, retired_at: null, signs_from: { lt: row.signs_from } },
    data: { private_key: null, retired_at: now },
  });
  const { jwk, resealed } = openPrivateJwk(row.private_key);
  if (resealed) {
    await db.ltiToolKey.updateMany({
      where: { id: row.id, private_key: row.private_key },
      data: { private_key: resealed },
    });
  }
  return { kid: row.kid, key: await importJWK(jwk, 'RS256') };
}

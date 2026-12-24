/**
 * Sealing and opening the private half of Classmoji's LTI tool keys
 * (`lti_tool_keys.private_key`): AES-256-GCM under a key derived from
 * BETTER_AUTH_SECRET with the label `classmoji:lti-tool-key` (the public
 * development secret only when NODE_ENV is development or test). Node's
 * crypto only, so apps/admin (Workers with nodejs_compat), the webapp and the
 * Trigger tasks that sign client assertions all read the same format.
 * Key generation and rotation live in `@classmoji/auth/lti-tool-key`.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { authSecret } from './authSecret.ts';

/** A JSON Web Key, as stored (the RSA private members included). */
export type ToolKeyJwk = { kty: string; [member: string]: unknown };

const CIPHER_VERSION = 'v1';

/** The secret a key is sealed under; never the development one outside development and tests. */
const currentSecret = (): string => authSecret('LTI tool keys');

const cipherKey = (secret: string): Buffer =>
  createHash('sha256').update(`classmoji:lti-tool-key:${secret}`).digest();

/** Seals a private JWK under `secret` (the current one by default). */
export function sealPrivateJwk(jwk: ToolKeyJwk, secret = currentSecret()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cipherKey(secret), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(jwk), 'utf8'), cipher.final()]);
  return [CIPHER_VERSION, iv, cipher.getAuthTag(), data]
    .map(part => (typeof part === 'string' ? part : part.toString('base64url')))
    .join('.');
}

/** Opens a private JWK sealed under the current secret. */
export function openPrivateJwk(sealed: string): ToolKeyJwk {
  const [version, iv, tag, data] = sealed.split('.');
  if (version !== CIPHER_VERSION || !iv || !tag || data === undefined) {
    throw new Error('Unrecognized sealed tool key');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    cipherKey(currentSecret()),
    Buffer.from(iv, 'base64url')
  );
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  const plain = Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]);
  return JSON.parse(plain.toString('utf8')) as ToolKeyJwk;
}

/** Whether a sealed private half opens under the current secret (one sealed under an earlier secret does not). */
export function opensUnderCurrentSecret(sealed: string | null): boolean {
  if (sealed === null) return false;
  try {
    openPrivateJwk(sealed);
    return true;
  } catch {
    return false;
  }
}

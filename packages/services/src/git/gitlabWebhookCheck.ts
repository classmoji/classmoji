import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Whether a webhook delivery really comes from the Gitlab it claims to.
 *
 * Gitlab 19.1 and later sign each delivery of a hook that has a signing token
 * (the Standard Webhooks scheme): the headers `webhook-id`,
 * `webhook-timestamp` and `webhook-signature` (`v1,<base64>`, space
 * separated), an HMAC-SHA256 over `<id>.<timestamp>.<raw body>` keyed with the
 * base64 after `whsec_`. Older servers send only the hook's secret token, as
 * `X-Gitlab-Token`.
 *
 * A signature, when present, decides: a wrong one is refused even if the
 * token is right. Without one the token is compared, unless this Gitlab is
 * known to sign every hook (`signaturesRequired`), where a missing signature
 * is a refusal: otherwise whoever learned the token could simply leave the
 * signature out.
 *
 * https://docs.gitlab.com/user/project/integrations/webhooks/
 */

/** How far a signed delivery's timestamp may be from now, either way. */
export const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

export interface DeliveryCredentials {
  token: string;
  signingToken: string;
  signaturesRequired: boolean;
}

export type DeliveryCheck =
  | { ok: true; signed: boolean }
  | {
      ok: false;
      reason: 'bad_signature' | 'stale_timestamp' | 'signature_required' | 'bad_token';
    };

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The signature Gitlab sends for a delivery: base64 of the HMAC-SHA256. */
export function signDelivery(
  signingToken: string,
  id: string,
  timestamp: string,
  rawBody: Uint8Array
): string {
  const key = Buffer.from(signingToken.replace(/^whsec_/, ''), 'base64');
  return createHmac('sha256', key).update(`${id}.${timestamp}.`).update(rawBody).digest('base64');
}

export function checkDelivery(
  headers: Headers,
  rawBody: Uint8Array,
  credentials: DeliveryCredentials,
  now: Date = new Date()
): DeliveryCheck {
  const signature = headers.get('webhook-signature');
  if (signature !== null) {
    const id = headers.get('webhook-id') ?? '';
    const timestamp = headers.get('webhook-timestamp') ?? '';
    if (!id || !/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'bad_signature' };
    const age = Math.abs(now.getTime() / 1000 - Number(timestamp));
    if (age > SIGNATURE_TOLERANCE_SECONDS) return { ok: false, reason: 'stale_timestamp' };
    const expected = Buffer.from(
      signDelivery(credentials.signingToken, id, timestamp, rawBody),
      'base64'
    );
    const matches = signature
      .split(' ')
      .filter(entry => entry.startsWith('v1,'))
      .some(entry => safeEqual(expected, Buffer.from(entry.slice(3), 'base64')));
    return matches ? { ok: true, signed: true } : { ok: false, reason: 'bad_signature' };
  }
  if (credentials.signaturesRequired) return { ok: false, reason: 'signature_required' };
  const token = headers.get('x-gitlab-token') ?? '';
  return safeEqual(Buffer.from(credentials.token, 'utf8'), Buffer.from(token, 'utf8'))
    ? { ok: true, signed: false }
    : { ok: false, reason: 'bad_token' };
}

/**
 * Gitlab's own id for a delivery, the same across its retries: `webhook-id`
 * (19.0 and later), which equals the older `Idempotency-Key` (17.4 and
 * later). Null on servers that send neither.
 */
export function deliveryId(headers: Headers): string | null {
  const id = headers.get('webhook-id') || headers.get('idempotency-key');
  return id && id.length <= 200 ? id : null;
}

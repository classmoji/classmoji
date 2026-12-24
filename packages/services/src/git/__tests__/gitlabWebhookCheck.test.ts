/**
 * Whether a delivery to the web app's Gitlab receiver really comes from the
 * Gitlab it claims to.
 *
 * Gitlab 19.1 and later sign each delivery (Standard Webhooks: `v1,<base64>`
 * of an HMAC-SHA256 over `<webhook-id>.<webhook-timestamp>.<raw body>`, keyed
 * with the base64 after `whsec_`); older servers send only `X-Gitlab-Token`.
 * A signature, when present, decides. Without one the token is compared,
 * unless that Gitlab is known to sign every hook.
 *
 * The expected signatures here are computed independently of `signDelivery`,
 * so a change to what is signed fails.
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SIGNATURE_TOLERANCE_SECONDS,
  checkDelivery,
  deliveryId,
  signDelivery,
} from '../gitlabWebhookCheck.ts';

const KEY = Buffer.alloc(32, 7);
const SIGNING_TOKEN = `whsec_${KEY.toString('base64')}`;
const OTHER_SIGNING_TOKEN = `whsec_${Buffer.alloc(32, 9).toString('base64')}`;
const TOKEN = 'a'.repeat(64);
const NOW = new Date('2026-12-24T12:00:00.000Z');
const NOW_SECONDS = String(NOW.getTime() / 1000);
const ID = 'msg_2f9c1e';
const BODY = new TextEncoder().encode('{"object_kind":"push","ref":"refs/heads/main"}');

const CREDENTIALS = { token: TOKEN, signingToken: SIGNING_TOKEN, signaturesRequired: false };
const REQUIRED = { ...CREDENTIALS, signaturesRequired: true };

/** The signature as the Standard Webhooks scheme defines it, without `signDelivery`. */
const sign = (key: Buffer, id: string, timestamp: string, body: Uint8Array) =>
  createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`, 'utf8'), Buffer.from(body)]))
    .digest('base64');

const signed = (
  overrides: { id?: string; timestamp?: string; signature?: string; token?: string | null } = {}
) => {
  const id = overrides.id ?? ID;
  const timestamp = overrides.timestamp ?? NOW_SECONDS;
  const headers = new Headers({
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': overrides.signature ?? `v1,${sign(KEY, id, timestamp, BODY)}`,
  });
  if (overrides.token !== null) headers.set('x-gitlab-token', overrides.token ?? TOKEN);
  return headers;
};

describe('signDelivery', () => {
  it('is the base64 HMAC-SHA256 of `<id>.<timestamp>.<body>` under the key after whsec_', () => {
    expect(signDelivery(SIGNING_TOKEN, ID, NOW_SECONDS, BODY)).toBe(
      sign(KEY, ID, NOW_SECONDS, BODY)
    );
  });

  it('signs the raw bytes, not a decoded string', () => {
    // Not valid UTF-8: decoding and re-encoding would change it.
    const raw = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
    expect(signDelivery(SIGNING_TOKEN, ID, NOW_SECONDS, raw)).toBe(sign(KEY, ID, NOW_SECONDS, raw));
  });

  it('changes with the id, the timestamp, the body and the key', () => {
    const base = signDelivery(SIGNING_TOKEN, ID, NOW_SECONDS, BODY);
    expect(signDelivery(SIGNING_TOKEN, 'msg_other', NOW_SECONDS, BODY)).not.toBe(base);
    expect(signDelivery(SIGNING_TOKEN, ID, String(Number(NOW_SECONDS) + 1), BODY)).not.toBe(base);
    expect(signDelivery(SIGNING_TOKEN, ID, NOW_SECONDS, new TextEncoder().encode('{}'))).not.toBe(
      base
    );
    expect(signDelivery(OTHER_SIGNING_TOKEN, ID, NOW_SECONDS, BODY)).not.toBe(base);
  });
});

describe('checkDelivery: a signed delivery', () => {
  it('accepts a valid signature', () => {
    expect(checkDelivery(signed(), BODY, CREDENTIALS, NOW)).toEqual({ ok: true, signed: true });
    expect(checkDelivery(signed(), BODY, REQUIRED, NOW)).toEqual({ ok: true, signed: true });
  });

  it('accepts a valid signature whatever the token header says: the signature decides', () => {
    expect(checkDelivery(signed({ token: 'wrong' }), BODY, CREDENTIALS, NOW)).toEqual({
      ok: true,
      signed: true,
    });
    expect(checkDelivery(signed({ token: null }), BODY, CREDENTIALS, NOW)).toEqual({
      ok: true,
      signed: true,
    });
  });

  it('refuses a wrong signature even with the right token', () => {
    const wrong = `v1,${sign(Buffer.alloc(32, 9), ID, NOW_SECONDS, BODY)}`;
    expect(checkDelivery(signed({ signature: wrong }), BODY, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('refuses a signature made with another Gitlab’s signing token', () => {
    const theirs = `v1,${signDelivery(OTHER_SIGNING_TOKEN, ID, NOW_SECONDS, BODY)}`;
    expect(checkDelivery(signed({ signature: theirs }), BODY, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('refuses a valid signature over another body, id or timestamp', () => {
    const other = new TextEncoder().encode('{"object_kind":"push","ref":"refs/heads/evil"}');
    expect(checkDelivery(signed(), other, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });

    const headers = signed();
    headers.set('webhook-id', 'msg_replayed_under_a_new_id');
    expect(checkDelivery(headers, BODY, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });

    const moved = signed();
    moved.set('webhook-timestamp', String(Number(NOW_SECONDS) + 10));
    expect(checkDelivery(moved, BODY, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('accepts when any of several space-separated signatures is valid', () => {
    const valid = `v1,${sign(KEY, ID, NOW_SECONDS, BODY)}`;
    const rotated = `v1,${sign(Buffer.alloc(32, 9), ID, NOW_SECONDS, BODY)}`;
    for (const signature of [`${rotated} ${valid}`, `${valid} ${rotated}`, `v2,abc ${valid}`]) {
      expect(checkDelivery(signed({ signature }), BODY, CREDENTIALS, NOW)).toEqual({
        ok: true,
        signed: true,
      });
    }
  });

  it('refuses several signatures when none is valid', () => {
    const a = `v1,${sign(Buffer.alloc(32, 9), ID, NOW_SECONDS, BODY)}`;
    const b = `v1,${sign(Buffer.alloc(32, 3), ID, NOW_SECONDS, BODY)}`;
    expect(checkDelivery(signed({ signature: `${a} ${b}` }), BODY, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it.each([
    ['the right bytes under another version', (good: string) => `v2,${good}`],
    ['the right bytes with no version', (good: string) => good],
    ['the right bytes cut short', (good: string) => `v1,${good.slice(0, 20)}`],
    ['an empty v1 entry', () => 'v1,'],
    ['an empty header', () => ''],
    ['something that is not base64', () => 'v1,!!!!'],
  ])('refuses %s, and never falls back to the token', (_label, make) => {
    const signature = make(sign(KEY, ID, NOW_SECONDS, BODY));
    expect(checkDelivery(signed({ signature }), BODY, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it.each([
    ['one second past the tolerance, in the past', -(SIGNATURE_TOLERANCE_SECONDS + 1)],
    ['an hour old', -3600],
    ['one second past the tolerance, in the future', SIGNATURE_TOLERANCE_SECONDS + 1],
  ])('refuses a rightly signed delivery whose timestamp is %s', (_label, offset) => {
    const timestamp = String(Number(NOW_SECONDS) + offset);
    expect(checkDelivery(signed({ timestamp }), BODY, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'stale_timestamp',
    });
  });

  it.each([
    ['at the tolerance, in the past', -SIGNATURE_TOLERANCE_SECONDS],
    ['at the tolerance, in the future', SIGNATURE_TOLERANCE_SECONDS],
    ['a minute old', -60],
  ])('accepts a rightly signed delivery whose timestamp is %s', (_label, offset) => {
    const timestamp = String(Number(NOW_SECONDS) + offset);
    expect(checkDelivery(signed({ timestamp }), BODY, CREDENTIALS, NOW)).toEqual({
      ok: true,
      signed: true,
    });
  });

  it('allows five minutes either way', () => {
    expect(SIGNATURE_TOLERANCE_SECONDS).toBe(300);
  });

  it('measures the timestamp against the clock when no time is given', () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    expect(checkDelivery(signed({ timestamp }), BODY, CREDENTIALS)).toEqual({
      ok: true,
      signed: true,
    });
    expect(checkDelivery(signed(), BODY, CREDENTIALS, new Date(NOW.getTime() + 3_600_000))).toEqual(
      { ok: false, reason: 'stale_timestamp' }
    );
  });

  it.each([
    ['no webhook-id', { 'webhook-id': null }],
    ['no webhook-timestamp', { 'webhook-timestamp': null }],
    ['a timestamp that is not a number', { 'webhook-timestamp': 'now' }],
    ['a timestamp in milliseconds', { 'webhook-timestamp': `${NOW.getTime()}000` }],
    ['a negative timestamp', { 'webhook-timestamp': `-${NOW_SECONDS}` }],
    ['a fractional timestamp', { 'webhook-timestamp': `${NOW_SECONDS}.5` }],
  ])('refuses a signature with %s as a bad signature', (_label, change) => {
    const headers = signed();
    for (const [name, value] of Object.entries(change)) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
    expect(checkDelivery(headers, BODY, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });
});

describe('checkDelivery: an unsigned delivery', () => {
  const unsigned = (token?: string) =>
    new Headers(token === undefined ? {} : { 'x-gitlab-token': token });

  it('falls back to the token on a Gitlab that is not known to sign', () => {
    expect(checkDelivery(unsigned(TOKEN), BODY, CREDENTIALS, NOW)).toEqual({
      ok: true,
      signed: false,
    });
  });

  it.each([
    ['a wrong token of the same length', 'b'.repeat(64)],
    ['a prefix of the token', TOKEN.slice(0, 63)],
    ['the token with more after it', `${TOKEN}a`],
    ['an empty token', ''],
    ['the signing token in the token’s place', SIGNING_TOKEN],
  ])('refuses %s', (_label, token) => {
    expect(checkDelivery(unsigned(token), BODY, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'bad_token',
    });
  });

  it('refuses a delivery with neither a signature nor a token', () => {
    expect(checkDelivery(unsigned(), BODY, CREDENTIALS, NOW)).toEqual({
      ok: false,
      reason: 'bad_token',
    });
  });

  it('refuses a missing signature on a Gitlab known to sign every hook, even with the right token', () => {
    expect(checkDelivery(unsigned(TOKEN), BODY, REQUIRED, NOW)).toEqual({
      ok: false,
      reason: 'signature_required',
    });
    expect(checkDelivery(unsigned(), BODY, REQUIRED, NOW)).toEqual({
      ok: false,
      reason: 'signature_required',
    });
  });

  it('does not take the id and timestamp headers alone for a signature', () => {
    const headers = new Headers({
      'webhook-id': ID,
      'webhook-timestamp': NOW_SECONDS,
      'x-gitlab-token': TOKEN,
    });
    expect(checkDelivery(headers, BODY, CREDENTIALS, NOW)).toEqual({ ok: true, signed: false });
    expect(checkDelivery(headers, BODY, REQUIRED, NOW)).toEqual({
      ok: false,
      reason: 'signature_required',
    });
  });
});

describe('deliveryId', () => {
  it('is webhook-id when Gitlab sends it', () => {
    expect(deliveryId(new Headers({ 'webhook-id': 'msg_1' }))).toBe('msg_1');
  });

  it('prefers webhook-id over Idempotency-Key', () => {
    expect(deliveryId(new Headers({ 'idempotency-key': 'idem_1', 'webhook-id': 'msg_1' }))).toBe(
      'msg_1'
    );
  });

  it('is Idempotency-Key on a server that sends no webhook-id', () => {
    expect(deliveryId(new Headers({ 'Idempotency-Key': 'idem_1' }))).toBe('idem_1');
  });

  it('falls through an empty webhook-id to Idempotency-Key', () => {
    expect(deliveryId(new Headers({ 'webhook-id': '', 'idempotency-key': 'idem_1' }))).toBe(
      'idem_1'
    );
  });

  it('is null on a server that sends neither, or only empty ones', () => {
    expect(deliveryId(new Headers())).toBeNull();
    expect(deliveryId(new Headers({ 'webhook-id': '' }))).toBeNull();
    expect(deliveryId(new Headers({ 'webhook-id': '', 'idempotency-key': '' }))).toBeNull();
    expect(deliveryId(new Headers({ 'x-gitlab-event-uuid': 'uuid-1' }))).toBeNull();
  });

  it('is null for an id too long to be one (over 200 characters)', () => {
    expect(deliveryId(new Headers({ 'webhook-id': 'x'.repeat(200) }))).toBe('x'.repeat(200));
    expect(deliveryId(new Headers({ 'webhook-id': 'x'.repeat(201) }))).toBeNull();
  });
});

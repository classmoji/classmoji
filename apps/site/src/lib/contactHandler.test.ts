import { describe, expect, it, vi } from 'vitest';
import { createMemoryLimiter } from './contactGuard';
import { contactConfig, handleContact, type ContactContext } from './contactHandler';

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const RESEND = 'https://api.resend.com/emails';
const KEYS = { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' };

/** A fetch that answers siteverify with `turnstile` and Resend with 200, recording the URLs called. */
function network(turnstile: unknown = { success: true }, turnstileStatus = 200) {
  const calls: string[] = [];
  const send = vi.fn(async (url: unknown, init?: RequestInit) => {
    calls.push(String(url));
    if (String(url) === SITEVERIFY) return Response.json(turnstile, { status: turnstileStatus });
    if (String(url) === RESEND) return Response.json({ id: 'email' });
    throw new Error(`unexpected fetch: ${String(url)} ${init?.method}`);
  });
  return { send: send as unknown as typeof fetch, calls, mock: send };
}

const context = (
  env: Record<string, string | undefined>,
  send: typeof fetch,
  extra: Partial<ContactContext> = {}
): ContactContext => ({
  runtime: 'node',
  env: { RESEND_API_KEY: 're_key', ...env },
  memory: createMemoryLimiter(),
  clientAddress: () => '203.0.113.7',
  fetch: send,
  log: vi.fn(),
  ...extra,
});

const post = (fields: Record<string, string>, json = true) =>
  new Request('https://classmoji.io/api/contact', {
    method: 'POST',
    headers: json ? { Accept: 'application/json' } : {},
    body: new URLSearchParams({
      name: 'Ada',
      email: 'ada@school.edu',
      message: 'Hello',
      ...fields,
    }),
  });

describe('contactConfig', () => {
  it('gives the page the site key, never the secret, when the check is on', async () => {
    const response = contactConfig({ env: KEYS, log: vi.fn() });
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ turnstileSiteKey: 'site' });
    expect(text).not.toContain('secret');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('says the check is off when a key is missing', async () => {
    for (const env of [{}, { TURNSTILE_SITE_KEY: 'site' }, { TURNSTILE_SECRET_KEY: 'secret' }]) {
      const response = contactConfig({ env, log: vi.fn() });
      expect(await response.json()).toEqual({ turnstileSiteKey: null });
    }
  });
});

describe('handleContact with Turnstile on', () => {
  it('verifies the token, with the visitor address, before it sends', async () => {
    const { send, calls, mock } = network();
    const response = await handleContact(
      post({ 'cf-turnstile-response': 'good-token' }),
      context(KEYS, send)
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(calls).toEqual([SITEVERIFY, RESEND]);
    expect(Object.fromEntries(mock.mock.calls[0][1]?.body as URLSearchParams)).toEqual({
      secret: 'secret',
      response: 'good-token',
      remoteip: '203.0.113.7',
    });
  });

  it('refuses a form with no token, without calling Cloudflare or Resend or spending the limit', async () => {
    const { send, calls } = network();
    const memory = createMemoryLimiter({ max: 1 });
    const ctx = context(KEYS, send, { memory });
    const response = await handleContact(post({}), ctx);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/could not confirm you are a person/i);
    expect(calls).toEqual([]);
    // The one attempt the limiter allows is still there.
    expect((await handleContact(post({ 'cf-turnstile-response': 'good' }), ctx)).status).toBe(200);
  });

  it('refuses a token Cloudflare refuses and sends nothing', async () => {
    const { send, calls } = network({ success: false, 'error-codes': ['timeout-or-duplicate'] });
    const response = await handleContact(
      post({ 'cf-turnstile-response': 'used-token' }),
      context(KEYS, send)
    );
    expect(response.status).toBe(400);
    expect((await response.json()).ok).toBe(false);
    expect(calls).toEqual([SITEVERIFY]);
  });

  it('sends nothing and tells the visitor to email when Cloudflare gives no verdict', async () => {
    for (const { send, calls } of [
      network({ success: false, 'error-codes': ['invalid-input-secret'] }),
      network({}, 500),
    ]) {
      const response = await handleContact(
        post({ 'cf-turnstile-response': 'token' }),
        context(KEYS, send)
      );
      expect(response.status).toBe(503);
      expect((await response.json()).error).toContain('hello@classmoji.io');
      expect(calls).toEqual([SITEVERIFY]);
    }
  });

  it('redirects a post without JavaScript back to the page with the reason', async () => {
    const { send } = network({ success: false, 'error-codes': ['invalid-input-response'] });
    const missing = await handleContact(post({}, false), context(KEYS, send));
    expect(missing.status).toBe(303);
    expect(missing.headers.get('location')).toBe('/contact?error=verify#form');
    const refused = await handleContact(
      post({ 'cf-turnstile-response': 'bad' }, false),
      context(KEYS, send)
    );
    expect(refused.headers.get('location')).toBe('/contact?error=verify#form');
  });

  it('keeps the honeypot first: a filled one is answered as sent, with no call at all', async () => {
    const { send, calls } = network();
    const response = await handleContact(post({ website: 'spam.example' }), context(KEYS, send));
    expect(response.status).toBe(200);
    expect(calls).toEqual([]);
  });

  it('keeps the limits ahead of the check: an address over its limit never reaches Cloudflare', async () => {
    const { send, calls } = network({ success: false, 'error-codes': ['invalid-input-response'] });
    const ctx = context(KEYS, send, { memory: createMemoryLimiter({ max: 2 }) });
    const attempt = () => handleContact(post({ 'cf-turnstile-response': 'bad' }), ctx);
    expect((await attempt()).status).toBe(400);
    expect((await attempt()).status).toBe(400);
    expect((await attempt()).status).toBe(429);
    expect(calls).toEqual([SITEVERIFY, SITEVERIFY]);
  });

  it('does not spend a token when there is no Resend key to send with', async () => {
    const { send, calls } = network();
    const response = await handleContact(
      post({ 'cf-turnstile-response': 'good' }),
      context({ ...KEYS, RESEND_API_KEY: undefined }, send)
    );
    expect(response.status).toBe(503);
    expect(calls).toEqual([]);
  });
});

describe('handleContact before the Turnstile keys are set', () => {
  it('sends a message as before, with no token and no call to Cloudflare', async () => {
    for (const env of [{}, { TURNSTILE_SITE_KEY: 'site' }, { TURNSTILE_SECRET_KEY: 'secret' }]) {
      const { send, calls } = network();
      const response = await handleContact(post({}), context(env, send));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(calls).toEqual([RESEND]);
    }
  });

  it('still validates the fields', async () => {
    const { send, calls } = network();
    const response = await handleContact(post({ email: 'not-an-email' }), context({}, send));
    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
  });
});

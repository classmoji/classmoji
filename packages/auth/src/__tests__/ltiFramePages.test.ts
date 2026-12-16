/**
 * The pages a launch inside the LMS page's frame is answered with: the
 * platform storage pages (their reply check, their CSP and the frame list they
 * name) and "Open in a new tab" (a form post of the handoff, never a URL), and
 * the same-origin check the storage value and the handoff are taken behind.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  openTabPage,
  STORAGE_REPLY_JS,
  STORAGE_SCRIPT,
  STORAGE_TARGET_RE,
  storageGetPage,
  storageKey,
  storageOrigin,
  storagePutPage,
} from '../lti/framePages.ts';
import { sameOriginPost } from '../lti/handlers.ts';

type Reply = { ok: boolean; value?: string } | null;
const storageReply = new Function(`${STORAGE_REPLY_JS}; return storageReply;`)() as (
  data: unknown,
  origin: string,
  fromFrame: boolean,
  expected: { origin: string; subject: string; id: string; key: string }
) => Reply;

const ORIGIN = 'https://sso.canvaslms.com';
const KEY = storageKey('s'.repeat(40));
const expected = { origin: ORIGIN, subject: 'lti.get_data.response', id: 'm1', key: KEY };
const reply = (over: Record<string, unknown> = {}) => ({
  subject: 'lti.get_data.response',
  message_id: 'm1',
  key: KEY,
  value: 'signed-state',
  ...over,
});

describe('the storage reply check', () => {
  it("takes the request's own reply from the platform's frame and origin", () => {
    expect(storageReply(reply(), ORIGIN, true, expected)).toEqual({
      ok: true,
      value: 'signed-state',
    });
  });

  it('ignores a reply from another frame, another origin, subject or message id', () => {
    expect(storageReply(reply(), ORIGIN, false, expected)).toBeNull();
    expect(storageReply(reply(), 'https://evil.example', true, expected)).toBeNull();
    expect(storageReply(reply({ subject: 'lti.put_data.response' }), ORIGIN, true, expected)).toBeNull();
    expect(storageReply(reply({ message_id: 'm2' }), ORIGIN, true, expected)).toBeNull();
    expect(storageReply('not an object', ORIGIN, true, expected)).toBeNull();
  });

  it('refuses an error, another key, or no usable value', () => {
    expect(storageReply(reply({ error: { code: 'x' } }), ORIGIN, true, expected)).toEqual({ ok: false });
    expect(storageReply(reply({ key: storageKey('t'.repeat(40)) }), ORIGIN, true, expected)).toEqual({
      ok: false,
    });
    expect(storageReply(reply({ value: null }), ORIGIN, true, expected)).toEqual({ ok: false });
    expect(storageReply(reply({ value: 'x'.repeat(4097) }), ORIGIN, true, expected)).toEqual({
      ok: false,
    });
  });
});

const cspOf = (response: Response) => response.headers.get('content-security-policy') ?? '';
const hashOf = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

describe('the storage pages', () => {
  const frameSources = ['https://school.instructure.com'];

  it("allow their own script by hash and name only the platform's frame origins", async () => {
    const put = storagePutPage({
      target: 'post_message_forwarding',
      origin: ORIGIN,
      state: 's'.repeat(40),
      value: 'signed</script><script>alert(1)</script>',
      next: 'https://sso.canvaslms.com/api/lti/authorize_redirect?x=1',
      frameSources,
    });
    const csp = cspOf(put);
    expect(csp).toContain(`script-src ${hashOf(STORAGE_SCRIPT)}`);
    expect(csp).toContain('frame-ancestors https://school.instructure.com');
    expect(csp).toContain("default-src 'none'");
    expect(put.headers.get('referrer-policy')).toBe('same-origin');
    const html = await put.text();
    // The value cannot close the data block.
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html).toContain('\\u003c/script>');
  });

  it('the get page posts the launch back to /lti/launch with the storage target', async () => {
    const get = storageGetPage({
      target: '_parent',
      origin: ORIGIN,
      state: 's'.repeat(40),
      idToken: 'a.b.c"><x',
      frameSources,
    });
    const html = await get.text();
    expect(html).toContain('action="/lti/launch"');
    expect(html).toContain('name="lti_storage_state"');
    expect(html).not.toContain('a.b.c"><x');
    expect(cspOf(get)).toContain("form-action 'self'");
  });

  it("answers frame-ancestors 'none' when no frame origin is known", () => {
    const page = openTabPage({ handoff: 'h', frameSources: [] });
    expect(cspOf(page)).toContain("frame-ancestors 'none'");
  });

  it('storageOrigin takes an https auth URL only', () => {
    expect(storageOrigin('https://sso.canvaslms.com/api/lti/authorize_redirect')).toBe(ORIGIN);
    expect(storageOrigin('http://sso.canvaslms.com/x')).toBeNull();
    expect(storageOrigin('not a url')).toBeNull();
  });

  it('a storage target is _parent or a plain frame name', () => {
    expect(STORAGE_TARGET_RE.test('_parent')).toBe(true);
    expect(STORAGE_TARGET_RE.test('post_message_forwarding')).toBe(true);
    expect(STORAGE_TARGET_RE.test('_top')).toBe(false);
    expect(STORAGE_TARGET_RE.test("x'; alert(1)")).toBe(false);
  });
});

describe('Open in a new tab', () => {
  it('posts the handoff in its body to /lti/resume in a new tab, with no script', async () => {
    const page = openTabPage({
      handoff: 'id.binding',
      frameSources: ['https://school.instructure.com'],
    });
    const html = await page.text();
    expect(html).toMatch(/<form method="post" action="\/lti\/resume" target="_blank"/);
    expect(html).toContain('name="handoff" value="id.binding"');
    expect(html).not.toMatch(/resume\?/);
    expect(cspOf(page)).toContain("script-src 'none'");
    expect(cspOf(page)).toContain('frame-ancestors https://school.instructure.com');
  });
});

describe('sameOriginPost', () => {
  const before = process.env.WEBAPP_URL;
  afterEach(() => {
    process.env.WEBAPP_URL = before;
  });
  const post = (headers: Record<string, string>) =>
    new Request('https://app.example.test/lti/launch', { method: 'POST', headers });

  it('trusts Sec-Fetch-Site when the browser sends it', () => {
    expect(sameOriginPost(post({ 'sec-fetch-site': 'same-origin' }))).toBe(true);
    expect(sameOriginPost(post({ 'sec-fetch-site': 'cross-site' }))).toBe(false);
    expect(sameOriginPost(post({ 'sec-fetch-site': 'same-site' }))).toBe(false);
    expect(
      sameOriginPost(post({ 'sec-fetch-site': 'cross-site', origin: 'https://app.example.test' }))
    ).toBe(false);
  });

  it("otherwise needs an Origin equal to the webapp's", () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    expect(sameOriginPost(post({ origin: 'https://app.example.test' }))).toBe(true);
    expect(sameOriginPost(post({ origin: 'https://evil.example' }))).toBe(false);
    expect(sameOriginPost(post({ origin: 'null' }))).toBe(false);
    expect(sameOriginPost(post({}))).toBe(false);
  });
});

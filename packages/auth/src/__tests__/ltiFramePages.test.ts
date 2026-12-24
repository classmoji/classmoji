/**
 * The pages a launch inside the LMS page's frame is answered with: the
 * platform storage pages (their reply check, their CSP and the frame list they
 * name) and "Open in a new tab" (a form post of the handoff, never a URL), and
 * the same-origin check the storage value and the handoff are taken behind.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  confirmPage,
  deepLinkResponsePage,
  frameCheckPage,
  LMS_POST_REFERRER_POLICY,
  noticePage,
  openTabPage,
  TAB_OPENER_REFERRER_POLICY,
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
    expect(
      storageReply(reply({ subject: 'lti.put_data.response' }), ORIGIN, true, expected)
    ).toBeNull();
    expect(storageReply(reply({ message_id: 'm2' }), ORIGIN, true, expected)).toBeNull();
    expect(storageReply('not an object', ORIGIN, true, expected)).toBeNull();
  });

  it('refuses an error, another key, or no usable value', () => {
    expect(storageReply(reply({ error: { code: 'x' } }), ORIGIN, true, expected)).toEqual({
      ok: false,
    });
    expect(
      storageReply(reply({ key: storageKey('t'.repeat(40)) }), ORIGIN, true, expected)
    ).toEqual({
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
  // MUTATION: leave the frame pages' `same-origin` on it → Safari gives the
  // new tab that policy, and Coursera's later launch form there posts with
  // `Origin: null`; this fails.
  it('opens the tab with a referrer policy that keeps an LMS form post its Origin', () => {
    for (const page of [
      openTabPage({ handoff: 'id.binding', frameSources: [ORIGIN] }),
      openTabPage({
        handoff: 'id.binding',
        frameSources: [ORIGIN],
        finish: 'state',
        finishFrame: 'f',
      }),
    ]) {
      expect(page.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    }
    expect(TAB_OPENER_REFERRER_POLICY).toBe('strict-origin-when-cross-origin');
    // A frame page that opens no tab keeps `same-origin`.
    expect(
      frameCheckPage({ check: 'c', frame: 'f', frameSources: [ORIGIN] }).headers.get(
        'referrer-policy'
      )
    ).toBe('same-origin');
  });
});

describe('the deep linking response page', () => {
  // MUTATION: leave the frame pages' `same-origin` on it → its cross-site
  // post to the LMS goes with `Origin: null`; this fails.
  it('posts to the LMS with our origin as its referrer, top level and framed', () => {
    for (const frameSources of [[], [ORIGIN]]) {
      const page = deepLinkResponsePage({
        jwt: 'a.b.c',
        returnUrl: 'https://school.instructure.com/courses/1/deep_linking_response',
        frameSources,
      });
      expect(page.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      expect(cspOf(page)).toContain('form-action https://school.instructure.com');
    }
    expect(LMS_POST_REFERRER_POLICY).toBe('strict-origin-when-cross-origin');
  });
});

describe('"Continue as …?"', () => {
  // MUTATION: render the name as plain title text → this fails.
  it('sets the name apart in a box of its own that isolates its direction, escaped', async () => {
    const page = confirmPage({ confirm: 'c', name: 'Ada <b>', className: 'Web' });
    const html = await page.text();
    expect(html).toContain(
      '<p class="title">Continue as <bdi class="name">Ada &#60;b&#62;</bdi>?</p>'
    );
    // Styled in light and dark from the page's hashed style (no inline style).
    expect(html).toMatch(/\.name \{[^}]*background: #eff1f3/);
    expect(html).toMatch(/prefers-color-scheme: dark[\s\S]*\.name \{ background: #262c36/);
    expect(html).not.toContain('style="');
    expect(await confirmPage({ confirm: 'c', name: null, className: null }).text()).toContain(
      '<p class="title">Continue to Classmoji?</p>'
    );
  });
});

describe('the frame check page', () => {
  // MUTATION: put the Continue button outside <noscript> → this fails.
  it('posts itself, with a button only where scripts do not run', async () => {
    const page = frameCheckPage({ check: 'id.binding', frame: 'signed', frameSources: [ORIGIN] });
    const html = await page.text();
    expect(html).toContain('name="frame" value="signed"');
    expect(html).toMatch(/<noscript><p><button type="submit">Continue<\/button><\/p><\/noscript>/);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(cspOf(page)).toContain("form-action 'self';");
  });
});

describe('sameOriginPost', () => {
  const before = process.env.WEBAPP_URL;
  afterEach(() => {
    // An unset variable is deleted again: assigning undefined would store "undefined".
    if (before === undefined) delete process.env.WEBAPP_URL;
    else process.env.WEBAPP_URL = before;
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

  it('from a framed page, takes a cross-site post only with an Origin equal to ours', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    const framed = (headers: Record<string, string>) =>
      sameOriginPost(post(headers), process.env, { fromFramedPage: true });
    const cross = { 'sec-fetch-site': 'cross-site' };
    expect(framed({ ...cross, origin: 'https://app.example.test' })).toBe(true);
    expect(framed({ ...cross, origin: 'https://evil.example' })).toBe(false);
    expect(framed({ ...cross, origin: 'https://app.example.test.evil.example' })).toBe(false);
    expect(framed({ ...cross, origin: 'null' })).toBe(false);
    expect(framed(cross)).toBe(false);
    expect(framed({ 'sec-fetch-site': 'same-site', origin: 'https://app.example.test' })).toBe(
      false
    );
    expect(framed({ 'sec-fetch-site': 'same-origin' })).toBe(true);

    // MUTATION: accept the request's own origin for a cross-site post → this fails.
    const elsewhere = new Request('https://internal.example.test:3000/lti/resume', {
      method: 'POST',
      headers: { ...cross, origin: 'https://internal.example.test:3000' },
    });
    expect(sameOriginPost(elsewhere, process.env, { fromFramedPage: true })).toBe(false);
    delete process.env.WEBAPP_URL;
    expect(framed({ ...cross, origin: 'https://app.example.test' })).toBe(false);
  });
});

describe('the framed pages’ button', () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(i => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };

  /**
   * The value `property` takes in a rule whose selector is exactly `selector`
   * in `css` (the last such rule wins), or null.
   */
  const declared = (css: string, selector: string, property: string): string | null => {
    let found: string | null = null;
    for (const [, sel, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (sel!.trim() !== selector) continue;
      for (const decl of body!.split(';')) {
        const [name, ...rest] = decl.split(':');
        if (name?.trim() === property) found = rest.join(':').trim();
      }
    }
    return found;
  };

  // MUTATION: a light blue for the button (base or dark rule) → this fails.
  // Deleting the dark rule falls back to the base rule, as the browser does.
  it('keeps white text at 4.5:1 or more, at rest and on hover, in light and dark', async () => {
    const html = await noticePage({ reason: 'refused', frameSources: [] }).text();
    const style = /<style[^>]*>([\s\S]*?)<\/style>/.exec(html)![1]!;
    const at = style.indexOf('@media (prefers-color-scheme: dark)');
    expect(at).toBeGreaterThan(0);
    const base = style.slice(0, at);
    const dark = style.slice(style.indexOf('{', at) + 1);
    for (const mode of ['light', 'dark'] as const) {
      // The colour that applies in this mode: the dark rule's, else the base rule's.
      const applied = (selector: string, property: string) =>
        (mode === 'dark' ? declared(dark, selector, property) : null) ??
        declared(base, selector, property);
      const text = applied('button', 'color');
      const rest = applied('button', 'background');
      const hover = applied('button:hover', 'background') ?? rest;
      expect(text).toBe('#fff');
      for (const background of [rest, hover]) {
        expect(background, `${mode} button background`).toMatch(/^#[0-9a-f]{6}$/);
        expect(contrast('#ffffff', background!), `${mode} ${background}`).toBeGreaterThanOrEqual(
          4.5
        );
      }
    }
  });
});

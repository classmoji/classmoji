/**
 * Unit tests for class-site response headers.
 *
 * The two failures these exist to prevent are both silent:
 *
 *  1. A signed-in member's page landing in a SHARED cache, where the next
 *     anonymous visitor is served their members-only content.
 *  2. A leaf route's `headers` export replacing the parent's and taking the
 *     CSP with it. React Router does not merge headers across the route
 *     chain, and a site with no CSP looks exactly like a site with one.
 */

import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

import {
  DARK_MODE_SCRIPT_HASH,
  contentSecurityPolicy,
  hasSessionCookie,
  routeSiteHeaders,
  sessionCookieRegexFor,
  siteHeaders,
} from '~/site/headers.server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const request = (headers: Record<string, string> = {}): Request =>
  new Request('http://cs52.lvh.me/syllabus', { headers });

const anonymous = () => request();

const directive = (csp: string, name: string) =>
  csp.split('; ').find(part => part.startsWith(`${name} `));
const signedIn = () => request({ cookie: 'classmoji.session_token=abc123' });

test.describe('cache policy', () => {
  test('a public page for an anonymous visitor is shared-cacheable for 60s', () => {
    const headers = siteHeaders({ request: anonymous(), cacheable: true });
    expect(headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(headers.get('Vary')).toBe('Cookie');
  });

  test('no stale-while-revalidate — a page turned private must stop serving promptly', () => {
    const headers = siteHeaders({ request: anonymous(), cacheable: true });
    expect(headers.get('Cache-Control')).not.toContain('stale-while-revalidate');
  });

  test('a session cookie forces private, no-store even when the caller asked to cache', () => {
    const headers = siteHeaders({ request: signedIn(), cacheable: true });
    expect(headers.get('Cache-Control')).toBe('private, no-store');
    expect(headers.get('Vary')).toBe('Cookie');
  });

  test('a non-cacheable anonymous response is no-store', () => {
    const headers = siteHeaders({ request: anonymous(), cacheable: false });
    expect(headers.get('Cache-Control')).toBe('no-store');
  });

  test('the secure cookie variant counts as a session', () => {
    expect(hasSessionCookie(request({ cookie: '__Secure-classmoji.session_token=x' }))).toBe(true);
  });

  test('the LMS frame session cookie counts as a session', () => {
    expect(hasSessionCookie(request({ cookie: '__Secure-classmoji.lti_frame_token=x' }))).toBe(
      true
    );
    expect(hasSessionCookie(request({ cookie: 'not-classmoji.lti_frame_token=x' }))).toBe(false);
  });

  test('an unrelated cookie is not a session', () => {
    expect(hasSessionCookie(request({ cookie: 'ab_test=1; theme=dark' }))).toBe(false);
    // Guards against a substring match on a lookalike cookie name.
    expect(hasSessionCookie(request({ cookie: 'not-classmoji.session_token=x' }))).toBe(false);
  });

  test('no cookie header at all is anonymous', () => {
    expect(hasSessionCookie(anonymous())).toBe(false);
  });
});

/**
 * The session cookie name is CONFIGURABLE (`COOKIE_PREFIX`), and staging runs
 * `classmoji-staging` so its sessions do not shadow production's on a shared
 * parent domain. A matcher hardcoded to `classmoji.` therefore sees a real
 * staging session as ANONYMOUS — and a signed-in member's members-only page
 * goes out `public, max-age=60`, into a shared cache, to be handed to the next
 * visitor. Nothing looks broken while it happens.
 */
test.describe('the session-cookie matcher tracks COOKIE_PREFIX', () => {
  const staging = sessionCookieRegexFor('classmoji-staging');

  test('a staging-prefixed session cookie matches', () => {
    expect(staging.test('classmoji-staging.session_token=abc')).toBe(true);
    expect(staging.test('theme=dark; classmoji-staging.session_token=abc')).toBe(true);
  });

  test('the __Secure- variant matches under a custom prefix too', () => {
    expect(staging.test('__Secure-classmoji-staging.session_token=abc')).toBe(true);
  });

  test('the production cookie name does NOT match under the staging prefix', () => {
    expect(staging.test('classmoji.session_token=abc')).toBe(false);
    // The `-` and `.` in the prefix are escaped, not treated as regex syntax.
    expect(staging.test('classmojiXstaging.session_token=abc')).toBe(false);
    expect(staging.test('classmoji-stagingXsession_token=abc')).toBe(false);
  });

  test('a lookalike cookie name still cannot smuggle a session', () => {
    expect(staging.test('not-classmoji-staging.session_token=abc')).toBe(false);
    expect(staging.test('xclassmoji-staging.session_token=abc')).toBe(false);
  });

  /**
   * End-to-end, in a process that actually boots with the staging prefix —
   * `COOKIE_PREFIX` is resolved at import time, so this is the only way to
   * exercise the real module constant rather than the exported builder.
   *
   * It also pins a second property on purpose: `headers.server.ts` must stay
   * importable by bare node, i.e. it must NOT grow an import of
   * `@classmoji/auth/server` (betterAuth + Prisma + the service layer) just to
   * read one string.
   */
  test('a staging deployment serves a signed-in member private, no-store', () => {
    const script = [
      "const m = await import('./app/site/headers.server.ts');",
      "const request = new Request('http://cs52.lvh.me/syllabus', {",
      "  headers: { cookie: 'classmoji-staging.session_token=abc' },",
      '});',
      'const headers = m.siteHeaders({ request, cacheable: true });',
      'console.log(JSON.stringify({',
      "  cacheControl: headers.get('Cache-Control'),",
      '  staging: m.hasSessionCookie(request),',
      "  production: m.hasSessionCookie(new Request('http://cs52.lvh.me/syllabus', {",
      "    headers: { cookie: 'classmoji.session_token=abc' },",
      '  })),',
      '}));',
    ].join('\n');

    const stdout = execFileSync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script],
      {
        cwd: path.join(__dirname, '../..'),
        env: { ...process.env, COOKIE_PREFIX: 'classmoji-staging' },
        encoding: 'utf-8',
      }
    );

    expect(JSON.parse(stdout.trim().split('\n').pop()!)).toEqual({
      cacheControl: 'private, no-store',
      staging: true,
      production: false,
    });
  });
});

test.describe('security headers', () => {
  test('every response carries the full baseline', () => {
    const headers = siteHeaders({ request: anonymous(), cacheable: true });
    expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(headers.get('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=()');
  });

  // CHANGED with the reader island (was: `script-src` = the dark-mode and
  // copy-script hashes, `connect-src 'none'`, on every response). Now:
  //   - every response: the dark-mode hash only (the copy script is gone);
  //   - a document that mounts the reader island additionally admits this
  //     origin's `/assets/` (`'self'` in dev), and `connect-src 'self'` on the
  //     class subdomain only (`'none'` on a custom domain).
  test('a response with no reader runs exactly the dark-mode script and connects nowhere', () => {
    const csp = siteHeaders({ request: anonymous() }).get('Content-Security-Policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(directive(csp, 'script-src')).toBe(`script-src ${DARK_MODE_SCRIPT_HASH}`);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain("'self' 'sha256");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(directive(csp, 'connect-src')).toBe("connect-src 'none'");
  });

  test('a reader document on the subdomain: scripts from its /assets/ only, connections to itself', () => {
    const csp =
      siteHeaders({
        request: anonymous(),
        reader: { assetsOrigin: 'https://cs52.classmoji.io', connect: true },
      }).get('Content-Security-Policy') ?? '';
    expect(directive(csp, 'script-src')).toBe(
      `script-src https://cs52.classmoji.io/assets/ ${DARK_MODE_SCRIPT_HASH}`
    );
    expect(directive(csp, 'connect-src')).toBe("connect-src 'self'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src 'self' https: data:");
    expect(csp).toContain("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com");
    expect(csp).toContain("media-src 'self' https:");
    expect(csp).toContain('frame-src https:');
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'self'");
  });

  test('a reader document on a custom domain connects nowhere', () => {
    const csp = contentSecurityPolicy({
      assetsOrigin: 'https://course.example.edu',
      connect: false,
    });
    expect(directive(csp, 'script-src')).toBe(
      `script-src https://course.example.edu/assets/ ${DARK_MODE_SCRIPT_HASH}`
    );
    expect(directive(csp, 'connect-src')).toBe("connect-src 'none'");
  });

  test("in dev (no build origin) the island's modules come from 'self'", () => {
    const csp = contentSecurityPolicy({ assetsOrigin: null, connect: true });
    expect(directive(csp, 'script-src')).toBe(`script-src 'self' ${DARK_MODE_SCRIPT_HASH}`);
  });

  test('a document with no reader runs exactly the dark-mode script', () => {
    // The class site's old static render also ran an inline copy script; its
    // hash must not come back. Pinned exactly, so no other hash can either.
    for (const reader of [null, undefined]) {
      expect(directive(contentSecurityPolicy(reader), 'script-src')).toBe(
        `script-src ${DARK_MODE_SCRIPT_HASH}`
      );
    }
  });

  test('frame-ancestors names first-party origins, never a tenant wildcard', () => {
    const csp = siteHeaders({ request: anonymous() }).get('Content-Security-Policy') ?? '';
    const clause = csp.split('; ').find(part => part.startsWith('frame-ancestors')) ?? '';
    expect(clause).not.toContain('*');
    // Whatever the environment resolves to, it must be explicit origins.
    expect(clause.length).toBeGreaterThan('frame-ancestors '.length);
  });

  test('frame-ancestors admits the webapp, the pages host and the slide viewer', () => {
    const previous = {
      WEBAPP_URL: process.env.WEBAPP_URL,
      PAGES_URL: process.env.PAGES_URL,
      SLIDES_URL: process.env.SLIDES_URL,
    };
    process.env.WEBAPP_URL = 'https://app.example.test';
    process.env.PAGES_URL = 'https://pages.example.test';
    process.env.SLIDES_URL = 'https://slides.example.test/';
    try {
      const csp = siteHeaders({ request: anonymous() }).get('Content-Security-Policy') ?? '';
      const clause = csp.split('; ').find(part => part.startsWith('frame-ancestors')) ?? '';
      // Decks embed site pages, so the slide viewer must be able to frame them.
      expect(clause).toBe(
        'frame-ancestors https://app.example.test https://pages.example.test https://slides.example.test'
      );
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('noindex is opt-in', () => {
    expect(siteHeaders({ request: anonymous() }).get('X-Robots-Tag')).toBeNull();
    expect(siteHeaders({ request: anonymous(), noindex: true }).get('X-Robots-Tag')).toBe(
      'noindex'
    );
  });
});

test.describe('the CSP script hash tracks root.tsx', () => {
  /**
   * `root.tsx` is owned by another workstream and does not export its inline
   * dark-mode script, so the hash in headers.server.ts is a constant. This
   * re-derives it from the source: editing that script without updating the
   * constant breaks a test here, rather than breaking the CSP in production
   * (where the symptom is "dark mode stopped working", days later).
   */
  test('the hardcoded hash matches the script root.tsx actually inlines', () => {
    const rootPath = path.join(__dirname, '../../app/root.tsx');
    const source = fs.readFileSync(rootPath, 'utf-8');

    const match = source.match(/const DARK_MODE_SCRIPT = `([\s\S]*?)`;/);
    expect(match, 'DARK_MODE_SCRIPT not found in root.tsx — has it been renamed?').toBeTruthy();

    const derived = crypto.createHash('sha256').update(match![1], 'utf8').digest('base64');
    expect(`'sha256-${derived}'`).toBe(DARK_MODE_SCRIPT_HASH);
  });

  // CHANGED with the reader island (was: exactly the dark-mode AND copy
  // scripts). The reader's module script comes from the page route
  // (`ReaderIsland`), from /assets/, never inline.
  test('root.tsx inlines exactly the dark-mode script in the site document', () => {
    const rootPath = path.join(__dirname, '../../app/root.tsx');
    const source = fs.readFileSync(rootPath, 'utf-8');

    // Just the SiteDocument component — the declaration that follows it (and
    // the app's own error boundary) legitimately render <Scripts/>.
    const start = source.indexOf('const SiteDocument');
    expect(start, 'SiteDocument not found in root.tsx').toBeGreaterThan(-1);
    const end = source.indexOf('const Root', start);
    expect(end, 'Root not found after SiteDocument').toBeGreaterThan(start);
    const siteDocument = source.slice(start, end);

    const inlineScripts =
      siteDocument.match(/dangerouslySetInnerHTML=\{\{ __html: (\w+) \}\}/g) ?? [];
    expect(inlineScripts, 'site document must inline exactly the dark-mode script').toEqual([
      'dangerouslySetInnerHTML={{ __html: DARK_MODE_SCRIPT }}',
    ]);
    expect(siteDocument.match(/dangerouslySetInnerHTML/g)).toHaveLength(1);
    // A script bundle on a site page would defeat the whole design.
    expect(siteDocument).not.toContain('<Scripts');
    expect(siteDocument).not.toContain('<ScrollRestoration');
  });
});

test.describe('route headers export', () => {
  test('CSP survives when only a leaf loader produced headers', () => {
    const loaderHeaders = siteHeaders({ request: anonymous(), cacheable: true });
    const merged = routeSiteHeaders({ loaderHeaders });

    expect(merged.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(merged.get('Cache-Control')).toBe('public, max-age=60');
    expect(merged.get('Vary')).toBe('Cookie');
    expect(merged.get('X-Robots-Tag')).toBeNull();
  });

  test('CSP is present even when nothing supplied headers at all', () => {
    const merged = routeSiteHeaders({});
    expect(merged.get('Content-Security-Policy')).toContain("default-src 'none'");
    // With no information about the request, refuse to cache and refuse to index.
    expect(merged.get('Cache-Control')).toBe('no-store');
    expect(merged.get('X-Robots-Tag')).toBe('noindex');
  });

  test('an undecorated error response still gets the security baseline', () => {
    const errorHeaders = new Headers({ 'Cache-Control': 'no-store' });
    const merged = routeSiteHeaders({ errorHeaders });

    expect(merged.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(merged.get('X-Content-Type-Options')).toBe('nosniff');
    expect(merged.get('Cache-Control')).toBe('no-store');
    expect(merged.get('X-Robots-Tag')).toBe('noindex');
  });

  test('an error overrides a cacheable loader decision', () => {
    const loaderHeaders = siteHeaders({ request: anonymous(), cacheable: true });
    const errorHeaders = siteHeaders({ request: anonymous(), cacheable: false, noindex: true });
    const merged = routeSiteHeaders({ loaderHeaders, errorHeaders });

    expect(merged.get('Cache-Control')).toBe('no-store');
    expect(merged.get('X-Robots-Tag')).toBe('noindex');
  });

  test('a leaf decision beats the parent shell', () => {
    const parentHeaders = siteHeaders({ request: anonymous(), cacheable: false });
    const loaderHeaders = siteHeaders({ request: anonymous(), cacheable: true });
    const merged = routeSiteHeaders({ parentHeaders, loaderHeaders });

    expect(merged.get('Cache-Control')).toBe('public, max-age=60');
  });

  test("a reader document's policy reaches the response; an error's narrower one wins over it", () => {
    const reader = { assetsOrigin: 'https://cs52.classmoji.io', connect: true };
    const parentHeaders = siteHeaders({ request: anonymous() });
    const loaderHeaders = siteHeaders({ request: anonymous(), cacheable: true, reader });
    const merged = routeSiteHeaders({ parentHeaders, loaderHeaders });
    expect(directive(merged.get('Content-Security-Policy') ?? '', 'connect-src')).toBe(
      "connect-src 'self'"
    );
    expect(merged.get('Content-Security-Policy')).toContain('https://cs52.classmoji.io/assets/');

    const errorHeaders = siteHeaders({ request: anonymous(), noindex: true });
    const failed = routeSiteHeaders({ parentHeaders, loaderHeaders, errorHeaders });
    expect(failed.get('Content-Security-Policy')).not.toContain('/assets/');
    expect(directive(failed.get('Content-Security-Policy') ?? '', 'connect-src')).toBe(
      "connect-src 'none'"
    );
  });

  test('a resource route content type survives the merge', () => {
    const loaderHeaders = siteHeaders({
      request: anonymous(),
      cacheable: true,
      contentType: 'text/plain; charset=utf-8',
    });
    const merged = routeSiteHeaders({ loaderHeaders });
    expect(merged.get('Content-Type')).toBe('text/plain; charset=utf-8');
  });
});

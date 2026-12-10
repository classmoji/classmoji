/**
 * Unit tests for class-site host detection (server/siteHost.ts).
 *
 * These run in the Playwright runner WITHOUT a browser or the dev stack — the
 * module under test is pure (no express instance, no network). It carries the
 * security boundary of the class-sites feature:
 *  - the Host header is attacker-controlled, so classification must be strict
 *    and must never redirect;
 *  - the canonical (editor) host must never be mistaken for a class site;
 *  - the internal /_site namespace must not be reachable from outside;
 *  - the rewrite must preserve the raw URL byte-for-byte (percent-encoding);
 *  - an unset SITE_BASE_DOMAIN must leave the whole feature inert.
 */

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

import { test, expect } from '@playwright/test';
import type { NextFunction, Request, Response } from 'express';
import { isReservedPageSlug } from '@classmoji/utils';
import {
  buildSiteLoadContext,
  classifyHost,
  computeSiteUrl,
  createSiteHostMiddleware,
  hasDotSegment,
  isHealthRequest,
  parseHostHeader,
  resolveSiteHostConfig,
  resolveSiteRequest,
  SITE_API_PATHS,
  type SiteHostConfig,
} from '../../server/siteHost.ts';

/** The pages server's entry, whose static mounts run before the site rewrite. */
const SERVER_ENTRY = fileURLToPath(new URL('../../server.ts', import.meta.url));

/** Dev-shaped config: sites on lvh.me, editor on localhost. */
const devConfig: SiteHostConfig = {
  siteBaseDomain: 'lvh.me',
  canonicalHosts: ['localhost'],
};

/** Prod-shaped config: the canonical host ALSO matches the site pattern. */
const prodConfig: SiteHostConfig = {
  siteBaseDomain: 'classmoji.io',
  canonicalHosts: ['pages.classmoji.io'],
};

/** Feature off. */
const inertConfig: SiteHostConfig = {
  siteBaseDomain: null,
  canonicalHosts: ['localhost'],
};

// ─── classifyHost: site hosts ────────────────────────────────────────────────

test.describe('classifyHost — site hosts', () => {
  test('a single-label subdomain of the base domain is a site', () => {
    expect(classifyHost('cs52.lvh.me', devConfig)).toEqual({ kind: 'site', subdomain: 'cs52' });
  });

  test('strips exactly one :port suffix', () => {
    expect(classifyHost('cs52.lvh.me:7140', devConfig)).toEqual({
      kind: 'site',
      subdomain: 'cs52',
    });
  });

  test('strips one trailing dot (fully-qualified form)', () => {
    expect(classifyHost('cs52.lvh.me.', devConfig)).toEqual({ kind: 'site', subdomain: 'cs52' });
  });

  test('strips the port before the trailing dot', () => {
    expect(classifyHost('cs52.lvh.me.:7140', devConfig)).toEqual({
      kind: 'site',
      subdomain: 'cs52',
    });
  });

  test('case folds to a lowercase subdomain', () => {
    expect(classifyHost('CS52.LVH.ME', devConfig)).toEqual({ kind: 'site', subdomain: 'cs52' });
  });

  test('accepts interior hyphens and digits in the label', () => {
    expect(classifyHost('cs52-fall-2026.lvh.me', devConfig)).toEqual({
      kind: 'site',
      subdomain: 'cs52-fall-2026',
    });
  });
});

// ─── classifyHost: non-site hosts ────────────────────────────────────────────

test.describe('classifyHost — rejections', () => {
  test('multi-label hosts are unknown, NOT a site', () => {
    // a.b.lvh.me must not resolve to a site named "a.b" or "b".
    expect(classifyHost('a.b.lvh.me', devConfig)).toEqual({ kind: 'unknown' });
  });

  test('the bare base domain is unknown', () => {
    expect(classifyHost('lvh.me', devConfig)).toEqual({ kind: 'unknown' });
  });

  test('a host that merely ends with the base domain string is unknown', () => {
    expect(classifyHost('evillvh.me', devConfig)).toEqual({ kind: 'unknown' });
  });

  test('an unrelated host is unknown', () => {
    expect(classifyHost('evil.example.com', devConfig)).toEqual({ kind: 'unknown' });
  });

  test('labels that are not valid DNS labels are unknown', () => {
    expect(classifyHost('-lead.lvh.me', devConfig)).toEqual({ kind: 'unknown' });
    expect(classifyHost('trail-.lvh.me', devConfig)).toEqual({ kind: 'unknown' });
    expect(classifyHost('under_score.lvh.me', devConfig)).toEqual({ kind: 'unknown' });
  });

  test('commas (header smuggling) are invalid', () => {
    expect(classifyHost('cs52.lvh.me,evil.com', devConfig)).toEqual({ kind: 'invalid' });
  });

  test('whitespace is invalid', () => {
    expect(classifyHost('cs52.lvh.me evil.com', devConfig)).toEqual({ kind: 'invalid' });
    expect(classifyHost('cs52.lvh.me\t', devConfig)).toEqual({ kind: 'invalid' });
    expect(classifyHost(' cs52.lvh.me', devConfig)).toEqual({ kind: 'invalid' });
  });

  test('non-ASCII is invalid', () => {
    expect(classifyHost('cs52.lvh.mé', devConfig)).toEqual({ kind: 'invalid' });
  });

  test('userinfo (@) is invalid', () => {
    expect(classifyHost('user@cs52.lvh.me', devConfig)).toEqual({ kind: 'invalid' });
  });

  test('multiple colons are invalid', () => {
    expect(classifyHost('cs52.lvh.me:80:80', devConfig)).toEqual({ kind: 'invalid' });
    expect(classifyHost('[::1]', devConfig)).toEqual({ kind: 'invalid' });
  });

  test('a non-numeric port is invalid', () => {
    expect(classifyHost('cs52.lvh.me:port', devConfig)).toEqual({ kind: 'invalid' });
  });

  test('empty labels are invalid', () => {
    expect(classifyHost('.lvh.me', devConfig)).toEqual({ kind: 'invalid' });
    expect(classifyHost('cs52..lvh.me', devConfig)).toEqual({ kind: 'invalid' });
  });

  test('a missing or empty Host header is invalid', () => {
    expect(classifyHost(undefined, devConfig)).toEqual({ kind: 'invalid' });
    expect(classifyHost('', devConfig)).toEqual({ kind: 'invalid' });
    expect(classifyHost(['a.lvh.me', 'b.lvh.me'], devConfig)).toEqual({ kind: 'invalid' });
  });

  test('hosts longer than 255 chars are invalid', () => {
    const long = `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}.lvh.me`;
    expect(long.length).toBeGreaterThan(255);
    expect(classifyHost(long, devConfig)).toEqual({ kind: 'invalid' });
  });

  test('labels longer than 63 chars are invalid', () => {
    expect(classifyHost(`${'a'.repeat(64)}.lvh.me`, devConfig)).toEqual({ kind: 'invalid' });
  });
});

// ─── classifyHost: canonical hosts ───────────────────────────────────────────

test.describe('classifyHost — canonical hosts', () => {
  test('the PAGES_URL host is canonical even though it matches the site pattern', () => {
    // pages.classmoji.io is a valid single label under classmoji.io — canonical
    // MUST win, or the editor host becomes a class site named "pages".
    expect(classifyHost('pages.classmoji.io', prodConfig)).toEqual({ kind: 'canonical' });
  });

  test('another single-label host under the same base domain is still a site', () => {
    expect(classifyHost('cs52.classmoji.io', prodConfig)).toEqual({
      kind: 'site',
      subdomain: 'cs52',
    });
  });

  test('localhost and 127.0.0.1 are always canonical', () => {
    expect(classifyHost('localhost', devConfig)).toEqual({ kind: 'canonical' });
    expect(classifyHost('localhost:7140', devConfig)).toEqual({ kind: 'canonical' });
    expect(classifyHost('127.0.0.1:7140', devConfig)).toEqual({ kind: 'canonical' });
  });

  test('parseHostHeader normalizes to a bare lowercase hostname', () => {
    expect(parseHostHeader('CS52.LVH.ME.:7140')).toBe('cs52.lvh.me');
    expect(parseHostHeader('localhost:3000')).toBe('localhost');
  });
});

// ─── rewrite path computation ────────────────────────────────────────────────

test.describe('computeSiteUrl', () => {
  test('root becomes the bare site prefix', () => {
    expect(computeSiteUrl('/', 'cs52')).toBe('/_site/cs52');
  });

  test('root with a query keeps the query on the bare prefix', () => {
    expect(computeSiteUrl('/?q=1', 'cs52')).toBe('/_site/cs52?q=1');
  });

  test('a nested path is prefixed verbatim', () => {
    expect(computeSiteUrl('/syllabus/week-1', 'cs52')).toBe('/_site/cs52/syllabus/week-1');
  });

  test('percent-encoding and query strings survive byte-for-byte', () => {
    expect(computeSiteUrl('/page%2Fname?q=a%20b', 'cs52')).toBe('/_site/cs52/page%2Fname?q=a%20b');
    expect(computeSiteUrl('/a+b?x=1&y=%26%3D', 'cs52')).toBe('/_site/cs52/a+b?x=1&y=%26%3D');
    expect(computeSiteUrl('/caf%C3%A9', 'cs52')).toBe('/_site/cs52/caf%C3%A9');
  });

  test('trailing slashes and empty queries are untouched', () => {
    expect(computeSiteUrl('/docs/', 'cs52')).toBe('/_site/cs52/docs/');
    expect(computeSiteUrl('/docs?', 'cs52')).toBe('/_site/cs52/docs?');
  });
});

// ─── resolveSiteRequest ──────────────────────────────────────────────────────

test.describe('resolveSiteRequest — site hosts', () => {
  test('rewrites onto the internal namespace', () => {
    expect(resolveSiteRequest('/about', 'cs52.lvh.me:7140', devConfig)).toEqual({
      action: 'rewrite',
      url: '/_site/cs52/about',
      subdomain: 'cs52',
    });
  });

  test('rewrites the root request', () => {
    expect(resolveSiteRequest('/', 'cs52.lvh.me', devConfig)).toMatchObject({
      action: 'rewrite',
      url: '/_site/cs52',
    });
  });

  test('preserves the raw URL byte-for-byte through the rewrite', () => {
    expect(resolveSiteRequest('/page%2Fname?q=a%20b', 'cs52.lvh.me', devConfig)).toMatchObject({
      action: 'rewrite',
      url: '/_site/cs52/page%2Fname?q=a%20b',
    });
  });

  test('refuses React Router single-fetch (.data) requests', () => {
    expect(resolveSiteRequest('/about.data', 'cs52.lvh.me', devConfig)).toEqual({
      action: 'not-found',
      reason: 'data-request',
    });
  });

  test('refuses .data even with a query string', () => {
    expect(resolveSiteRequest('/about.data?_routes=root', 'cs52.lvh.me', devConfig)).toEqual({
      action: 'not-found',
      reason: 'data-request',
    });
  });

  test('does not refuse paths that merely contain ".data"', () => {
    expect(resolveSiteRequest('/about.data.html', 'cs52.lvh.me', devConfig)).toMatchObject({
      action: 'rewrite',
    });
  });

  /**
   * `/health` no longer bypasses classification in the resolver — the
   * middleware answers it first (see the express-wrapper describe below), so
   * from the resolver's point of view a tenant host asking for `/health` is
   * just another site path. `.well-known` is allowed on non-site hosts ONLY:
   * on a tenant host it must not serve the editor app.
   */
  test('.well-known does NOT escape the rewrite on a site host', () => {
    expect(resolveSiteRequest('/.well-known/zzz', 'cs52.lvh.me', devConfig)).toEqual({
      action: 'rewrite',
      url: '/_site/cs52/.well-known/zzz',
      subdomain: 'cs52',
    });
    expect(
      resolveSiteRequest('/.well-known/acme-challenge/token', 'cs52.lvh.me', devConfig)
    ).toMatchObject({ action: 'rewrite' });
  });

  test('.well-known still passes on the canonical host and on unknown hosts', () => {
    expect(resolveSiteRequest('/.well-known/zzz', 'localhost:7140', devConfig)).toEqual({
      action: 'pass',
    });
    expect(
      resolveSiteRequest('/.well-known/acme-challenge/token', 'totally-unknown.example', devConfig)
    ).toEqual({ action: 'pass' });
    // …but an invalid Host header still gets nothing.
    expect(resolveSiteRequest('/.well-known/zzz', 'a,b', devConfig)).toEqual({
      action: 'not-found',
      reason: 'invalid-host',
    });
  });

  test('the resolver no longer special-cases /health', () => {
    expect(resolveSiteRequest('/health', 'cs52.lvh.me', devConfig)).toMatchObject({
      action: 'rewrite',
      url: '/_site/cs52/health',
    });
    expect(resolveSiteRequest('/health', 'totally-unknown.example', devConfig)).toEqual({
      action: 'not-found',
      reason: 'unknown-host',
    });
  });
});

// ─── dot-segment traversal ───────────────────────────────────────────────────

/**
 * `@react-router/express` rebuilds the request URL with `new URL(originalUrl)`,
 * and the WHATWG parser removes `.` / `..` segments — AFTER this middleware has
 * classified and rewritten. So `/../../api/pages/x` on a TENANT host normalizes
 * straight back into the canonical route tree with none of the site's headers,
 * and `/x/../_site/cs52` on the CANONICAL host walks into the internal
 * namespace past the `/_site` guard. Both were reproduced over raw sockets.
 */
test.describe('dot-segment traversal', () => {
  test('hasDotSegment flags plain and single-encoded dot segments', () => {
    for (const path of [
      '/../../health',
      '/..',
      '/./x',
      '/a/../b',
      '/%2e%2e/x',
      '/%2E%2E/x',
      '/%2e/x',
      '/x/%2E/y',
    ]) {
      expect(hasDotSegment(path), `${path} should be flagged`).toBe(true);
    }
  });

  /**
   * The WHATWG URL parser treats `\` as a path separator for http(s) and
   * STRIPS tab/LF/CR before parsing at all — so `/..\..\api/pages/x` and
   * `/.<TAB>./x` both collapse exactly like `/../../…` does. A dot-segment
   * check that only split on `/` saw one innocent-looking segment and waved
   * them through, which put the tenant→canonical escape right back.
   */
  const BACKSLASH = String.fromCharCode(92);

  test('hasDotSegment flags the separators the URL parser also honours', () => {
    for (const path of [
      `/..${BACKSLASH}..${BACKSLASH}api/pages/x`,
      `/x/..${BACKSLASH}_site/cs52`,
      `/%2e%2e${BACKSLASH}%2e%2e/api/x`,
      '/.\t./x',
      '/.\n./x',
      '/.\r./x',
    ]) {
      expect(hasDotSegment(path), `${JSON.stringify(path)} should be flagged`).toBe(true);
      // …and every one of them really does collapse, which is why it matters.
      expect(new URL(path, 'http://x').pathname).not.toBe(path);
    }
  });

  test('a backslash traversal cannot escape a tenant host into the canonical tree', () => {
    const url = `/..${BACKSLASH}..${BACKSLASH}api/pages/x`;
    // Without the refusal this rewrites to `/_site/cs52/..\..\api/pages/x`,
    // which the adapter re-parses as `/api/pages/x` — the editor's API, served
    // off a class-site domain.
    expect(new URL(`/_site/cs52${url}`, 'http://x').pathname).toBe('/api/pages/x');
    expect(resolveSiteRequest(url, 'cs52.lvh.me', devConfig)).toEqual({
      action: 'not-found',
      reason: 'dot-segment',
    });
  });

  test('hasDotSegment leaves legitimate slugs alone', () => {
    for (const path of [
      '/',
      '/syllabus',
      '/%252e',
      '/foo.bar',
      '/...',
      '/..a',
      '/a..',
      '/.well-known/acme-challenge/token',
      '/caf%C3%A9',
      '/page%2Fname',
      '/.hidden',
      // The parser does not decode these, so they stay literal text.
      '/%5c../x',
      '/.%09./x',
    ]) {
      expect(hasDotSegment(path), `${path} should NOT be flagged`).toBe(false);
      // The negatives are only safe because they do not collapse either.
      expect(new URL(path, 'http://x').pathname, `${path} unexpectedly collapsed`).toBe(path);
    }
  });

  const traversals = [
    '/../../health',
    '/../../',
    '/../../api/pages/x',
    '/../dali/page',
    '/%2e%2e/%2e%2e/health',
    '/%2E%2E/x',
    '/a/../_site/cs52/x',
  ];

  for (const url of traversals) {
    test(`site host refuses ${url}`, () => {
      expect(resolveSiteRequest(url, 'cs52.lvh.me:7140', devConfig)).toEqual({
        action: 'not-found',
        reason: 'dot-segment',
      });
    });

    test(`canonical host refuses ${url}`, () => {
      expect(resolveSiteRequest(url, 'localhost:7140', devConfig)).toEqual({
        action: 'not-found',
        reason: 'dot-segment',
      });
    });
  }

  test('the canonical host cannot walk into /_site through a dot segment', () => {
    for (const url of [
      '/./_site/cs52',
      '/x/../_site/cs52/secret',
      '/%2e/_site/cs52',
      '/./_site/cs52/syllabus.data',
    ]) {
      expect(resolveSiteRequest(url, 'localhost:7140', devConfig), url).toMatchObject({
        action: 'not-found',
      });
    }
  });

  test('a site host cannot smuggle a .data request through a dot segment', () => {
    expect(resolveSiteRequest('/./syllabus.data', 'cs52.lvh.me', devConfig)).toEqual({
      action: 'not-found',
      reason: 'dot-segment',
    });
    expect(resolveSiteRequest('/x/../syllabus.data', 'cs52.lvh.me', devConfig)).toEqual({
      action: 'not-found',
      reason: 'dot-segment',
    });
  });

  test('a dot segment cannot borrow the /health or /.well-known bypass', () => {
    expect(resolveSiteRequest('/health/../_site/cs52', 'localhost:7140', devConfig)).toEqual({
      action: 'not-found',
      reason: 'dot-segment',
    });
    expect(resolveSiteRequest('/.well-known/../_site/cs52', 'localhost:7140', devConfig)).toEqual({
      action: 'not-found',
      reason: 'dot-segment',
    });
  });

  test('query strings do not hide a traversal, and are not searched for one', () => {
    expect(resolveSiteRequest('/../x?a=1', 'cs52.lvh.me', devConfig)).toEqual({
      action: 'not-found',
      reason: 'dot-segment',
    });
    // A `..` inside the QUERY is just data.
    expect(resolveSiteRequest('/syllabus?next=/../x', 'cs52.lvh.me', devConfig)).toMatchObject({
      action: 'rewrite',
      url: '/_site/cs52/syllabus?next=/../x',
    });
  });

  test('legitimate slugs that merely look like traversal still resolve, byte-for-byte', () => {
    expect(resolveSiteRequest('/%252e', 'cs52.lvh.me', devConfig)).toMatchObject({
      action: 'rewrite',
      url: '/_site/cs52/%252e',
    });
    expect(resolveSiteRequest('/foo.bar', 'cs52.lvh.me', devConfig)).toMatchObject({
      action: 'rewrite',
      url: '/_site/cs52/foo.bar',
    });
    expect(resolveSiteRequest('/...', 'cs52.lvh.me', devConfig)).toMatchObject({
      action: 'rewrite',
      url: '/_site/cs52/...',
    });
    expect(resolveSiteRequest('/syllabus', 'cs52.lvh.me', devConfig)).toMatchObject({
      action: 'rewrite',
      url: '/_site/cs52/syllabus',
    });
    expect(resolveSiteRequest('/caf%C3%A9?q=a%20b', 'cs52.lvh.me', devConfig)).toMatchObject({
      action: 'rewrite',
      url: '/_site/cs52/caf%C3%A9?q=a%20b',
    });
    // And the canonical host keeps serving its own traffic.
    expect(resolveSiteRequest('/cs52/page-id?edit=1', 'localhost:7140', devConfig)).toEqual({
      action: 'pass',
    });
  });

  test('inert config stays inert — traversal included', () => {
    expect(resolveSiteRequest('/../../health', 'cs52.lvh.me', inertConfig)).toEqual({
      action: 'pass',
    });
  });
});

test.describe('resolveSiteRequest — canonical hosts', () => {
  test('blocks the internal namespace', () => {
    expect(resolveSiteRequest('/_site/cs52', 'localhost:7140', devConfig)).toEqual({
      action: 'not-found',
      reason: 'internal-path',
    });
    expect(resolveSiteRequest('/_site', 'localhost:7140', devConfig)).toEqual({
      action: 'not-found',
      reason: 'internal-path',
    });
  });

  test('does not block paths that merely start with the same characters', () => {
    expect(resolveSiteRequest('/_sitemap.xml', 'localhost:7140', devConfig)).toEqual({
      action: 'pass',
    });
  });

  test('passes normal editor traffic through untouched', () => {
    expect(resolveSiteRequest('/cs52/page-id?edit=1', 'localhost:7140', devConfig)).toEqual({
      action: 'pass',
    });
    expect(resolveSiteRequest('/cs52/page-id.data', 'localhost:7140', devConfig)).toEqual({
      action: 'pass',
    });
  });
});

test.describe('resolveSiteRequest — unknown and invalid hosts', () => {
  test('unknown hosts 404 (never redirect)', () => {
    expect(resolveSiteRequest('/', 'evil.example.com', devConfig)).toEqual({
      action: 'not-found',
      reason: 'unknown-host',
    });
  });

  test('invalid hosts 404', () => {
    expect(resolveSiteRequest('/', 'cs52.lvh.me,evil.com', devConfig)).toEqual({
      action: 'not-found',
      reason: 'invalid-host',
    });
    expect(resolveSiteRequest('/', undefined, devConfig)).toEqual({
      action: 'not-found',
      reason: 'invalid-host',
    });
  });
});

test.describe('resolveSiteRequest — inert (SITE_BASE_DOMAIN unset)', () => {
  test('every request passes through, whatever the host', () => {
    expect(resolveSiteRequest('/foo', 'cs52.lvh.me', inertConfig)).toEqual({ action: 'pass' });
    expect(resolveSiteRequest('/foo', 'evil.example.com', inertConfig)).toEqual({ action: 'pass' });
    expect(resolveSiteRequest('/foo', undefined, inertConfig)).toEqual({ action: 'pass' });
    expect(resolveSiteRequest('/_site/cs52', 'localhost', inertConfig)).toEqual({ action: 'pass' });
  });
});

// ─── config resolution / boot behaviour ──────────────────────────────────────

test.describe('resolveSiteHostConfig', () => {
  test('unset or blank SITE_BASE_DOMAIN leaves the feature inert', () => {
    expect(resolveSiteHostConfig({}).siteBaseDomain).toBeNull();
    expect(resolveSiteHostConfig({ SITE_BASE_DOMAIN: '' }).siteBaseDomain).toBeNull();
    expect(resolveSiteHostConfig({ SITE_BASE_DOMAIN: '   ' }).siteBaseDomain).toBeNull();
    expect(resolveSiteHostConfig({ SITE_BASE_DOMAIN: undefined }).siteBaseDomain).toBeNull();
  });

  test('derives the canonical host from PAGES_URL', () => {
    expect(
      resolveSiteHostConfig({
        PAGES_URL: 'https://pages.classmoji.io',
        SITE_BASE_DOMAIN: 'classmoji.io',
      })
    ).toEqual({ siteBaseDomain: 'classmoji.io', canonicalHosts: ['pages.classmoji.io'] });

    expect(resolveSiteHostConfig({ PAGES_URL: 'http://localhost:7140' }).canonicalHosts).toEqual([
      'localhost',
    ]);
  });

  test('a malformed PAGES_URL is tolerated (loopback stays canonical)', () => {
    expect(resolveSiteHostConfig({ PAGES_URL: 'not a url' }).canonicalHosts).toEqual([]);
    expect(classifyHost('localhost', resolveSiteHostConfig({ PAGES_URL: 'not a url' }))).toEqual({
      kind: 'canonical',
    });
  });

  test('accepts bare lowercase domains', () => {
    expect(resolveSiteHostConfig({ SITE_BASE_DOMAIN: 'lvh.me' }).siteBaseDomain).toBe('lvh.me');
    expect(resolveSiteHostConfig({ SITE_BASE_DOMAIN: ' classmoji.io ' }).siteBaseDomain).toBe(
      'classmoji.io'
    );
  });

  test('a malformed SITE_BASE_DOMAIN throws (fail closed at boot)', () => {
    const bad = [
      'https://classmoji.io',
      'Classmoji.io',
      'classmoji.io:443',
      '.classmoji.io',
      'classmoji.io.',
      'classmoji',
      'classmoji.io/pages',
      'class moji.io',
      '*.classmoji.io',
    ];
    for (const value of bad) {
      expect(
        () => resolveSiteHostConfig({ SITE_BASE_DOMAIN: value }),
        `expected ${value} to be rejected`
      ).toThrow(/SITE_BASE_DOMAIN/);
    }
  });

  test('createSiteHostMiddleware throws at construction, not per-request', () => {
    expect(() => createSiteHostMiddleware({ SITE_BASE_DOMAIN: 'https://classmoji.io' })).toThrow(
      /SITE_BASE_DOMAIN/
    );
    expect(() => createSiteHostMiddleware({})).not.toThrow();
  });
});

// ─── express wrappers ────────────────────────────────────────────────────────

type FakeRes = {
  statusCode: number | null;
  headers: Record<string, string>;
  body: string | null;
  status(code: number): FakeRes;
  setHeader(name: string, value: string): void;
  send(body: string): void;
};

const fakeRes = (): FakeRes => {
  const res: FakeRes = {
    statusCode: null,
    headers: {},
    body: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    setHeader(name, value) {
      res.headers[name.toLowerCase()] = value;
    },
    send(body) {
      res.body = body;
    },
  };
  return res;
};

const fakeReq = (url: string, headers: Record<string, string> = {}): Request =>
  ({ url, originalUrl: url, headers }) as unknown as Request;

test.describe('createSiteHostMiddleware', () => {
  test('the sanitizer always drops X-Forwarded-Host', () => {
    const { sanitizeForwardedHost } = createSiteHostMiddleware({});
    const req = fakeReq('/', { host: 'localhost', 'x-forwarded-host': 'cs52.lvh.me' });
    let nexted = false;

    sanitizeForwardedHost(
      req,
      fakeRes() as unknown as Response,
      (() => {
        nexted = true;
      }) as NextFunction
    );

    expect(req.headers['x-forwarded-host']).toBeUndefined();
    expect(nexted).toBe(true);
  });

  test('a site request rewrites BOTH req.url and req.originalUrl', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware({
      SITE_BASE_DOMAIN: 'lvh.me',
      PAGES_URL: 'http://localhost:7140',
    });
    const req = fakeReq('/syllabus?week=1', { host: 'cs52.lvh.me:7140' });
    let nexted = false;

    rewriteSiteRequests(
      req,
      fakeRes() as unknown as Response,
      (() => {
        nexted = true;
      }) as NextFunction
    );

    expect(req.url).toBe('/_site/cs52/syllabus?week=1');
    expect(req.originalUrl).toBe('/_site/cs52/syllabus?week=1');
    expect(nexted).toBe(true);
  });

  test('an unknown host gets a no-store, noindex 404 and never reaches the app', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware({ SITE_BASE_DOMAIN: 'lvh.me' });
    const req = fakeReq('/', { host: 'evil.example.com' });
    const res = fakeRes();
    let nexted = false;

    rewriteSiteRequests(
      req,
      res as unknown as Response,
      (() => {
        nexted = true;
      }) as NextFunction
    );

    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(404);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toBe('noindex');
    expect(res.body).toBeTruthy();
    expect(req.url).toBe('/');
  });

  test('the canonical host cannot reach /_site', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware({
      SITE_BASE_DOMAIN: 'lvh.me',
      PAGES_URL: 'http://localhost:7140',
    });
    const req = fakeReq('/_site/cs52/secret', { host: 'localhost:7140' });
    const res = fakeRes();
    let nexted = false;

    rewriteSiteRequests(
      req,
      res as unknown as Response,
      (() => {
        nexted = true;
      }) as NextFunction
    );

    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(404);
  });

  /**
   * `/health` is answered by the middleware itself, before classification.
   * Routing it into the app would serve the editor document — with its
   * hydration payload and root.tsx's session/user/membership lookup — off every
   * tenant domain, which is what the old `isAlwaysAllowed` bypass did.
   */
  test('isHealthRequest matches the exact raw path only', () => {
    expect(isHealthRequest('/health')).toBe(true);
    expect(isHealthRequest('/health?verbose=1')).toBe(true);
    expect(isHealthRequest('/healthz')).toBe(false);
    expect(isHealthRequest('/health/x')).toBe(false);
    // Matched RAW, so the normalized form never gets a 200 (see below).
    expect(isHealthRequest('/../../health')).toBe(false);
  });

  // A first path segment the server answers before the site rewrite is one no
  // page can be reached at, so no page may hold it as its slug: the probe, and
  // the client build's mount in server.ts (`app.use('/assets', …)`).
  test('every segment answered before the site rewrite is a reserved page slug', () => {
    expect(isHealthRequest('/health')).toBe(true);
    expect(isReservedPageSlug('health')).toBe(true);
    expect(readFileSync(SERVER_ENTRY, 'utf8')).toMatch(/app\.use\(\s*'\/assets'/);
    expect(isReservedPageSlug('assets')).toBe(true);
  });

  test('/health answers 200 text/plain on ANY host, without reaching the app', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware({
      SITE_BASE_DOMAIN: 'lvh.me',
      PAGES_URL: 'http://localhost:7140',
    });

    for (const host of ['localhost:7140', 'cs52.lvh.me', 'evil.example.com', 'a,b']) {
      const res = fakeRes();
      let nexted = false;
      rewriteSiteRequests(
        fakeReq('/health', { host }),
        res as unknown as Response,
        (() => {
          nexted = true;
        }) as NextFunction
      );

      expect(nexted, `host ${host} leaked /health into the app`).toBe(false);
      expect(res.statusCode, `host ${host}`).toBe(200);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toBe('ok\n');
    }
  });

  test('a traversal that normalizes to /health gets a 404, not a 200', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware({
      SITE_BASE_DOMAIN: 'lvh.me',
      PAGES_URL: 'http://localhost:7140',
    });
    const req = fakeReq('/../../health', { host: 'cs52.lvh.me' });
    const res = fakeRes();
    let nexted = false;

    rewriteSiteRequests(
      req,
      res as unknown as Response,
      (() => {
        nexted = true;
      }) as NextFunction
    );

    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(404);
    expect(req.url).toBe('/../../health');
  });

  test('a tenant-host traversal never reaches the canonical route tree', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware({
      SITE_BASE_DOMAIN: 'lvh.me',
      PAGES_URL: 'http://localhost:7140',
    });
    const req = fakeReq('/../../api/pages/cs52', { host: 'cs52.lvh.me' });
    const res = fakeRes();
    let nexted = false;

    rewriteSiteRequests(
      req,
      res as unknown as Response,
      (() => {
        nexted = true;
      }) as NextFunction
    );

    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(404);
    // Untouched: nothing downstream gets a chance to normalize it.
    expect(req.url).toBe('/../../api/pages/cs52');
    expect(req.originalUrl).toBe('/../../api/pages/cs52');
  });

  test('with SITE_BASE_DOMAIN unset the rewriter is a no-op', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware({
      PAGES_URL: 'http://localhost:7140',
    });
    const req = fakeReq('/cs52/page-id', { host: 'cs52.lvh.me' });
    let nexted = false;

    rewriteSiteRequests(
      req,
      fakeRes() as unknown as Response,
      (() => {
        nexted = true;
      }) as NextFunction
    );

    expect(nexted).toBe(true);
    expect(req.url).toBe('/cs52/page-id');
    expect(req.originalUrl).toBe('/cs52/page-id');
  });
});

// ─── custom domains ──────────────────────────────────────────────────────────

/**
 * A resolved custom domain must get the `site` branch VERBATIM.
 *
 * The tempting shortcut — handle custom domains in the `unknown` branch, where
 * they already land — silently inherits that branch's `.well-known` pass and
 * drops the `site` branch's `.data` refusal. Together those mean the editor app
 * (hydration payload, none of the site's security headers) served off a
 * tenant's own domain. Both properties are pinned below.
 *
 * The `.well-known` allowance is not needed for certificates: Fly answers ACME
 * challenges at its proxy (TLS-ALPN, or DNS-01) for issuance and for the 90-day
 * renewal, so no challenge request ever reaches this app. An UNCLAIMED hostname
 * keeps the pass, which is what a domain pointed here before it is connected
 * needs.
 */
const customConfig: SiteHostConfig = {
  siteBaseDomain: 'lvh.me',
  canonicalHosts: ['localhost'],
  resolveCustomHost: (host: string) => (host === 'cs52.me' ? 'cs52' : null),
};

test.describe('classifyHost — custom domains', () => {
  test('a claimed hostname classifies as its tenant site and names itself', () => {
    expect(classifyHost('cs52.me', customConfig)).toEqual({
      kind: 'site',
      subdomain: 'cs52',
      customDomain: 'cs52.me',
    });
  });

  test('port, trailing dot and case all normalize before the lookup', () => {
    for (const host of ['CS52.ME', 'cs52.me:7140', 'cs52.me.', 'CS52.ME.:7140']) {
      expect(classifyHost(host, customConfig), host).toMatchObject({
        kind: 'site',
        subdomain: 'cs52',
        customDomain: 'cs52.me',
      });
    }
  });

  test('an unclaimed hostname stays unknown', () => {
    expect(classifyHost('unclaimed.example', customConfig)).toEqual({ kind: 'unknown' });
  });

  test('the base-domain and canonical rules still win over the resolver', () => {
    // A resolver that claimed `localhost` or `cs61.lvh.me` must not be able to
    // take over the editor host or a real tenant subdomain.
    const greedy: SiteHostConfig = {
      ...customConfig,
      resolveCustomHost: () => 'attacker',
    };
    expect(classifyHost('localhost', greedy)).toEqual({ kind: 'canonical' });
    expect(classifyHost('cs61.lvh.me', greedy)).toEqual({ kind: 'site', subdomain: 'cs61' });
  });

  test('shapes that are not bare domains never reach the resolver', () => {
    // The Host header is attacker-controlled; a single label or an IP literal
    // is not a domain anyone could have claimed, so it must not cost a lookup.
    let lookups = 0;
    const counting: SiteHostConfig = {
      ...customConfig,
      resolveCustomHost: () => {
        lookups += 1;
        return null;
      },
    };

    for (const host of ['localhost', 'single', '127.0.0.1', 'under_score.me', 'a,b']) {
      classifyHost(host, counting);
    }
    expect(lookups).toBe(0);
  });

  test('a resolver answer that is not a plain DNS label is refused', () => {
    // The map is loaded from a database column. A value like `../api` would be
    // spliced straight into a rewritten URL path by computeSiteUrl.
    for (const answer of ['../api', 'a/b', 'has space', '', 'UPPER', '-lead']) {
      const poisoned: SiteHostConfig = { ...customConfig, resolveCustomHost: () => answer };
      expect(classifyHost('cs52.me', poisoned), answer).toEqual({ kind: 'unknown' });
    }
  });
});

test.describe('resolveSiteRequest — custom domains', () => {
  test('rewrites onto the tenant subtree and marks the origin', () => {
    expect(resolveSiteRequest('/syllabus?week=1', 'cs52.me', customConfig)).toEqual({
      action: 'rewrite',
      url: '/_site/cs52/syllabus?week=1',
      subdomain: 'cs52',
      customDomain: 'cs52.me',
    });
  });

  test('refuses .data exactly as a subdomain host does', () => {
    expect(resolveSiteRequest('/about.data', 'cs52.me', customConfig)).toEqual({
      action: 'not-found',
      reason: 'data-request',
    });
  });

  test('does NOT grant .well-known a pass on a resolved custom domain', () => {
    // Fly answers ACME at its proxy, so nothing here needs it — and passing
    // would serve the editor app off the tenant's own hostname.
    expect(resolveSiteRequest('/.well-known/acme-challenge/tok', 'cs52.me', customConfig)).toEqual({
      action: 'rewrite',
      url: '/_site/cs52/.well-known/acme-challenge/tok',
      subdomain: 'cs52',
      customDomain: 'cs52.me',
    });
  });

  test('an UNCLAIMED hostname keeps the .well-known pass', () => {
    // The pre-connection state: DNS points here, the claim does not exist yet.
    expect(
      resolveSiteRequest('/.well-known/acme-challenge/tok', 'notyet.example', customConfig)
    ).toEqual({ action: 'pass' });
    expect(resolveSiteRequest('/', 'notyet.example', customConfig)).toEqual({
      action: 'not-found',
      reason: 'unknown-host',
    });
  });

  test('dot-segment refusal still runs first, before any host resolution', () => {
    expect(resolveSiteRequest('/../../api/pages/x', 'cs52.me', customConfig)).toEqual({
      action: 'not-found',
      reason: 'dot-segment',
    });
  });

  test('percent-encoding survives the rewrite byte-for-byte', () => {
    expect(resolveSiteRequest('/page%2Fname?q=a%20b', 'cs52.me', customConfig)).toMatchObject({
      action: 'rewrite',
      url: '/_site/cs52/page%2Fname?q=a%20b',
    });
  });

  test('an inert config ignores custom domains entirely', () => {
    expect(
      resolveSiteRequest('/', 'cs52.me', { ...inertConfig, resolveCustomHost: () => 'cs52' })
    ).toEqual({ action: 'pass' });
  });
});

test.describe('custom-origin marker', () => {
  test('the middleware stamps the hostname, and the load context reads it back', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware(
      { SITE_BASE_DOMAIN: 'lvh.me', PAGES_URL: 'http://localhost:7140' },
      { resolveCustomHost: host => (host === 'cs52.me' ? 'cs52' : null) }
    );

    const req = fakeReq('/syllabus', { host: 'cs52.me' });
    rewriteSiteRequests(req, fakeRes() as unknown as Response, (() => {}) as NextFunction);

    expect(req.url).toBe('/_site/cs52/syllabus');
    expect(buildSiteLoadContext(req)).toEqual({ customDomain: 'cs52.me', siteSubdomain: null });
  });

  test('a subdomain request is explicitly NOT marked', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware(
      { SITE_BASE_DOMAIN: 'lvh.me', PAGES_URL: 'http://localhost:7140' },
      { resolveCustomHost: host => (host === 'cs52.me' ? 'cs52' : null) }
    );

    const req = fakeReq('/syllabus', { host: 'cs52.lvh.me' });
    rewriteSiteRequests(req, fakeRes() as unknown as Response, (() => {}) as NextFunction);

    expect(buildSiteLoadContext(req)).toEqual({ customDomain: null, siteSubdomain: null });
  });

  test('an inbound header can NEVER become the marker', () => {
    // Forging this flips rel=canonical/og:url on a response that is
    // shared-cacheable for 60 seconds. The marker is a property the middleware
    // writes, not anything the client can send.
    const { rewriteSiteRequests } = createSiteHostMiddleware({
      SITE_BASE_DOMAIN: 'lvh.me',
      PAGES_URL: 'http://localhost:7140',
    });

    const req = fakeReq('/syllabus', {
      host: 'cs52.lvh.me',
      'x-custom-domain': 'evil.test',
      __classmojiCustomDomain: 'evil.test',
      'x-forwarded-host': 'evil.test',
    });
    rewriteSiteRequests(req, fakeRes() as unknown as Response, (() => {}) as NextFunction);

    expect(buildSiteLoadContext(req)).toEqual({ customDomain: null, siteSubdomain: null });
  });

  test('a request the middleware never saw reads as not-custom', () => {
    expect(buildSiteLoadContext(fakeReq('/', {}))).toEqual({
      customDomain: null,
      siteSubdomain: null,
    });
    expect(buildSiteLoadContext(undefined)).toEqual({ customDomain: null, siteSubdomain: null });
    expect(buildSiteLoadContext({ __classmojiCustomDomain: 42 })).toEqual({
      customDomain: null,
      siteSubdomain: null,
    });
  });
});

// ─── The members' reader API on a class-site subdomain ──────────────────────

test.describe('site API passthrough', () => {
  const customConfigForApi: SiteHostConfig = {
    ...devConfig,
    resolveCustomHost: host => (host === 'cs52.me' ? 'cs52' : null),
  };

  test('exactly three paths, passed through and stamped on a subdomain', () => {
    expect([...SITE_API_PATHS].sort()).toEqual([
      '/api/page-comments',
      '/api/page-reader',
      '/api/page-sections',
    ]);
    for (const path of SITE_API_PATHS) {
      expect(resolveSiteRequest(path, 'cs52.lvh.me', devConfig)).toEqual({
        action: 'site-api',
        subdomain: 'cs52',
      });
      // The query string does not change the decision.
      expect(resolveSiteRequest(`${path}?pageId=abc`, 'cs52.lvh.me', devConfig)).toEqual({
        action: 'site-api',
        subdomain: 'cs52',
      });
    }
  });

  test('every other API path is rewritten into the _site tree (where it 404s)', () => {
    for (const path of [
      '/api/pages/cs52',
      '/api/media-download',
      '/api/asset-urls',
      '/api/media-url',
      '/api/page-sections/',
      '/api/page-sections/x',
      '/api/page-sections.data',
      '/API/page-sections',
      '/api/page-sectionsx',
      '/api/page%2Dsections',
      '/api%2Fpage-sections',
      '/x/api/page-sections',
      '//api/page-sections',
    ]) {
      const resolution = resolveSiteRequest(path, 'cs52.lvh.me', devConfig);
      expect(resolution.action, path).not.toBe('site-api');
    }
  });

  test('dot segments and their encodings are refused before the passthrough', () => {
    for (const path of [
      '/api/x/../page-sections',
      '/api/%2e%2e/api/page-sections',
      '/api/./page-sections',
      '/api/.%2E/api/page-reader',
      '/foo/..\\api/page-comments',
    ]) {
      expect(resolveSiteRequest(path, 'cs52.lvh.me', devConfig), path).toEqual({
        action: 'not-found',
        reason: 'dot-segment',
      });
    }
  });

  test('a backslash normalizes to the exact path, so it is the same route, stamped', () => {
    // The URL parser turns `\` into `/` for http(s): what the adapter routes
    // on is `/api/page-sections`, so the decision must be made on that.
    expect(resolveSiteRequest('/api\\page-sections', 'cs52.lvh.me', devConfig)).toEqual({
      action: 'site-api',
      subdomain: 'cs52',
    });
    expect(resolveSiteRequest('/api\\page-sections', 'cs52.me', customConfigForApi)).toMatchObject({
      action: 'rewrite',
    });
  });

  test('NEVER on a custom domain: rewritten like any page path', () => {
    for (const path of SITE_API_PATHS) {
      expect(resolveSiteRequest(path, 'cs52.me', customConfigForApi)).toEqual({
        action: 'rewrite',
        url: `/_site/cs52${path}`,
        subdomain: 'cs52',
        customDomain: 'cs52.me',
      });
    }
  });

  test('the canonical host and an unknown host are unchanged', () => {
    expect(resolveSiteRequest('/api/page-sections', 'localhost:7140', devConfig)).toEqual({
      action: 'pass',
    });
    expect(resolveSiteRequest('/api/page-sections', 'evil.example', devConfig)).toEqual({
      action: 'not-found',
      reason: 'unknown-host',
    });
  });

  test('the middleware leaves the URL alone and stamps the subdomain; the load context reads it', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware(
      { SITE_BASE_DOMAIN: 'lvh.me', PAGES_URL: 'http://localhost:7140' },
      { resolveCustomHost: host => (host === 'cs52.me' ? 'cs52' : null) }
    );
    const req = fakeReq('/api/page-sections?pageId=p', { host: 'cs52.lvh.me:7140' });
    let nexted = false;
    rewriteSiteRequests(
      req,
      fakeRes() as unknown as Response,
      (() => {
        nexted = true;
      }) as NextFunction
    );
    expect(nexted).toBe(true);
    expect(req.url).toBe('/api/page-sections?pageId=p');
    expect(buildSiteLoadContext(req)).toEqual({ customDomain: null, siteSubdomain: 'cs52' });

    // The same path on the custom domain: rewritten, and NOT stamped.
    const custom = fakeReq('/api/page-sections', { host: 'cs52.me' });
    rewriteSiteRequests(custom, fakeRes() as unknown as Response, (() => {}) as NextFunction);
    expect(custom.url).toBe('/_site/cs52/api/page-sections');
    expect(buildSiteLoadContext(custom)).toEqual({ customDomain: 'cs52.me', siteSubdomain: null });

    // A page on the subdomain, and the canonical host: not stamped.
    const page = fakeReq('/syllabus', { host: 'cs52.lvh.me' });
    rewriteSiteRequests(page, fakeRes() as unknown as Response, (() => {}) as NextFunction);
    expect(buildSiteLoadContext(page).siteSubdomain).toBeNull();
    const canonical = fakeReq('/api/page-sections', { host: 'localhost:7140' });
    rewriteSiteRequests(canonical, fakeRes() as unknown as Response, (() => {}) as NextFunction);
    expect(buildSiteLoadContext(canonical).siteSubdomain).toBeNull();
  });

  test('a stamp written before the middleware runs is overwritten; a header never is one', () => {
    const { rewriteSiteRequests } = createSiteHostMiddleware({
      SITE_BASE_DOMAIN: 'lvh.me',
      PAGES_URL: 'http://localhost:7140',
    });
    const req = fakeReq('/api/page-sections', {
      host: 'localhost:7140',
      __classmojiSiteSubdomain: 'cs52',
      'x-site-subdomain': 'cs52',
    });
    (req as unknown as Record<string, unknown>).__classmojiSiteSubdomain = 'cs52';
    rewriteSiteRequests(req, fakeRes() as unknown as Response, (() => {}) as NextFunction);
    expect(buildSiteLoadContext(req).siteSubdomain).toBeNull();
    // A malformed value never reads as a subdomain.
    expect(buildSiteLoadContext({ __classmojiSiteSubdomain: 'a.b' }).siteSubdomain).toBeNull();
    expect(buildSiteLoadContext({ __classmojiSiteSubdomain: 42 }).siteSubdomain).toBeNull();
  });
});

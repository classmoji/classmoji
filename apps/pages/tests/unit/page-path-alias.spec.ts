/**
 * `/{classroomSlug}/pages/{pageId}`, the web app's address for a page, on this
 * app's host.
 *
 * A page holds links written that way without a host (`/cs52/pages/<id>`).
 * Opened from a page in this app they resolve against this host, which had no
 * route for them: "Not found" from the editor, while the same link worked on
 * the web app. The alias route redirects to `/{classroomSlug}/{pageId}`.
 *
 * What matters most is what lands in the `Location` header: the params arrive
 * decoded, so the target must stay a path on this host whatever they hold.
 * `site-routes.spec.ts` asserts which addresses reach the route, and runs it
 * with the params React Router itself decodes from a request path.
 */
import { test, expect } from '@playwright/test';

import { loader } from '../../app/alias/pagePath.ts';
import { pagePathAliasTarget } from '../../app/utils/pagePathAlias.ts';
import { routerArgs } from '../helpers/dataRequest.helpers.ts';

const PAGE_ID = '3b8f2c1e-7a4d-4e5b-9c6f-1d2e3f4a5b6c';
const ORIGIN = 'https://pages.classmoji.test';

/** Where a browser on this host ends up after following `location`. */
const landsOn = (location: string) => new URL(location, `${ORIGIN}/cs52/some-page`);

test.describe('pagePathAliasTarget', () => {
  test('the page route for the same classroom and page', () => {
    expect(pagePathAliasTarget('cs52-26f', PAGE_ID)).toBe(`/cs52-26f/${PAGE_ID}`);
  });

  test('the query is carried', () => {
    expect(pagePathAliasTarget('cs52', PAGE_ID, '?embed=true&theme=dark')).toBe(
      `/cs52/${PAGE_ID}?embed=true&theme=dark`
    );
    expect(pagePathAliasTarget('cs52', PAGE_ID, '')).toBe(`/cs52/${PAGE_ID}`);
  });

  test('a segment that names another host stays a path on this one', () => {
    // Each of these is what a param holds AFTER decoding (`%2Fevil.example`,
    // `%5Cevil.example`, …). Spliced raw, the first would be `//evil.example/…`.
    for (const slug of [
      '/evil.example',
      '//evil.example',
      '\\evil.example',
      '\\\\evil.example',
      'https://evil.example',
      'evil.example/..',
      ' /evil.example',
      '\t/evil.example',
      '\r\nX-Injected: 1',
      'a?b=c#d',
    ]) {
      for (const [classroomSlug, pageId] of [
        [slug, PAGE_ID],
        ['cs52', slug],
      ]) {
        const target = pagePathAliasTarget(classroomSlug, pageId);
        expect(target.startsWith('/'), slug).toBe(true);
        expect(target.startsWith('//'), slug).toBe(false);
        expect(target, slug).not.toMatch(/[\\\s?#]/);
        const landed = landsOn(target);
        expect(landed.origin, slug).toBe(ORIGIN);
        // Still two segments, no query: the smuggled separator added nothing.
        expect(landed.pathname.split('/'), slug).toHaveLength(3);
        expect(landed.search, slug).toBe('');
      }
    }
  });

  test('a query cannot move the target off this host either', () => {
    const landed = landsOn(pagePathAliasTarget('cs52', PAGE_ID, '?next=%2F%2Fevil.example'));
    expect(landed.origin).toBe(ORIGIN);
    expect(landed.pathname).toBe(`/cs52/${PAGE_ID}`);
  });
});

test.describe('the alias route', () => {
  type Args = Parameters<typeof loader>[0];
  const run = (raw: string, params: Record<string, string>) =>
    loader({ ...routerArgs(`${ORIGIN}${raw}`), params } as unknown as Args);

  test('redirects to the page route, on this host', () => {
    const response = run(`/cs52-26f/pages/${PAGE_ID}`, {
      classroomSlug: 'cs52-26f',
      pageId: PAGE_ID,
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(`/cs52-26f/${PAGE_ID}`);
  });

  test('carries the query of the page address', () => {
    const response = run(`/cs52/pages/${PAGE_ID}?embed=true`, {
      classroomSlug: 'cs52',
      pageId: PAGE_ID,
    });
    expect(response.headers.get('Location')).toBe(`/cs52/${PAGE_ID}?embed=true`);
  });

  test('reads the query from the page address, not from a data URL', () => {
    // React Router fetches `/x.data?_routes=…` for a client navigation; the
    // query comes from `url`, so neither the suffix nor `_routes` is carried.
    const response = run(`/cs52/pages/${PAGE_ID}.data?_routes=alias%2FpagePath&embed=true`, {
      classroomSlug: 'cs52',
      pageId: PAGE_ID,
    });
    expect(response.headers.get('Location')).toBe(`/cs52/${PAGE_ID}?embed=true`);
  });

  test('it is a resource route: no component, no boundary', async () => {
    // A leaf with neither is answered by its loader alone. With a component the
    // root loader would run first and send a signed-out reader of a public
    // page to sign in.
    const mod = (await import('../../app/alias/pagePath.ts')) as Record<string, unknown>;
    expect(mod.default).toBeUndefined();
    expect(mod.ErrorBoundary).toBeUndefined();
  });
});

import * as path from 'path';
import { fileURLToPath } from 'url';

import { test, expect } from '@playwright/test';
import { matchRoutes, type RouteObject } from 'react-router';

import { importTreeWithStubs, routerArgs, stubModule } from '../helpers/dataRequest.helpers.ts';
import { siteRouterContext } from '../../server/loadContext.ts';

/**
 * The web app's address for a page, `/{classroomSlug}/pages/{pageId}`, on a
 * CLASS SITE host (`site/pagePath.tsx`).
 *
 * It sends the visitor on to the page's site address, `/{pageSlug}`, only when
 * the address names this site's classroom, the page is that classroom's, and
 * the slug address would not answer "no such page" itself. Every other case is
 * the site's 404, the very Response `site/not-found.tsx` and `site/page.tsx`
 * throw, so this address tells a visitor nothing the slug would not.
 *
 * The REAL route modules and tenant resolver run with only the database, the
 * session and the site services faked (`importTreeWithStubs`). Params come from
 * matching real paths against the real `app/routes.ts`, so the decoding React
 * Router does (`%2F`, and `%252F` twice) is what the loader sees.
 */

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app');
(globalThis as unknown as { __reactRouterAppDirectory?: string }).__reactRouterAppDirectory =
  APP_DIR;
const routeConfig = (await import('../../app/routes.ts')).default;

type ConfigEntry = { path?: string; index?: boolean; file: string; children?: ConfigEntry[] };
const toRouteObjects = (entries: ConfigEntry[]): RouteObject[] =>
  entries.map(entry => ({
    path: entry.path,
    index: entry.index,
    id: entry.file,
    children: entry.children ? toRouteObjects(entry.children) : undefined,
  })) as RouteObject[];
const routes = toRouteObjects(routeConfig as unknown as ConfigEntry[]);

// ─── Fixtures ────────────────────────────────────────────────────────────────

const X = 'class-x';
const Y = 'class-y';

const PAGES = [
  { id: 'p-pub', classroom_id: X, slug: 'week-1', is_public: true, is_draft: false },
  { id: 'p-members', classroom_id: X, slug: 'members-only', is_public: false, is_draft: false },
  { id: 'p-draft', classroom_id: X, slug: 'draft', is_public: true, is_draft: true },
  { id: 'p-draft-members', classroom_id: X, slug: 'draft-2', is_public: false, is_draft: true },
  // A legacy page whose title reduced to nothing: served at its id.
  { id: 'p-noslug', classroom_id: X, slug: null, is_public: true, is_draft: false },
  // Characters a `Location` header must not carry raw.
  { id: 'p-odd', classroom_id: X, slug: 'a b/c?d#e\\f%', is_public: true, is_draft: false },
  // A slug that is another page's id: `/p-shadowed` serves p-squatter.
  { id: 'p-shadowed', classroom_id: X, slug: null, is_public: true, is_draft: false },
  { id: 'p-squatter', classroom_id: X, slug: 'p-shadowed', is_public: true, is_draft: false },
  { id: 'p-y', classroom_id: Y, slug: 'y-page', is_public: true, is_draft: false },
  { id: 'p-y-members', classroom_id: Y, slug: 'y-members', is_public: false, is_draft: false },
].map(page => ({ ...page, title: page.slug ?? '', content_path: `pages/${page.id}` }));

const classroom = (id: string, slug: string) => ({ id, slug, name: slug.toUpperCase() });
const SITES = {
  cs52: {
    id: 'site-x',
    subdomain: 'cs52',
    classroom_id: X,
    home_page_id: 'p-pub',
    classroom: classroom(X, 'dartmouth-cs52-26f'),
  },
  cs53: {
    id: 'site-y',
    subdomain: 'cs53',
    classroom_id: Y,
    home_page_id: null,
    classroom: classroom(Y, 'dartmouth-cs53-26f'),
  },
};
const MEMBERSHIPS = [
  { user: 'owner-x', classroom: X, role: 'OWNER', accepted: true },
  { user: 'student-x', classroom: X, role: 'STUDENT', accepted: true },
  { user: 'student-y', classroom: Y, role: 'STUDENT', accepted: true },
];

const fakes = {
  /** Every `prisma.page.findFirst` where clause. */
  pageReads: [] as Array<Record<string, unknown>>,
  /** Every `getPageBySlugForSite` call. */
  slugReads: [] as Array<[string, string]>,
};
Object.assign(globalThis, {
  __pathFakes: fakes,
  __pathData: { PAGES, SITES, MEMBERSHIPS },
});
const F = 'const f = () => globalThis.__pathFakes; const d = () => globalThis.__pathData;';

const STUBS: Record<string, string> = {
  '/app/utils/db.server.ts': stubModule(`${F}
export const GIT_IDENTITY = {};
export const getAuthSession = async request => {
  const m = /classmoji\\.session_token=([\\w-]+)/.exec(request.headers.get('cookie') || '');
  return m ? { userId: m[1], session: { session: {} } } : null;
};
export const prisma = {
  user: { findUnique: async ({ where }) => ({ id: where.id, name: 'Name ' + where.id, image: null, accounts: [] }) },
  classroomMembership: {
    findMany: async ({ where }) => d().MEMBERSHIPS
      .filter(m => m.classroom === where.classroom_id && m.user === where.user_id)
      .map(m => ({ role: m.role, has_accepted_invite: m.accepted })),
  },
  page: {
    // Strict on purpose: a read by id alone finds nothing here.
    findFirst: async ({ where, select }) => {
      f().pageReads.push(where);
      const row = d().PAGES.find(p => 'classroom_id' in where && p.id === where.id && p.classroom_id === where.classroom_id);
      if (!row) return null;
      return select ? Object.fromEntries(Object.keys(select).map(k => [k, row[k]])) : row;
    },
  },
};
const visible = (page, role) => !page.is_draft && (page.is_public || role !== null);
export const ClassmojiService = {
  site: {
    getSiteBySubdomain: async sub => d().SITES[sub] ? { state: 'active', site: d().SITES[sub] } : { state: 'not_found' },
    getSiteByCustomDomain: async host => host === 'course.example.edu'
      ? { state: 'active', site: { id: 'site-x', subdomain: 'cs52' }, verifiedAt: new Date() }
      : { state: 'not_found' },
    markCustomDomainVerified: async () => {},
    // The service's rule: slug first, then id, within the classroom.
    getPageBySlugForSite: async (classroomId, slugOrId) => {
      f().slugReads.push([classroomId, slugOrId]);
      const own = d().PAGES.filter(p => p.classroom_id === classroomId);
      return own.find(p => p.slug === slugOrId) ?? own.find(p => p.id === slugOrId) ?? null;
    },
    isPageVisibleOnSite: visible,
  },
};
`),
  // page.tsx past its refusals: report which page it would render.
  '/app/site/pageRender.server.ts': stubModule(`
export const loadSitePageView = async (args, context, page) => { throw { served: page.id }; };
export const siteReaderPolicy = () => null;
`),
  '/app/reader-island/ReaderIsland.tsx': stubModule('export const ReaderIsland = () => null;'),
  '/app/components/LegacyPageNotice.tsx': stubModule('export const LegacyPageNotice = () => null;'),
  '/app/site/chrome.tsx': stubModule(
    'export const CoverImage = () => null; export const EditPagePill = () => null;'
  ),
  '@classmoji/services': stubModule(`
export const siteOrigin = sub => 'https://' + sub + '.classmoji.test';
export const siteBaseDomain = () => 'classmoji.test';
export const customDomainOrigin = host => 'https://' + host;
export const canonicalOriginForSite = async site => 'https://' + site.subdomain + '.classmoji.test';
export const seoOriginFor = ({ subdomainOrigin }) => subdomainOrigin;
`),
};

type Loader = (args: unknown) => Promise<unknown>;
let pagePathLoader: Loader;
let notFoundLoader: Loader;
let pageLoader: Loader;
let formsLoader: Loader;

test.beforeAll(async () => {
  const at = (p: string) => new URL(p, import.meta.url);
  const load = async (p: string) =>
    (await importTreeWithStubs<{ loader: Loader }>(at(p), STUBS, 'site-page-path')).loader;
  pagePathLoader = await load('../../app/site/pagePath.tsx');
  notFoundLoader = await load('../../app/site/not-found.tsx');
  pageLoader = await load('../../app/site/page.tsx');
  formsLoader = await load('../../app/site/forms.ts');
});

test.beforeEach(() => {
  fakes.pageReads = [];
  fakes.slugReads = [];
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

const SUBDOMAIN_HOST = 'https://cs52.classmoji.test';
const CUSTOM_HOST = 'https://course.example.edu';
const CLASS = 'dartmouth-cs52-26f';

type Visit = { who?: string | null; customDomain?: string | null; subdomain?: string };

const cookieFor = (who: string | null | undefined): Record<string, string> =>
  who ? { cookie: `classmoji.session_token=${who}` } : {};

/**
 * Run the loader the REAL route config picks for a visitor-facing path on a
 * site host, with React Router's params, and return what it threw or returned.
 */
async function visit(
  publicPath: string,
  { who = null, customDomain = null, subdomain = 'cs52' }: Visit = {}
) {
  const host = customDomain ? CUSTOM_HOST : SUBDOMAIN_HOST.replace('cs52', subdomain);
  const internal = `/_site/${subdomain}${publicPath}`;
  const pathname = internal.split('?')[0];
  const match = matchRoutes(routes, pathname)?.at(-1);
  expect(match, internal).toBeTruthy();
  const loaders: Record<string, Loader> = {
    'site/pagePath.tsx': pagePathLoader,
    'site/not-found.tsx': notFoundLoader,
    'site/page.tsx': pageLoader,
    'site/forms.ts': formsLoader,
  };
  const loader = loaders[match!.route.id!];
  expect(loader, `${internal} → ${match!.route.id}`).toBeTruthy();
  try {
    return {
      route: match!.route.id!,
      result: await loader({
        ...routerArgs(`${host}${internal}`, { headers: cookieFor(who) }),
        params: match!.params,
        context: siteRouterContext({ customDomain, siteSubdomain: null }),
      }),
    };
  } catch (thrown) {
    return { route: match!.route.id!, result: thrown };
  }
}

/** A Response as plain data: status, body and every header. */
async function snapshot(response: unknown) {
  expect(response).toBeInstanceOf(Response);
  const r = response as Response;
  return { status: r.status, body: await r.clone().text(), headers: [...r.headers.entries()] };
}

/** The 404 `site/not-found.tsx` gives this visitor on this host. */
async function notFoundFor(visitor: Visit = {}) {
  const { route, result } = await visit('/some/unmatched/address/here', visitor);
  expect(route).toBe('site/not-found.tsx');
  return snapshot(result);
}

async function expect404(publicPath: string, visitor: Visit = {}) {
  const { route, result } = await visit(publicPath, visitor);
  expect(route, publicPath).toBe('site/pagePath.tsx');
  expect(await snapshot(result), publicPath).toEqual(await notFoundFor(visitor));
}

async function expectRedirect(publicPath: string, location: string, visitor: Visit = {}) {
  const { route, result } = await visit(publicPath, visitor);
  expect(route, publicPath).toBe('site/pagePath.tsx');
  const response = result as Response;
  expect(response, publicPath).toBeInstanceOf(Response);
  expect(response.status, publicPath).toBe(302);
  expect(response.headers.get('Location'), publicPath).toBe(location);
  // Never another host, whatever the path carried.
  const origin = visitor.customDomain ? CUSTOM_HOST : SUBDOMAIN_HOST;
  expect(new URL(location, origin).origin, publicPath).toBe(origin);
  // The site's rules: never stored (privately so with a session), never
  // indexed, the site's CSP.
  expect(response.headers.get('Cache-Control'), publicPath).toBe(
    visitor.who ? 'private, no-store' : 'no-store'
  );
  expect(response.headers.get('X-Robots-Tag'), publicPath).toBe('noindex');
  expect(response.headers.get('Content-Security-Policy'), publicPath).toContain(
    "default-src 'none'"
  );
  return response;
}

// ─── The redirect ────────────────────────────────────────────────────────────

test.describe('a page this site serves: redirected to its slug', () => {
  test('a public page, the query carried', async () => {
    await expectRedirect(`/${CLASS}/pages/p-pub`, '/week-1');
    await expectRedirect(`/${CLASS}/pages/p-pub?embed=true&x=1`, '/week-1?embed=true&x=1');
    // A trailing slash is the same address.
    await expectRedirect(`/${CLASS}/pages/p-pub/`, '/week-1');
    // Signed in, member or not: the same answer, never cacheable.
    for (const who of ['student-x', 'owner-x', 'student-y', 'stranger']) {
      const response = await expectRedirect(`/${CLASS}/pages/p-pub`, '/week-1', { who });
      expect(response.headers.get('Cache-Control'), who).toBe('private, no-store');
    }
  });

  test('a members-only page too: the page route then decides', async () => {
    await expectRedirect(`/${CLASS}/pages/p-members`, '/members-only');
    await expectRedirect(`/${CLASS}/pages/p-members`, '/members-only', { who: 'stranger' });
    await expectRedirect(`/${CLASS}/pages/p-members`, '/members-only', { who: 'student-x' });
  });

  test('a page with no slug goes to its id, as the site links it', async () => {
    await expectRedirect(`/${CLASS}/pages/p-noslug`, '/p-noslug');
  });

  test('a slug that needs encoding is encoded, and the page route reads it back', async () => {
    const response = await expectRedirect(
      `/${CLASS}/pages/p-odd?q=1`,
      '/a%20b%2Fc%3Fd%23e%5Cf%25?q=1'
    );
    const location = response.headers.get('Location')!;
    // The path React Router matches for that address is the page route's,
    // with the stored slug as its param.
    const match = matchRoutes(routes, `/_site/cs52${location.split('?')[0]}`)?.at(-1);
    expect(match?.route.id).toBe('site/page.tsx');
    expect(match?.params.pageSlug).toBe('a b/c?d#e\\f%');
  });

  test('the classroom slug is compared as React Router decodes it', async () => {
    await expectRedirect(`/dartmouth-cs%35%32-26f/pages/p-pub`, '/week-1');
  });
});

test.describe('the redirect lands where the slug address answers the same', () => {
  // Follow each redirect into the REAL page route and check it serves (or
  // refuses) the same page, for the same visitor.
  const cases: Array<[pageId: string, who: string | null, expected: 'served' | 'sign-in' | 403]> = [
    ['p-pub', null, 'served'],
    ['p-noslug', null, 'served'],
    ['p-odd', null, 'served'],
    ['p-members', null, 'sign-in'],
    ['p-members', 'stranger', 403],
    ['p-members', 'student-y', 403],
    ['p-members', 'student-x', 'served'],
  ];
  for (const [pageId, who, expected] of cases) {
    test(`${pageId} for ${who ?? 'an anonymous visitor'}`, async () => {
      const response = (await visit(`/${CLASS}/pages/${pageId}`, { who })).result as Response;
      expect(response.status).toBe(302);
      const location = response.headers.get('Location')!;
      const { route, result } = await visit(location, { who });
      expect(route).toBe('site/page.tsx');
      if (expected === 'served') {
        expect(result).toEqual({ served: pageId });
      } else if (expected === 'sign-in') {
        expect((result as Response).status).toBe(302);
        expect((result as Response).headers.get('Location')).toContain('sign-in');
      } else {
        expect((result as Response).status).toBe(403);
      }
    });
  }
});

// ─── The 404s ────────────────────────────────────────────────────────────────

test.describe('everything else: the site 404, identical to not-found.tsx', () => {
  test('a classroom slug that is not this site classroom', async () => {
    await expect404('/dartmouth-cs53-26f/pages/p-pub');
    await expect404('/dartmouth-cs53-26f/pages/p-y');
    await expect404(`/${CLASS.toUpperCase()}/pages/p-pub`);
    // Decided before any page is read.
    expect(fakes.pageReads).toEqual([]);
    expect(fakes.slugReads).toEqual([]);
  });

  test('a page of another classroom, by its own classroom slug or this one', async () => {
    await expect404(`/${CLASS}/pages/p-y`);
    await expect404(`/${CLASS}/pages/p-y-members`);
    // The read was scoped by THIS site's classroom.
    expect(fakes.pageReads).toEqual([
      { id: 'p-y', classroom_id: X },
      { id: 'p-y-members', classroom_id: X },
    ]);
    // And from the other site, X's page is no page there.
    await expect404(`/dartmouth-cs53-26f/pages/p-pub`, { subdomain: 'cs53' });
  });

  test('a draft, for everyone (the site never serves one)', async () => {
    for (const who of [null, 'student-x', 'owner-x', 'stranger']) {
      await expect404(`/${CLASS}/pages/p-draft`, { who });
      await expect404(`/${CLASS}/pages/p-draft-members`, { who });
    }
  });

  test('an unknown id, and a slug where an id belongs', async () => {
    await expect404(`/${CLASS}/pages/no-such-page`);
    // `week-1` is p-pub's slug, not an id: this address names pages by id.
    await expect404(`/${CLASS}/pages/week-1`);
  });

  test('a page whose site address serves another page', async () => {
    await expect404(`/${CLASS}/pages/p-shadowed`);
  });

  test('hostile params never reach a Location', async () => {
    for (const hostile of [
      '/%2Fevil.example/pages/p-pub',
      '/%252F%252Fevil.example/pages/p-pub',
      '/%5Cevil.example/pages/p-pub',
      `/${CLASS}/pages/%2F%2Fevil.example`,
      `/${CLASS}/pages/%252F%252Fevil.example`,
      `/${CLASS}/pages/%5C%5Cevil.example`,
      `/${CLASS}/pages/p-pub%0D%0ALocation:%20https:%2F%2Fevil.example`,
      `/${CLASS}%0D%0A/pages/p-pub`,
    ]) {
      await expect404(hostile);
    }
    // A hostile query is carried as a query (as React Router re-serializes it
    // into `url`): it changes nothing before it.
    await expectRedirect(
      `/${CLASS}/pages/p-pub?next=//evil.example&x=%0D%0A`,
      '/week-1?next=%2F%2Fevil.example&x=%0D%0A'
    );
  });

  test('the same 404 as the page route gives a slug that names no page', async () => {
    const { route, result } = await visit('/no-such-slug');
    expect(route).toBe('site/page.tsx');
    expect(await snapshot(result)).toEqual(await notFoundFor());
    // Signed in, the headers differ from anonymous the same way for both.
    const signedIn = await visit('/no-such-slug', { who: 'student-x' });
    expect(await snapshot(signedIn.result)).toEqual(await notFoundFor({ who: 'student-x' }));
    await expect404(`/${CLASS}/pages/no-such-page`, { who: 'student-x' });
  });

  test('a static segment in the classroom position is the same 404', async () => {
    // These addresses were the splat's; they are this route's now, and answer
    // exactly what the splat did.
    for (const first of ['schedule', 'sign-in', 'app', 'robots.txt']) {
      await expect404(`/${first}/pages/p-pub`);
    }
  });
});

// ─── A custom domain ─────────────────────────────────────────────────────────

test.describe('on a custom domain: the same answers, for its anonymous visitors', () => {
  const custom: Visit = { customDomain: 'course.example.edu' };

  test('redirects stay on the custom domain', async () => {
    await expectRedirect(`/${CLASS}/pages/p-pub?embed=true`, '/week-1?embed=true', custom);
    await expectRedirect(`/${CLASS}/pages/p-members`, '/members-only', custom);
    await expectRedirect(`/${CLASS}/pages/p-noslug`, '/p-noslug', custom);
  });

  test('the 404s are the same', async () => {
    for (const address of [
      `/${CLASS}/pages/p-draft`,
      `/${CLASS}/pages/p-y`,
      `/${CLASS}/pages/no-such-page`,
      '/dartmouth-cs53-26f/pages/p-y',
      `/${CLASS}/pages/p-shadowed`,
    ]) {
      await expect404(address, custom);
    }
    // A session cookie is never read there: the answer is the anonymous one.
    await expect404(`/${CLASS}/pages/p-draft`, { ...custom, who: 'owner-x' });
  });
});

// ─── The forms bridge keeps `/forms/pages/…` ─────────────────────────────────

test.describe('the forms bridge keeps its addresses', () => {
  // `forms/*` as declared, alone: the params it gave the bridge before the
  // two-segment entry (`forms/:formSlug/:formSubpath`) took those addresses.
  const splatOnly = [{ path: '/_site/:subdomain/forms/*', id: 'splat' }] as RouteObject[];

  test('every address answers through the real routes exactly as through `forms/*`', async () => {
    for (const rest of [
      'pages/verify',
      'pages/VERIFY',
      'pages/delivery',
      'pages/nope',
      // Static segments match in any case; a slug never does.
      'PAGES/verify',
      'Pages/delivery',
      'cs52-waitlist',
      'cs52-waitlist/verify',
      'cs52-waitlist/verify/',
      'cs52-waitlist/edit',
      'CS52-waitlist/verify',
      'pages/x%2Fy',
      'a%2Fb/verify',
      'pages',
      'x/y/z',
      '',
    ]) {
      const viaRoutes = await visit(`/forms/${rest}?token=abc`);
      expect(viaRoutes.route, rest).toBe('site/forms.ts');
      const splat = matchRoutes(splatOnly, `/_site/cs52/forms/${rest}`)!.at(-1)!;
      let viaSplat: unknown;
      try {
        viaSplat = await formsLoader({
          ...routerArgs(`${SUBDOMAIN_HOST}/_site/cs52/forms/${rest}?token=abc`),
          params: splat.params,
          context: siteRouterContext({ customDomain: null, siteSubdomain: null }),
        });
      } catch (thrown) {
        viaSplat = thrown;
      }
      expect(await snapshot(viaRoutes.result), rest).toEqual(await snapshot(viaSplat));
    }
    const verify = (await visit('/forms/pages/verify?token=abc')).result as Response;
    expect(verify.status).toBe(302);
    expect(verify.headers.get('Location')).toMatch(
      /\/dartmouth-cs52-26f\/forms\/pages\/verify\?token=abc$/
    );
    // The slug's case is kept, so a form named in capitals is no form.
    expect(((await visit('/forms/PAGES/verify')).result as Response).status).toBe(404);
  });
});

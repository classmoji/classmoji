/**
 * The root middleware's `frame-ancestors`, through React Router's own request
 * handler: every webapp response, a document, a data request, a resource
 * route, a redirect, a missing page and a refused method, leaves with a
 * deliberate policy. A response whose route named its own keeps it; a route
 * the root loader let a confined session's platform frame lists it; every
 * other response is `'none'` with `X-Frame-Options: DENY`.
 */
import { describe, expect, it } from 'vitest';
import { createRequestHandler, redirect, type ServerBuild } from 'react-router';

import * as entry from '../entry.server.tsx';
import { allowFrameAncestors, frameAncestorsMiddleware } from '../utils/frameAncestors.server.ts';
import {
  deepLinkResponsePage,
  openTabPage,
  storagePutPage,
} from '../../../../packages/auth/src/lti/framePages.ts';

const PLATFORM = ['https://www.coursera.org'];
const CANVAS = ['https://school.instructure.com'];

/** The LTI pages an LMS frame shows, each naming its own policy. */
const framedPage = (kind: string | undefined) => {
  if (kind === 'storage') {
    return storagePutPage({
      target: 'post_message_forwarding',
      origin: 'https://sso.canvaslms.com',
      state: 's1',
      value: 'blob',
      next: '/lti/launch',
      frameSources: CANVAS,
    });
  }
  if (kind === 'open-tab')
    return openTabPage({ handoff: 'h.b', frameSources: CANVAS, finish: 'f1' });
  return deepLinkResponsePage({
    jwt: 'a.b.c',
    returnUrl: 'https://school.instructure.com/courses/1/deep_linking_response',
    frameSources: CANVAS,
  });
};

const routes = {
  root: {
    id: 'root',
    path: '',
    module: {
      default: () => null,
      middleware: [frameAncestorsMiddleware],
      // Stands in for the root loader's confined-session rule.
      loader: ({ url, context }: { url: URL; context: never }) => {
        if (url.pathname.startsWith('/student/framed')) allowFrameAncestors(context, PLATFORM);
        if (url.pathname === '/go') throw redirect('/student/x');
        return null;
      },
    },
  },
  page: {
    id: 'page',
    parentId: 'root',
    path: 'student/:class',
    module: { default: () => null, loader: () => ({ ok: true }) },
  },
  resource: {
    id: 'resource',
    parentId: 'root',
    path: 'own-policy',
    module: {
      loader: () =>
        new Response('x', {
          headers: { 'Content-Security-Policy': 'frame-ancestors https://pages.example' },
        }),
    },
  },
  plain: {
    id: 'plain',
    parentId: 'root',
    path: 'plain-resource',
    module: { loader: () => new Response('x') },
  },
  go: { id: 'go', parentId: 'root', path: 'go', module: { default: () => null } },
  lti: {
    id: 'lti',
    parentId: 'root',
    path: 'lti-page/:kind',
    module: {
      loader: ({ params }: { params: { kind?: string } }) => framedPage(params.kind),
      action: ({ params }: { params: { kind?: string } }) => framedPage(params.kind),
    },
  },
};

const routeAssets = Object.fromEntries(
  Object.entries(routes).map(([id, route]) => [
    id,
    {
      id,
      parentId: (route as { parentId?: string }).parentId,
      path: route.path,
      module: `/assets/${id}.js`,
      imports: [],
      css: [],
      hasAction: false,
      hasLoader: 'loader' in route.module,
      hasClientAction: false,
      hasClientLoader: false,
      hasClientMiddleware: false,
      hasErrorBoundary: false,
    },
  ])
);

const handle = createRequestHandler(
  {
    // The real document entry: a page no route matches gets its answer there.
    entry: { module: entry },
    routes,
    assets: {
      entry: { module: '/entry.js', imports: [] },
      routes: routeAssets,
      url: '/m.js',
      version: 't',
    },
    publicPath: '/',
    assetsBuildDirectory: 'build/client',
    future: {},
    ssr: true,
    isSpaMode: false,
    prerender: [],
    routeDiscovery: { mode: 'lazy', manifestPath: '/__manifest' },
  } as unknown as ServerBuild,
  'production'
);

const send = (path: string, init?: RequestInit) =>
  handle(new Request(`http://localhost${path}`, init));
const policy = (res: Response) => res.headers.get('Content-Security-Policy');
const denied = (res: Response) => {
  expect(policy(res)).toBe("frame-ancestors 'none'");
  expect(res.headers.get('X-Frame-Options')).toBe('DENY');
};

describe('frame-ancestors on every webapp response', () => {
  it('lists the platform on a page the root loader let it frame, with our own hosts', async () => {
    const res = await send('/student/framed');
    expect(res.status).toBe(200);
    expect(policy(res)).toMatch(/^frame-ancestors 'self'.* https:\/\/www\.coursera\.org$/);
    expect(res.headers.has('X-Frame-Options')).toBe(false);
  });

  it("answers any other document, and its data request, 'none'", async () => {
    denied(await send('/student/other'));
    denied(await send('/student/other.data'));
  });

  it('keeps the policy a resource route named, and denies one that named none', async () => {
    const own = await send('/own-policy');
    expect(policy(own)).toBe('frame-ancestors https://pages.example');
    expect(own.headers.has('X-Frame-Options')).toBe(false);
    denied(await send('/plain-resource'));
  });

  it('keeps the whole policy of the LTI pages an LMS frame shows, adding no DENY', async () => {
    for (const kind of ['storage', 'open-tab', 'response']) {
      for (const method of ['GET', 'POST']) {
        const expected = policy(framedPage(kind));
        expect(expected).toMatch(/script-src|form-action/);
        expect(expected).toContain('frame-ancestors https://school.instructure.com');
        const res = await send(`/lti-page/${kind}`, { method });
        expect(res.status).toBe(200);
        expect(policy(res)).toBe(expected);
        expect(res.headers.has('X-Frame-Options')).toBe(false);
      }
    }
  });

  it('denies a redirect, a missing page and a refused method', async () => {
    const moved = await send('/go');
    expect(moved.status).toBe(302);
    denied(moved);
    const missing = await send('/no/such/page');
    expect(missing.status).toBe(404);
    denied(missing);
    const refused = await send('/plain-resource', { method: 'POST' });
    expect(refused.status).toBe(405);
    denied(refused);
  });
});

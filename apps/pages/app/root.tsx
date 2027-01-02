import {
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  redirect,
  useLocation,
  isRouteErrorResponse,
  useRouteError,
  useLoaderData,
  useRouteLoaderData,
  type MiddlewareFunction,
  type Params,
  type RouterContextProvider,
} from 'react-router';
import React, { useEffect } from 'react';
import { ToastContainer } from 'react-toastify';
import { MantineProvider } from '@mantine/core';
import { MANTINE_8_THEME, mantine8CssVariables } from '~/utils/mantineTheme.ts';

import { withLogin } from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';
import {
  SENTRY_CONFIG_ELEMENT_ID,
  sentryBrowserConfig,
  serializeSentryConfig,
  type SentryBrowserConfig,
} from '@classmoji/utils/sentry';
import { prisma, frameCookieMiddleware, getAuthSession, GIT_IDENTITY } from '~/utils/db.server.ts';
import { sessionReadFailed } from '~/utils/sessionRead.server.ts';
import { slidesUrl } from '~/site/env.server.ts';
import { noSessionFrameMiddleware } from '~/utils/noSessionFrame.server.ts';
import { isImpersonatedSession } from '~/utils/pageSections.server.ts';
import { confinementOf, sessionInClassroom, type ReaderConfinement } from '~/utils/confined.ts';
import {
  allowConfinedFrame,
  frameAncestorsMiddleware,
  keepInFrameContext,
} from '~/utils/frameAncestors.server.ts';
import { useSavedCodeOf } from '@classmoji/ui-components/code-exercise';
import { SIGNED_OUT_PATH } from '@classmoji/ui-components/code-exercise-sign-out';
import { originOf, ownHostOrigins } from '@classmoji/utils/lti-frame';
import { keepOwnLinksInFrame } from '@classmoji/utils/lti-keep-in-frame';
import { classifyFormsPath } from '~/utils/formsPaths.ts';
import { keptLinkWithEmbedParams, LEXICON_SEGMENT } from '~/routes/$classroomSlug/embedBridge.ts';
import { VIEW_PENDING_ATTRIBUTE } from '@classmoji/services/render-contract';
import { isRenderDataRequest, renderDataRequestRefusal } from '~/render/headers.server.ts';
import useStore from '~/store';
import { captureRouteError, setSentryUser } from '~/utils/sentry.client.ts';

/**
 * Custom hook to access user data from the root loader
 * Can be used in any child route to get the current user
 */
export function useUser() {
  return useRouteLoaderData('root') as { user: import('~/types/pages.ts').PagesUser | null };
}

import 'react-toastify/dist/ReactToastify.css';
import '~/styles/toastify-overrides.css';
import '@mantine/core/styles.css';
import '@blocknote/core/fonts/inter.css';
import '@blocknote/mantine/style.css';
import '~/styles/blocknote-overrides.css';
import '~/styles/tailwind.css';

// react-toastify 11 moves focus to the first toast on Alt+T, which takes it
// out of whatever field the reader is typing in. Keep 10.x behaviour: none.
const noToastHotKey = () => false;

export const meta = (): Array<{ title: string }> => {
  return [{ title: 'Pages - Classmoji' }];
};

export const links = (): Array<{ rel: string; href: string; crossOrigin?: string }> => {
  return [
    { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
    { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossOrigin: 'anonymous' },
    {
      rel: 'stylesheet',
      href: 'https://fonts.googleapis.com/css2?family=Noto+Sans:ital,wght@0,100..900;1,100..900&display=swap',
    },
    {
      rel: 'stylesheet',
      href: 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,100..800;1,100..800&display=swap',
    },
  ];
};

/** Internal namespace the class-site host middleware rewrites onto. */
const SITE_PATH_PREFIX = '/_site';

const isSitePath = (pathname: string): boolean =>
  pathname === SITE_PATH_PREFIX || pathname.startsWith(`${SITE_PATH_PREFIX}/`);

/**
 * The MCP's page renders (`/_render/page/:pageId`, exactly). Rendered like a site page —
 * bare, script-less, no login redirect — because the caller is a headless
 * browser holding a view token, which the route's own loader verifies.
 */
const RENDER_PATH = /^\/_render\/page\/[^/]+$/;
const isRenderPath = (pathname: string): boolean => RENDER_PATH.test(pathname);

/**
 * The user the root loader returns: each membership as the client reads it,
 * its id, role and classroom.
 */
const ROOT_USER_INCLUDE = {
  // The classroom without the invite link's code (owner only), the plan
  // owner's or the creator's id: this payload goes to every member.
  classroom_memberships: {
    select: {
      id: true,
      role: true,
      classroom: { omit: { join_code: true, plan_owner_id: true, created_by: true } },
    },
  },
  ...GIT_IDENTITY,
} as const;

/**
 * Load the signed-in user, flattened to carry their git `login`.
 *
 * For an LMS learner's confined session (`~/utils/confined.ts`), only its id,
 * name and image, and its STUDENT membership of its own classroom: never an
 * address, a git account or another classroom.
 */
const findRootUser = async (userId: string, confined: ReaderConfinement | null = null) => {
  if (confined) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        image: true,
        classroom_memberships: {
          where: { classroom_id: confined.classroomId, role: 'STUDENT' },
          select: ROOT_USER_INCLUDE.classroom_memberships.select,
        },
      },
    });
    return user ? { ...user, login: null } : null;
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, include: ROOT_USER_INCLUDE });
  return user ? withLogin(user) : null;
};

/**
 * The reader's routes as the root loader's `pattern` names the one React
 * Router matched (the matched routes' paths joined, the root's empty one left
 * out): a classroom's page index, a page view and the Lexicon page. The slug
 * and the page id come from its `params`, decoded as the router decodes
 * them. So the root reads the address the route serves, however it is
 * spelled (any case, escaped letters, a trailing slash), and an address a
 * static route takes (`/api/…`, `/_site/…`) is none of them.
 */
const CLASSROOM_ROUTE = ':classroomSlug';
const PAGE_ROUTE = ':classroomSlug/:pageId';
const LEXICON_ROUTE = `:classroomSlug/${LEXICON_SEGMENT}`;

/**
 * The longest slug the root looks up. The column is TEXT, with no limit; a
 * slug is made from the class name, and this is far past any course's.
 */
const MAX_SLUG_LENGTH = 2000;

/**
 * The id of the classroom with this slug, or null when there is none or it
 * cannot be read (reported). A slug Postgres cannot take as text (a NUL, as
 * `%00` decodes) or past `MAX_SLUG_LENGTH` names none, unread.
 */
const classroomIdForSlug = async (slug: string): Promise<string | null> => {
  if (slug.length > MAX_SLUG_LENGTH || slug.includes('\0')) return null;
  try {
    const classroom = await prisma.classroom.findUnique({
      where: { slug },
      select: { id: true },
    });
    return classroom?.id ?? null;
  } catch (error) {
    reportError(error, { surface: 'pages.root.address_classroom' });
    return null;
  }
};

/** The root's user for a session result (confined or full). */
const rootUserFor = (authData: { userId: string } & object) =>
  findRootUser(authData.userId, confinementOf(authData));

type RootArgs = {
  request: Request;
  url: URL;
  /** The route React Router matched, its paths joined (`:classroomSlug/:pageId`). */
  pattern: string;
  params: Params;
  context?: Readonly<RouterContextProvider>;
};

/**
 * A response a confined session is served leaves with its platform's
 * `frame-ancestors`; every response expires the LMS frame's session cookie
 * when the request carries it and it is not read (`frameCookieMiddleware`); a
 * reader frame the webapp embeds that reads no session gets a page that tells
 * the webapp, not the sign-in redirect no frame shows
 * (`noSessionFrameMiddleware`).
 */
export const middleware: MiddlewareFunction<Response>[] = [
  frameAncestorsMiddleware,
  frameCookieMiddleware,
  noSessionFrameMiddleware,
];

const loadRoot = async ({ request, url, pattern, params, context }: RootArgs) => {
  // Class websites are public, anonymous and script-less. This MUST come before
  // any auth work: the redirect below would otherwise bounce every visitor to
  // the webapp login. These paths are only reachable via the host middleware's
  // internal rewrite, never from the canonical host.
  if (isRenderPath(url.pathname)) {
    // Never hydrated, so a data request is refused (render/headers.server.ts).
    if (isRenderDataRequest(request)) throw renderDataRequestRefusal();
    return { user: null, isSite: true, isRender: true };
  }
  if (isSitePath(url.pathname)) {
    return { user: null, isSite: true };
  }

  // What signing out opens; it reads its own session.
  if (url.pathname === SIGNED_OUT_PATH) return { user: null, isSite: false };

  // The health check and the class picker at `/` don't require auth from
  // here. The user is read when there is one (non-blocking); a confined
  // session is none. The API routes are resource routes, so this loader never
  // runs for them: each reads its own session. An address the page route
  // serves (`/api/<x>` is classroom `api`'s page `<x>`) is the reader's below.
  if (url.pathname === '/health' || url.pathname === '/') {
    try {
      const authData = await getAuthSession(request, { allowConfined: false }).catch(
        sessionReadFailed
      );
      if (authData) {
        const user = await rootUserFor(authData);
        return { user, impersonating: isImpersonatedSession(authData), isSite: false };
      }
    } catch (error) {
      // The user lookup failed: the page is served without the chrome's user.
      reportError(error, { surface: 'pages.root.user_lookup' });
    }
    return { user: null, isSite: false };
  }

  // Forms are classified before the reader below.
  //
  // This does NOT weaken the gate. Admin forms paths (the list, the new-form
  // drawer, the builder, and every shape this classifier does not recognize)
  // fall through to the standard `getAuthSession` check below and are still
  // redirected to the webapp login when there is no session. Only the PUBLIC
  // fill surfaces — `/{class}/forms/{slug}` and its `/verify` page — are
  // exempted, because a waitlist link must open for a stranger.
  //
  // The exemption makes the route-level gates load-bearing rather than
  // belt-and-braces: for the exempted shapes this loader is no longer a second
  // wall, so `assertFormAdmin` in every forms loader AND action is the only
  // thing between anonymous and admin data. See app/utils/formsPaths.ts for the
  // full rule and its fail-closed default.
  const formsRoute = classifyFormsPath(url.pathname);

  if (formsRoute === 'public') {
    // Best-effort session, exactly like the public-page branch: a signed-in
    // member filling a public form should still see themselves in the chrome.
    // A confined session fills its own classroom's forms (the fill page
    // confines it).
    const authData = allowConfinedFrame(
      context,
      await getAuthSession(request, { allowConfined: true }).catch(sessionReadFailed)
    );
    let user = null;
    if (authData) {
      user = await rootUserFor(authData).catch(() => null);
    }
    return {
      user,
      impersonating: isImpersonatedSession(authData),
      isPublicAccess: true,
      isSite: false,
    };
  }

  // A page view, a classroom's page index and its Lexicon page are the
  // reader: an LMS learner's confined session reaches them (each loader
  // confines it to its classroom). Every other path here treats it as signed
  // out. Each is the route React Router matched (`pattern`), its slug and page
  // id as the route reads them (`params`), so every address that reaches one
  // is read as that one here, and no other. The Lexicon page is no page:
  // members only, through the standard check below. A public page that is not
  // a draft opens without a session.
  const isPageView = pattern === PAGE_ROUTE;
  const isLexiconPage = pattern === LEXICON_ROUTE;
  const readerPath = isPageView || isLexiconPage || pattern === CLASSROOM_ROUTE;
  // The viewed page's classroom, when the lookup below found the page; for
  // the Lexicon page, the classroom its address names.
  let pageClassroomId: string | null = null;
  // The page lookup failed: the page's classroom is not known.
  let pageUnread = false;

  if (isLexiconPage) {
    // A confined session reads the Lexicon page of its own classroom only:
    // anywhere else, and when the classroom cannot be read, it is no session
    // (the sign-in redirect), as on another classroom's page.
    pageClassroomId = await classroomIdForSlug(params.classroomSlug ?? '');
  }

  const pageId = isPageView ? params.pageId : undefined;
  if (pageId) {
    try {
      // Look up the page to check if it's public
      const page = await prisma.page.findUnique({
        where: { id: pageId },
        select: { is_public: true, is_draft: true, classroom_id: true },
      });
      pageClassroomId = page?.classroom_id ?? null;

      // If page is public and not a draft, allow unauthenticated access
      if (page && page.is_public && !page.is_draft) {
        // Try to get auth anyway (user might be logged in). A confined
        // session of another classroom reads as none.
        const authData = allowConfinedFrame(
          context,
          sessionInClassroom(
            await getAuthSession(request, { allowConfined: true }).catch(sessionReadFailed),
            page.classroom_id
          )
        );
        let user = null;

        if (authData) {
          user = await rootUserFor(authData);
        }

        return {
          user,
          impersonating: isImpersonatedSession(authData),
          isPublicAccess: true,
          isSite: false,
        };
      }
    } catch {
      // If lookup fails, continue with normal auth flow
      pageUnread = pageClassroomId === null;
    }
  }

  // Standard auth via Better Auth. A confined session reads its own
  // classroom only: the found page's, else the one the address names (a page
  // index, an id that names no page), looked up only for that session. On
  // another classroom's page, index or Lexicon page, a slug of no classroom,
  // or a page or classroom that could not be read, it is no session.
  const read = await getAuthSession(request, { allowConfined: readerPath });
  if (!pageClassroomId && !pageUnread && !isLexiconPage && confinementOf(read)) {
    pageClassroomId = await classroomIdForSlug(params.classroomSlug ?? '');
  }
  const authData = allowConfinedFrame(
    context,
    pageClassroomId ? sessionInClassroom(read, pageClassroomId) : confinementOf(read) ? null : read
  );

  if (!authData) {
    // Redirect to main app login
    const webappUrl = process.env.WEBAPP_URL || 'http://localhost:3000';
    return redirect(`${webappUrl}?redirect=${encodeURIComponent(url.href)}`);
  }

  // Get full user with classroom memberships
  let user = null;
  try {
    user = await rootUserFor(authData);
  } catch (error) {
    console.error('User lookup failed:', error);
    const webappUrl = process.env.WEBAPP_URL || 'http://localhost:3000';
    return redirect(webappUrl);
  }

  return { user, impersonating: isImpersonatedSession(authData), isSite: false };
};

export const loader = async (args: RootArgs) => {
  const result = await loadRoot(args);
  // Class sites ship no bundle (and their CSP allows no other script), so only
  // the app documents get the browser's Sentry settings. Read from the
  // server's env at request time: runtime config, never baked into the bundle.
  if (result instanceof Response || result.isSite) return result;
  return {
    ...result,
    sentry: sentryBrowserConfig(process.env),
    // A partitioned confined session's page: inside a frame, our own hosts
    // open in it (a new tab would be signed out).
    keepInFrame: args.context?.get(keepInFrameContext) ? ownHostOrigins() : null,
    // The slides app's origin, for those kept links: one to a deck from the
    // reader's page carries the reader's mark (`keptLinkWithEmbedParams`).
    keptSlidesOrigin: args.context?.get(keepInFrameContext) ? originOf(slidesUrl()) : null,
  };
};

/**
 * The browser's Sentry settings as a JSON data block, read by entry.client.tsx
 * before hydration. Rendered by the App document and the app ErrorBoundary,
 * never by a class-site document.
 */
const SentryConfigScript = ({ config }: { config: SentryBrowserConfig | null | undefined }) =>
  config ? (
    <script
      type="application/json"
      id={SENTRY_CONFIG_ELEMENT_ID}
      dangerouslySetInnerHTML={{ __html: serializeSentryConfig(config) }}
    />
  ) : null;

/** The root loader's Sentry settings, when this document has them. */
const sentryConfigOf = (data: unknown): SentryBrowserConfig | null =>
  (data as { sentry?: SentryBrowserConfig | null } | undefined)?.sentry ?? null;

/**
 * Flash-free dark mode: set the `dark` class before first paint.
 *
 * CSP COUPLING — DO NOT EDIT THIS STRING. `SiteDocument` inlines it on every
 * class-site page, and its exact bytes are sha256-hashed in the site CSP
 * (`app/site/headers.server.ts`, `DARK_MODE_SCRIPT_HASH`). Change one character
 * and the browser blocks the site's dark-mode script. `tests/unit/site-headers.spec`
 * re-derives the hash from this literal and fails on drift. The embed/canonical
 * `App` document uses `APP_DARK_MODE_SCRIPT` below instead — which is NOT under
 * the CSP — so its theme-param behavior lives there, leaving this untouched.
 */
const DARK_MODE_SCRIPT = `
              (function() {
                try {
                  var isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
                  if (isDark) {
                    document.documentElement.classList.add('dark');
                  }
                  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function(e) {
                    if (e.matches) {
                      document.documentElement.classList.add('dark');
                    } else {
                      document.documentElement.classList.remove('dark');
                    }
                  });
                } catch (error) { console.log(error); }
              })();
            `;

/**
 * Flash-free dark mode for the hydrating `App` document (canonical + embed).
 *
 * When the webapp frames a page it passes its RESOLVED appearance as `?theme=`.
 * If it is exactly 'dark' or 'light' we honour it and DO NOT attach the
 * prefers-color-scheme listener, so the embedded reader matches the app even
 * when the app theme differs from the OS. With no such param (the canonical
 * pages host, opened directly) this is the OS-driven behavior of
 * `DARK_MODE_SCRIPT`. Class sites never carry the param and keep `DARK_MODE_SCRIPT`.
 *
 * THE CLASS THIS WRITES IS THE ONLY SIGNAL. `styles/tailwind.css` declares
 * `@custom-variant dark`, so every Tailwind `dark:` utility keys on `.dark`,
 * as do the ground rules there, the `.dark` rules in `blocknote-overrides.css`
 * and BlockNote's own theme (`$classroomSlug.$pageId/route.tsx`). Nothing reads
 * `prefers-color-scheme` except this script, which means a forced `?theme=`
 * moves the whole document at once instead of half of it.
 *
 * FORCED LIGHT IS STILL A POSITIVE MARKER. `?theme=light` adds a `light` class
 * as well as removing `dark`, because "no dark class" cannot be told apart from
 * "nobody expressed a preference" — `FormCanvas`'s `html.light` rule is what
 * reads it today. Only this branch sets `light`, and this branch returns before
 * the OS listener is attached, so `light` and `dark` are never both present.
 */
const APP_DARK_MODE_SCRIPT = `
              (function() {
                try {
                  // Framed documents mark themselves before first paint (the route sets
                  // the same flags after hydration): their scrollbar style and transparent
                  // background change the page's width, and applying them late shifts the
                  // text sideways.
                  var q = new URLSearchParams(window.location.search);
                  if (q.get('embed') === 'true' || window.self !== window.top) {
                    document.documentElement.dataset.embedded = 'true';
                  }
                  if (q.get('coverHost') === 'true') {
                    document.documentElement.dataset.coverHost = 'true';
                  }
                  var forced = q.get('theme');
                  if (forced === 'dark' || forced === 'light') {
                    if (forced === 'dark') {
                      document.documentElement.classList.remove('light');
                      document.documentElement.classList.add('dark');
                    } else {
                      document.documentElement.classList.remove('dark');
                      document.documentElement.classList.add('light');
                    }
                    return;
                  }
                  var isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
                  if (isDark) {
                    document.documentElement.classList.add('dark');
                  }
                  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function(e) {
                    if (e.matches) {
                      document.documentElement.classList.add('dark');
                    } else {
                      document.documentElement.classList.remove('dark');
                    }
                  });
                } catch (error) { console.log(error); }
              })();
            `;

const App = () => {
  const data = useLoaderData<typeof loader>();
  const { user } = data;
  const setUser = useStore(state => state.setUser);

  // Populate Zustand store with user from loader
  useEffect(() => {
    setUser(user);
  }, [user, setUser]);

  const userId = user?.id;
  // Under "View as" the loader says so; the browser then sets no user id.
  const impersonating = Boolean((data as { impersonating?: boolean }).impersonating);
  useEffect(() => {
    setSentryUser(userId, impersonating);
  }, [userId, impersonating]);
  useSavedCodeOf(impersonating ? null : (userId ?? null));

  // A launch session inside the LMS page's frame: a new tab of ours would be
  // signed out (Canvas partitions its cookies), so our links open in the frame.
  // One to this app keeps the reader's embed params, and one to a deck from
  // the reader's page carries its mark (`keptLinkWithEmbedParams`).
  const keepInFrame = (data as { keepInFrame?: string[] | null }).keepInFrame ?? null;
  const keepKey = keepInFrame?.join(' ') ?? '';
  const keptSlidesOrigin = (data as { keptSlidesOrigin?: string | null }).keptSlidesOrigin ?? null;
  useEffect(() => {
    if (!keepKey) return;
    return keepOwnLinksInFrame(window, keepKey.split(' '), {
      rewrite: url => keptLinkWithEmbedParams(url, window.location, keptSlidesOrigin),
    });
  }, [keepKey, keptSlidesOrigin]);

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Noto+Sans:ital,wght@0,100..900;1,100..900&display=swap"
          rel="stylesheet"
        />
        <link
          href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,100..800;1,100..800&display=swap"
          rel="stylesheet"
        />
        {/* The Classmoji wordmark's font, for the top bar's logo. App documents
            only: class sites never show the bar. */}
        <link
          href="https://fonts.googleapis.com/css2?family=Fredoka:wght@600&display=swap"
          rel="stylesheet"
        />
        {/* Flash-free dark mode: honour an explicit `?theme=` (the webapp's
            resolved appearance when embedded), else follow system preference. */}
        <script dangerouslySetInnerHTML={{ __html: APP_DARK_MODE_SCRIPT }} />
        <SentryConfigScript config={sentryConfigOf(data)} />
        {/* React Refresh preamble for dev mode — required for dynamic imports of JSX files.
            Must be a synchronous (non-module) script so it runs before any ESM modules load. */}
        {import.meta.env.DEV && (
          <script
            dangerouslySetInnerHTML={{
              __html: `
                window.$RefreshReg$ = () => {};
                window.$RefreshSig$ = () => (type) => type;
                window.__vite_plugin_react_preamble_installed__ = true;
              `,
            }}
          />
        )}
      </head>
      <body className="bg-white dark:bg-page-surface" suppressHydrationWarning>
        <MantineProvider
          theme={{
            ...MANTINE_8_THEME,
            fontFamily:
              "'Noto Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
            fontFamilyMonospace:
              "'JetBrains Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace",
          }}
          cssVariablesResolver={mantine8CssVariables}
        >
          <ToastContainer
            position="top-center"
            autoClose={3000}
            hideProgressBar
            newestOnTop={false}
            closeOnClick
            pauseOnFocusLoss
            draggable
            pauseOnHover
            theme="colored"
            hotKeys={noToastHotKey}
            aria-label="Notifications"
          />
          <Outlet />
        </MantineProvider>
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
};

/**
 * Document shell for the MCP's page render (`/_render/page/:pageId`).
 *
 * Like `SiteDocument` — no <Scripts/>, no hydration — but the page itself is
 * drawn in the browser by the reader island (app/reader-island/), so:
 *   - `<html>` carries `VIEW_PENDING_ATTRIBUTE` in the first HTML: the MCP's
 *     driver then waits for the island's ready marker before it measures
 *     (an older static render, without it, was complete at `load`);
 *   - the only inline script is the dark-mode one (its hash is in the render
 *     route's own CSP, app/render/headers.server.ts). The site's copy script
 *     is not here: the reader handles Copy itself. The island's module script
 *     is the route's (`ReaderIsland`), from 'self'.
 */
const RenderDocument = () => {
  return (
    <html lang="en" {...{ [VIEW_PENDING_ATTRIBUTE]: '' }} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Noto+Sans:ital,wght@0,100..900;1,100..900&display=swap"
          rel="stylesheet"
        />
        <link
          href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,100..800;1,100..800&display=swap"
          rel="stylesheet"
        />
        {/* No favicon request: this app has none, and the request would be
            answered with a login redirect. */}
        <link rel="icon" href="data:," />
        <script dangerouslySetInnerHTML={{ __html: DARK_MODE_SCRIPT }} />
      </head>
      <body className="bg-white dark:bg-page-surface" suppressHydrationWarning>
        <Outlet />
      </body>
    </html>
  );
};

/**
 * Document shell for class websites (/_site/*).
 *
 * Never hydrated: no <Scripts/>, no <ScrollRestoration/>, no route manifest,
 * no dev-only preamble. The one inline script is the dark-mode one, whose
 * hash is in the site CSP (site/headers.server.ts). A page's document is
 * drawn in the browser by the reader island, whose tags (stylesheets, module
 * preloads, data block, module script from `/assets/`) the page and home
 * routes render themselves (`ReaderIsland`); its toasts and Mantine provider
 * live inside the island root. The reader handles Copy itself, so the old
 * static render's inline copy script is gone. <Links/> stays: it carries the
 * app's CSS bundle (Tailwind + BlockNote/Mantine styles).
 */
const SiteDocument = () => {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Noto+Sans:ital,wght@0,100..900;1,100..900&display=swap"
          rel="stylesheet"
        />
        <link
          href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,100..800;1,100..800&display=swap"
          rel="stylesheet"
        />
        <script dangerouslySetInnerHTML={{ __html: DARK_MODE_SCRIPT }} />
      </head>
      <body className="bg-white dark:bg-page-surface" suppressHydrationWarning>
        <Outlet />
      </body>
    </html>
  );
};

/**
 * Top-level document switch.
 *
 * Branching between whole components — rather than an early return inside
 * one — keeps hook order stable: App's hooks never run for site or render
 * requests and the bare documents never run App's.
 */
const Root = () => {
  const data = useLoaderData<typeof loader>();
  if (data && 'isRender' in data && data.isRender) return <RenderDocument />;
  return data?.isSite ? <SiteDocument /> : <App />;
};

// Error boundary
export function ErrorBoundary() {
  const routeError = useRouteError();
  const error = routeError as { message?: string; stack?: string } | undefined;
  const location = useLocation();
  // Present unless the root loader itself threw; carries the Sentry settings.
  const rootData = useRouteLoaderData('root');
  const isDevelopment = import.meta.env.MODE === 'development';

  // Class-site documents never hydrate, so this only runs on app documents.
  const root = rootData as { user?: { id?: string } | null; impersonating?: boolean } | undefined;
  const userId = root?.user?.id;
  const impersonating = Boolean(root?.impersonating);
  useEffect(() => {
    setSentryUser(userId, impersonating);
    captureRouteError(routeError);
  }, [routeError, userId, impersonating]);

  /**
   * A 404 is a bad address, not a broken server, and telling someone to "try
   * again in a moment" is advice that can never work — it reads as an outage we
   * are about to fix.
   *
   * Every site route now throws its own 404 into the class-site layout's
   * boundary (see `site/not-found.tsx`), so this is the BACKSTOP for whatever
   * still reaches the root: a 404 thrown above the layout, or one on the editor
   * app's own tree.
   */
  const isNotFound = isRouteErrorResponse(routeError) && routeError.status === 404;

  // The loader may be what threw, so the site flag is derived from the URL
  // rather than loader data.
  if (isSitePath(location.pathname)) {
    // No <Scripts/> and no JS-dependent controls: the dark-mode script below is
    // the only thing that runs here, exactly as on a real class-site page.
    return (
      <html lang="en" suppressHydrationWarning>
        <head>
          <meta charSet="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <Meta />
          <Links />
          {/* `dark:` is class-driven (styles/tailwind.css), so a document that
              never sets the class is stuck in light mode however dark the OS
              is. DARK_MODE_SCRIPT and not the App twin: a class site's
              `script-src` allows only its hash (site/headers.server.ts). An
              error document mounts no reader, so it has no island tags. */}
          <script dangerouslySetInnerHTML={{ __html: DARK_MODE_SCRIPT }} />
        </head>
        <body className="bg-gray-50 dark:bg-page-surface">
          <div className="min-h-screen flex flex-col items-center justify-center px-4">
            <h1 className="text-2xl font-bold text-gray-900 dark:text-white mb-2">
              {isNotFound ? 'Not found' : 'This page is unavailable'}
            </h1>
            <p className="text-gray-600 dark:text-gray-400">
              {isNotFound
                ? 'That address does not match anything on this site.'
                : isDevelopment
                  ? error?.message
                  : 'Try again in a moment.'}
            </p>
            {isDevelopment && error?.stack && (
              <pre className="mt-4 p-4 bg-gray-100 rounded-md text-xs overflow-auto max-w-2xl">
                {error.stack}
              </pre>
            )}
          </div>
        </body>
      </html>
    );
  }

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
        {/* This document renders INSTEAD of `App`, so it has to set the theme
            class itself: `dark:` is class-driven (styles/tailwind.css) and an
            error page without this would always be light. */}
        <script dangerouslySetInnerHTML={{ __html: APP_DARK_MODE_SCRIPT }} />
        <SentryConfigScript config={sentryConfigOf(rootData)} />
      </head>
      <body className="bg-gray-50 dark:bg-page-surface">
        <div className="min-h-screen flex flex-col items-center justify-center px-4">
          <div className="text-6xl mb-4 text-center">📄</div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white mb-2">
            {isNotFound ? 'Not found' : 'Something went wrong'}
          </h1>
          <p className="text-gray-600 dark:text-gray-400 mb-4">
            {isNotFound
              ? 'That address does not match anything here.'
              : isDevelopment
                ? error?.message
                : 'Please try refreshing the page.'}
          </p>
          <div className="flex gap-4">
            {/* Reloading a 404 reproduces the 404. Only the way back out is
                worth offering. */}
            {isNotFound ? null : (
              <button
                onClick={() => window.location.reload()}
                className="px-4 py-2 bg-black text-white rounded-md hover:bg-gray-800"
              >
                Refresh
              </button>
            )}
            <button
              onClick={() => window.history.back()}
              className="px-4 py-2 border border-gray-300 rounded-md hover:bg-gray-50"
            >
              Go Back
            </button>
          </div>
          {isDevelopment && error?.stack && (
            <pre className="mt-4 p-4 bg-gray-100 rounded-md text-xs overflow-auto max-w-2xl">
              {error.stack}
            </pre>
          )}
        </div>
        <Scripts />
      </body>
    </html>
  );
}

export default Root;

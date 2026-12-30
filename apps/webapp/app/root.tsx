import { classroomSlugFromPath, fallbackMode } from '~/utils/sessionMode.server';
import { setRequestUser } from '~/utils/sentry.server';
import {
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLocation,
  redirect,
  useRouteError,
  useRouteLoaderData,
  isRouteErrorResponse,
  type ShouldRevalidateFunction,
} from 'react-router';

import React, { lazy, Suspense, useEffect } from 'react';
import dayjs from 'dayjs';
import { ConfigProvider, theme, App as AntdApp } from 'antd';
import { IconMoodSad } from '@tabler/icons-react';

import { ClassmojiService } from '@classmoji/services';
import { savedCodeUrls } from '@classmoji/services/code-exercises';
import { gitUsername, needsRegistration, studentsWithoutGit, withLogin } from '@classmoji/utils';
import {
  SENTRY_CONFIG_ELEMENT_ID,
  sentryBrowserConfig,
  serializeSentryConfig,
  type SentryBrowserConfig,
} from '@classmoji/utils/sentry';
import { Button, CalloutProvider, CalloutSlot } from '@classmoji/ui-components';
import OperationProgress from '~/components/features/operations/OperationProgress';
import { auth, frameCookieMiddleware, getAuthSession, inLaunchFrame } from '@classmoji/auth/server';
import { confinedRefusal } from '~/utils/confinedSession.server';
import { allowFrameAncestors, frameAncestorsMiddleware } from '~/utils/frameAncestors.server';
import { ownHostOrigins } from '@classmoji/utils/lti-frame';
import { keepOwnLinksInFrame } from '@classmoji/utils/lti-keep-in-frame';
import { withLmsFrameDeckMark } from '@classmoji/utils/deck-back';
import { COOKIE_DOMAIN } from '@classmoji/auth/secret';
import type { Route } from './+types/root';
import type { MembershipWithOrganization, AppUser, Role } from '~/types';
import { ROOT_MEMBERSHIP_SELECT, ROOT_USER_INCLUDE } from '~/types';
import type { ThemeConfig } from 'antd';
import { useNotifiedFetcher, useDarkMode } from './hooks';
import {
  BACKGROUNDS,
  DEFAULT_ACCENT,
  LEGACY_DEFAULT_ACCENTS,
  TWEAKS_VERSION,
} from './hooks/useDarkMode';
import antdTheme, { MESSAGE_CONFIG, TAG_CONFIG } from './config/antd';
import antdDarkTheme from './config/antdDark';
import useStore from './store';
import { getRoleFromPath } from './constants/roleSettings';

import { FetcherContext, UserContext } from '~/contexts';

import RenderErrorBoundary from './components/ErrorBoundary';

/**
 * Ask Moji: its own chunk, loaded only where it is available (it loads the
 * panel itself on the first open).
 */
const AskMojiRoot = lazy(() => import('./components/features/ask-moji/AskMojiRoot'));
import { isAskMojiEmbedPath } from './components/features/ask-moji/paths';
import type { AskMojiRootConfig } from './components/features/ask-moji/AskMojiRoot';
import { askMojiHostUrls } from '~/utils/askMojiHosts.server';
import { isSetupPath, setupWizardEnabled } from '~/utils/setupWizard.server';
import ImpersonationBanner from './components/features/admin/ImpersonationBanner';
import NavigationProgress from './components/layout/NavigationProgress';
import { captureRouteError, setSentryUser } from '~/utils/sentry.client';

import relativeTime from 'dayjs/plugin/relativeTime';
import isSameOrBefore from 'dayjs/plugin/isSameOrBefore';
dayjs.extend(relativeTime);
dayjs.extend(isSameOrBefore);

import getPrisma from '@classmoji/database';
import '@fontsource-variable/mona-sans';
import '@fontsource/fredoka/600.css'; // logo wordmark font (see @classmoji/ui-components Logo)
import '~/styles/tailwind.css';
import '~/styles/global.css';

React.useLayoutEffect = React.useEffect;

export const meta = () => {
  return [{ title: 'Classmoji' }];
};

/**
 * True when this impersonation was started from the standalone admin app, which
 * drops `cm_impersonation_origin=admin` before handing off.
 *
 * The cookie is only ever a boolean breadcrumb — the URL it maps to comes from
 * `ADMIN_URL` on the server. A cookie is attacker-settable in principle, so it
 * must never supply the redirect target itself.
 */
const startedFromAdminApp = (request: Request): boolean =>
  /(?:^|;\s*)cm_impersonation_origin=admin(?:;|$)/.test(request.headers.get('cookie') ?? '');

/**
 * The session fields the browser reads: the session id (the impersonation
 * banner's key), `impersonatedBy` (whether a "View As" is on) and the
 * signed-in user's name and email (the banner's label).
 */
const toClientSession = (source: unknown) => {
  if (!source || typeof source !== 'object') return null;
  const { session, user } = source as {
    session?: { id?: unknown; impersonatedBy?: unknown } | null;
    user?: { name?: unknown; email?: unknown } | null;
  };
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  return {
    session: { id: text(session?.id), impersonatedBy: text(session?.impersonatedBy) },
    user: { name: text(user?.name), email: text(user?.email) },
  };
};

const loadAppUser = async (userId: string): Promise<AppUser | null> => {
  const [row, passwordAccounts, subscription] = await Promise.all([
    getPrisma().user.findUnique({ where: { id: userId }, include: ROOT_USER_INCLUDE }),
    getPrisma().account.count({ where: { user_id: userId, provider_id: 'credential' } }),
    ClassmojiService.subscription.getCurrent(userId),
  ]);
  if (!row) return null;
  const logins = { GITHUB: gitUsername(row, 'GITHUB'), GITLAB: gitUsername(row, 'GITLAB') };
  const user: AppUser = {
    // Github first, else Gitlab; the loader swaps in the classroom's own below.
    ...withLogin(row),
    logins,
    has_github: logins.GITHUB !== null,
    has_gitlab: logins.GITLAB !== null,
    has_password: passwordAccounts > 0,
  };
  if (subscription) user.subscription = subscription;
  return user;
};

// Paths an account that is not set up yet may still reach: the setup steps
// themselves, signing out, and (for the git account step) account settings.
const EMAIL_STEP_PATHS = ['/registration', '/logout'];
// The invite link (`/join/<code>`) connects the account its class needs itself.
const GITHUB_STEP_PATHS = ['/select-organization', '/logout', '/settings', '/join'];

// The LTI screens hold a launch that a setup step would drop, so each decides
// what the person needs itself (ltiSetup.test.ts lists them all).
const LAUNCH_PATHS = ['/lti'];

const isUnder = (pathname: string, paths: string[]) =>
  paths.some(path => pathname === path || pathname.startsWith(`${path}/`));

const accountSetupRedirect = (user: AppUser, url: URL): string | null => {
  // Inside a classroom, `/student/<slug>/...`: the account step asks for a
  // git account, which a student of a classroom whose students need none never
  // has to connect. Only where every role they hold there is STUDENT.
  const slug = classroomSlugFromPath(url.pathname);
  const here = slug
    ? (user.classroom_memberships ?? []).filter(m => m.classroom.slug === slug)
    : [];
  const studentWithoutGit =
    here.length > 0 && here.every(m => m.role === 'STUDENT' && studentsWithoutGit(m.classroom));
  if (url.pathname === '/' || isUnder(url.pathname, LAUNCH_PATHS)) return null;
  const params = new URLSearchParams();
  const next = `${url.pathname}${url.search}`;
  if (needsRegistration(user)) {
    if (isUnder(url.pathname, EMAIL_STEP_PATHS)) return null;
    // An invitation link lands on the picker with a signed invite token; hand
    // it to registration or a student's address is never prefilled (#343), and
    // come back with it: it works whatever address they register.
    const invite = url.searchParams.get('invite');
    if (invite) params.set('invite', invite);
    if (invite || url.pathname !== '/select-organization') params.set('next', next);
    const qs = params.toString();
    return `/registration${qs ? `?${qs}` : ''}`;
  }
  if (!user.has_github && !user.has_gitlab) {
    // The picker asks them to connect Github or Gitlab; a class whose
    // students need no git account is open to its students without one.
    if (studentWithoutGit) return null;
    // Such a student connects an AI client like anyone: the consent page.
    if (
      isUnder(url.pathname, ['/oauth']) &&
      (user.classroom_memberships ?? []).some(
        m => m.role === 'STUDENT' && studentsWithoutGit(m.classroom)
      )
    ) {
      return null;
    }
    if (isUnder(url.pathname, [...GITHUB_STEP_PATHS, '/registration'])) return null;
    return '/select-organization';
  }
  return null;
};

/**
 * Where a confined launch session (an LMS learner's, held to one classroom as
 * STUDENT) is served pages: its classroom's student side, the LTI screens and
 * sign-out. `/` and the class picker send it to its classroom; every other
 * page answers that it opens from the LMS.
 */
export const confinedPathRule = (
  pathname: string,
  classroomSlug: string
): 'allowed' | 'home' | 'refused' => {
  if (pathname === '/' || isUnder(pathname, ['/select-organization'])) return 'home';
  if (isUnder(pathname, [`/student/${classroomSlug}`, '/lti', '/logout'])) return 'allowed';
  return 'refused';
};

type AuthRead = NonNullable<Awaited<ReturnType<typeof getAuthSession>>>;
type ConfinedAuth = AuthRead & { confined: NonNullable<AuthRead['confined']> };

/**
 * The root loader's answer for a confined launch session: the user as id, name
 * and image only (no email, school id, role, subscription or git identity),
 * the account masked as the launch chrome shows it (`launchAccount`), its one
 * STUDENT membership in its own classroom and no setup redirects. Ask Moji
 * follows that classroom's switch, as for any student there. Its student
 * pages may be framed by its course link's platform (`allowFrameAncestors`);
 * the LTI screens and sign-out may not.
 */
const loadConfinedRoot = async (
  authData: ConfinedAuth,
  url: URL,
  context: Route.LoaderArgs['context'] | undefined
) => {
  const { confined } = authData;
  const rule = confinedPathRule(url.pathname, confined.classroomSlug);
  if (rule === 'home') throw redirect(`/student/${confined.classroomSlug}`);
  if (rule === 'refused') throw confinedRefusal();
  if (isUnder(url.pathname, [`/student/${confined.classroomSlug}`])) {
    allowFrameAncestors(context, confined.frameOrigins);
  }

  const membership = await getPrisma().classroomMembership.findFirst({
    where: { classroom_id: confined.classroomId, user_id: confined.userId, role: 'STUDENT' },
    select: ROOT_MEMBERSHIP_SELECT,
  });
  if (!membership) throw confinedRefusal();

  const sessionUser = (authData.session as { user?: { name?: unknown; image?: unknown } }).user;
  const name = typeof sessionUser?.name === 'string' ? sessionUser.name : null;
  const image = typeof sessionUser?.image === 'string' ? sessionUser.image : null;
  const gitMode: 'GITHUB' | 'GITLAB' =
    membership.classroom.git_organization?.provider === 'GITLAB' ? 'GITLAB' : 'GITHUB';
  const memberships = [
    {
      ...membership,
      organization: {
        ...membership.classroom,
        login: membership.classroom.slug,
        avatar_url: null,
      },
    },
  ];
  // Typed as the app's user so every reader of the store keeps compiling; it
  // carries only the fields named here.
  const user = {
    id: confined.userId,
    name,
    image,
    avatar_url: image,
    login: null,
    logins: { GITHUB: null, GITLAB: null },
    has_github: false,
    has_gitlab: false,
    has_password: false,
    provider: gitMode,
    classroom_memberships: [membership],
    memberships,
  } as unknown as AppUser;

  // Ask Moji answers a confined session as STUDENT in its own classroom
  // (`assertAskMojiAccess`), so the panel follows that classroom's switch.
  const [askMoji, launchAccount] = await Promise.all([
    askMojiRootConfig(membership.classroom),
    // Which account this launch opened, masked (never its address), and
    // whether an LMS launch made it: the launch chrome names the account and,
    // for a regular one, offers "This isn't my account".
    ClassmojiService.ltiPairing.launchAccountView(confined.userId),
  ]);
  return {
    user,
    launchAccount,
    organizations: memberships.map(({ organization }) => organization),
    memberships,
    gitMode,
    session: toClientSession({ session: { id: confined.sessionId }, user: { name } }),
    quizzesAvailable: ClassmojiService.entitlement.isQuizRuntimeConfigured(),
    askMoji,
    impersonationReturnUrl: null,
    impersonationCookieDomain: COOKIE_DOMAIN,
    // An LMS course link that frames Classmoji: no Classmoji chrome around it.
    embedded: confined.embedded,
    // A launch session: `useLaunchAccount` reads the account it opened.
    confined: true as const,
    // Inside a partitioned frame, links to our own hosts open in it
    // (keepOwnLinksInFrame): a new tab would be signed out.
    keepInFrame: confined.linksStayInFrame ? ownHostOrigins() : null,
    // A course link that frames Classmoji on a platform whose frame messages
    // Classmoji sends (Canvas): when the browser frames the page, the layout
    // fits the frame to the platform's window, messaging these origins only.
    frameResize:
      confined.embedded && confined.frameResizeOrigins.length > 0
        ? confined.frameResizeOrigins
        : null,
  };
};

/** The classroom a path is in (`/admin/<slug>/...`), mirroring classroomSlugFromPath. */
const classroomSlugOf = (pathname: string): string | null => {
  const [, prefix, slug] = pathname.split('/');
  return ['admin', 'student', 'assistant', 'teacher'].includes(prefix ?? '') && slug ? slug : null;
};

/**
 * Every response leaves with a deliberate `frame-ancestors`
 * (utils/frameAncestors.server.ts), and with the LMS frame's session cookie
 * expired when the request carries it and it is not read
 * (`frameCookieMiddleware`).
 */
export const middleware: Route.MiddlewareFunction[] = [
  frameAncestorsMiddleware,
  frameCookieMiddleware,
];

/**
 * The user's username follows the classroom (Github in a Github class, Gitlab
 * in a Gitlab one), so moving between classrooms re-runs the loader even when
 * no params changed the way React Router looks for.
 */
export const shouldRevalidate: ShouldRevalidateFunction = ({
  currentUrl,
  nextUrl,
  defaultShouldRevalidate,
}) =>
  classroomSlugOf(currentUrl.pathname) !== classroomSlugOf(nextUrl.pathname) ||
  defaultShouldRevalidate;

/**
 * Whether the classroom in the URL has Ask Moji: the panel is mounted only
 * where `askMojiAvailable` says so, for a member (`classroom` is one of the
 * user's own memberships).
 */
const askMojiRootConfig = async (
  classroom: { id: string; name?: string | null } | undefined
): Promise<AskMojiRootConfig> => {
  let available = false;
  if (classroom) {
    try {
      available = (
        await ClassmojiService.askMojiSession.askMojiAvailable({ classroomId: classroom.id })
      ).available;
    } catch (error: unknown) {
      console.error('[root] Ask Moji availability failed', error);
    }
  }
  return {
    available,
    courseName: classroom?.name ?? null,
    // Null in production when unset (no localhost guess): chips to that app are labels.
    ...askMojiHostUrls(),
  };
};

const loadRoot = async ({ request, url, context }: Route.LoaderArgs) => {
  // While the setup wizard is on, every page leads to it and its own pages
  // need no session. While it is off, its paths are like any other.
  if (setupWizardEnabled()) {
    if (!isSetupPath(url.pathname)) return redirect('/setup');
    return { user: null };
  }

  if (url.pathname.endsWith('/invitation')) return { user: null };

  // The support confirmation link's page works in any browser, signed in as
  // anyone or not, whatever the account's setup state: none of the redirects
  // below may send it elsewhere. Its action reads only the link.
  if (url.pathname === '/confirm-address') return { user: null };

  // The Ask Moji embed (framed by the pages and slides apps) renders the panel
  // alone and runs its own access check, signed-out state included: none of
  // the redirects below may send the frame elsewhere.
  if (isAskMojiEmbedPath(url.pathname)) return { user: null, askMojiEmbed: true };

  // Check if this is a public page route (e.g., /org-name/pages/page-id)
  const isPublicPageRoute = /^\/[^/]+\/pages\/[^/]+$/.test(url.pathname);
  if (isPublicPageRoute) return { user: null };

  // Routes that don't require full auth (registration flow).
  //
  // /site-return MUST be here: it is where a course site sends a visitor who is
  // not signed in yet, and its whole job is to hand them to the landing page
  // with a `?redirect=` back to itself. Bouncing it from here instead would
  // drop the return trip and strand them on the dashboard.
  const publicRoutes = [
    '/',
    '/select-registration',
    '/registration',
    '/login',
    '/test-login',
    '/site-return',
    // Connecting a self-managed Gitlab happens before its first sign-in.
    '/gitlab/setup',
  ];
  // The feedback board and roadmap are public to read; writing needs a session,
  // which its actions check themselves.
  const isFeedback = isUnder(url.pathname, ['/feedback']);
  // The class invite link shows the class to anyone holding it; joining
  // needs a session, which its action checks itself.
  const isJoinLink = isUnder(url.pathname, ['/join']);
  // The LTI screens (an LMS launch's notices, "Continue as", binding a
  // course) each read the session themselves, signed out included.
  const isLti = isUnder(url.pathname, ['/lti']);
  const isPublicRoute =
    isFeedback ||
    isJoinLink ||
    isLti ||
    publicRoutes.some(
      route =>
        url.pathname === route ||
        url.pathname.startsWith('/login') ||
        url.pathname.startsWith('/test-login')
    );

  // Get auth session (works for both OAuth and test-login sessions). A
  // confined launch session is read too, and answered on its own terms.
  const authData = await getAuthSession(request, { allowConfined: true });
  // Server errors in this request name the user, by internal id only; under
  // View as nobody (the viewed person is not the one acting).
  setRequestUser(authData);

  if (authData?.confined) {
    return loadConfinedRoot(authData as ConfinedAuth, url, context);
  }

  // Also try Better Auth's session for impersonation detection
  const betterAuthSession = await auth.api.getSession({ headers: request.headers });

  // Use authData for authentication check (supports test-login)
  const session = authData?.session || betterAuthSession;

  if (!authData?.userId) {
    // Inside the LMS page a launch session that ended is opened again there:
    // the sign-in page is no way back in, and does not open in a frame.
    if ((!isPublicRoute || url.pathname === '/') && (await inLaunchFrame(request))) {
      return redirect('/lti/notice?reason=launch_ended');
    }
    if (!isPublicRoute) return redirect('/');
    return { user: null, organizations: [], memberships: [] };
  }

  // Check if we're impersonating - if so, the session user is the impersonated one
  const isImpersonating = !!betterAuthSession?.session?.impersonatedBy;

  const user = await loadAppUser(authData.userId);

  if (!user) {
    // A session whose user no longer exists (deleted account).
    if (!isPublicRoute) return redirect('/');
    return { user: null, organizations: [], memberships: [] };
  }

  // Before anything else, a signed-in person confirms a contact email
  // (registration) and then connects Github or Gitlab: every classroom runs on one.
  // Staff viewing as someone skip both; they are looking, not joining.
  // Reading the feedback board does not need a finished account.
  if (!isImpersonating && !isFeedback) {
    const gate = accountSetupRedirect(user, url);
    if (gate) return redirect(gate);
  }

  // Every classroom is listed, Github and Gitlab alike, whichever way the
  // person signed in. Inside one, its provider decides the words and which of
  // their usernames is "theirs" (repo names are built from it); outside, their
  // Github username first, else their Gitlab one.
  const slug = classroomSlugFromPath(url.pathname);
  const currentClassroom = slug
    ? user.classroom_memberships?.find(m => m.classroom.slug === slug)?.classroom
    : undefined;
  const gitMode: 'GITHUB' | 'GITLAB' = currentClassroom
    ? currentClassroom.git_organization?.provider === 'GITLAB'
      ? 'GITLAB'
      : 'GITHUB'
    : fallbackMode(user);
  user.login = user.logins[gitMode] ?? user.login;
  user.provider = gitMode;

  // For backward compat, map classroom_memberships to format expected by UI
  // TODO: Update UI to use classroom_memberships directly
  const memberships = user?.classroom_memberships?.map(m => {
    // Github org avatars are addressable by org id; a GitLab group's id means
    // nothing on Github, so GitLab classrooms get none.
    const gitOrgProviderId = m.classroom.git_organization?.provider_id;
    const avatar_url =
      gitOrgProviderId && m.classroom.git_organization?.provider !== 'GITLAB'
        ? `https://avatars.githubusercontent.com/u/${gitOrgProviderId}?v=4`
        : null;

    return {
      ...m,
      organization: {
        ...m.classroom,
        login: m.classroom.slug, // Use slug as "login" for URL compat
        avatar_url, // Add avatar from git_organization
      },
    };
  });

  // Attach memberships to user for Zustand store sync
  if (user) {
    user.memberships = memberships;
  }

  const organizations = memberships?.map(({ organization }) => organization) || [];

  return {
    user,
    organizations,
    memberships,
    gitMode,
    session: toClientSession(session),
    // Whether this server can run quizzes at all (the Trigger chat runtime).
    quizzesAvailable: ClassmojiService.entitlement.isQuizRuntimeConfigured(),
    askMoji: await askMojiRootConfig(currentClassroom),
    // Where "Stop viewing" should return to. Only set when apps/admin started
    // this impersonation (it drops the breadcrumb cookie before handing off) —
    // a classroom-initiated "View as" leaves this null and keeps its existing
    // return-to-roster behaviour. Read server-side so the value is a trusted
    // env URL, never anything the cookie itself supplies.
    impersonationReturnUrl:
      isImpersonating && startedFromAdminApp(request) ? (process.env.ADMIN_URL ?? null) : null,
    // Scope apps/admin set the breadcrumb with, so the banner can delete it
    // with a matching domain once impersonation ends.
    impersonationCookieDomain: COOKIE_DOMAIN,
  };
};

export const loader = async (args: Route.LoaderArgs) => {
  const result = await loadRoot(args);
  if (result instanceof Response) return result;
  // Browser error tracking (DSN + environment), read from the server's env at
  // request time: runtime config, never baked into the bundle.
  return {
    ...result,
    sentry: sentryBrowserConfig(process.env),
    // What signing out opens (hooks/useSignOut).
    ...(result.user && { savedCodeUrls: savedCodeUrls() }),
  };
};

/**
 * The browser's Sentry settings as a JSON data block, read by entry.client.tsx
 * before hydration. Rendered by both documents (App and the ErrorBoundary).
 */
const SentryConfigScript = ({ config }: { config: SentryBrowserConfig | null | undefined }) =>
  config ? (
    <script
      type="application/json"
      id={SENTRY_CONFIG_ELEMENT_ID}
      dangerouslySetInnerHTML={{ __html: serializeSentryConfig(config) }}
    />
  ) : null;

// Pre-hydration FOUC-avoidance script, shared by the App component's <head>
// and the ErrorBoundary's own copy below (React Router renders one or the
// other, never both, but each needs its own inline <script> since neither
// can wait for a module to load). Built once from useDarkMode.ts's real
// BACKGROUNDS/DEFAULT_ACCENT/LEGACY_DEFAULT_ACCENTS/TWEAKS_VERSION, rather
// than hand-retyped as a second literal copy, so the two can't drift.
const TWEAKS_BOOTSTRAP_SCRIPT = (() => {
  const presets: Record<string, { light: string[]; dark: string[] }> = {};
  for (const preset of BACKGROUNDS) {
    if (preset.key === 'default' || preset.key === 'accent') continue; // 'default' needs no override; 'accent' is derived at runtime from the user's own accent, not a static preset
    const toArray = (stops: (typeof preset)['light']) => [
      stops.s1,
      stops.s2,
      stops.s3a,
      stops.s3b,
      stops.s3c,
      stops.paper,
      stops.paper2,
      stops.sidebar,
    ];
    presets[preset.key] = { light: toArray(preset.light), dark: toArray(preset.dark) };
  }
  const legacyAccents = Object.fromEntries(LEGACY_DEFAULT_ACCENTS.map(accent => [accent, 1]));

  return `
    (function() {
      try {
        var root = document.documentElement;
        var saved = null;
        try { saved = JSON.parse(localStorage.getItem('cm-tweaks') || 'null'); } catch (e) {}
        var theme;
        if (saved && (saved.theme === 'light' || saved.theme === 'dark')) {
          theme = saved.theme;
        } else {
          theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }
        root.setAttribute('data-theme', theme);
        if (theme === 'dark') root.classList.add('dark');
        var accent = (saved && typeof saved.accent === 'string') ? saved.accent : ${JSON.stringify(DEFAULT_ACCENT)};
        var legacyAccents = ${JSON.stringify(legacyAccents)};
        var ver = (saved && typeof saved._v === 'number') ? saved._v : 0;
        if (ver < ${TWEAKS_VERSION} && legacyAccents[(accent || '').toLowerCase()]) accent = ${JSON.stringify(DEFAULT_ACCENT)};
        root.style.setProperty('--accent', accent);
        var bgKey = (saved && typeof saved.background === 'string') ? saved.background : 'default';
        var PRESETS = ${JSON.stringify(presets)};
        var keys = ['--bg-stop-1','--bg-stop-2','--bg-stop-3a','--bg-stop-3b','--bg-stop-3c','--paper','--paper-2','--sidebar'];
        if (PRESETS[bgKey]) {
          var arr = PRESETS[bgKey][theme === 'dark' ? 'dark' : 'light'];
          for (var i = 0; i < 8; i++) root.style.setProperty(keys[i], arr[i]);
        }
        root.setAttribute('data-bg', bgKey);
      } catch (error) { /* noop */ }
    })();
  `;
})();

// Provides FetcherContext; must live inside CalloutProvider since
// useNotifiedFetcher reads useCallout().
const FetcherProvider = ({ children }: { children: React.ReactNode }) => {
  const { fetcher, notify, operation, endOperation, dismissNotify, startOperation } =
    useNotifiedFetcher();
  return (
    <FetcherContext.Provider
      value={{ fetcher, notify, operation, endOperation, dismissNotify, startOperation }}
    >
      {children}
    </FetcherContext.Provider>
  );
};

const App = ({ loaderData }: Route.ComponentProps) => {
  const { user, session, impersonationReturnUrl, impersonationCookieDomain, sentry } = loaderData;
  const askMoji = 'askMoji' in loaderData ? loaderData.askMoji : undefined;
  const embed = 'askMojiEmbed' in loaderData && loaderData.askMojiEmbed === true;
  // Inside the LMS page's frame a new tab of ours would be signed out (Canvas
  // partitions the launch session's cookies), so our links open in the frame.
  // A deck opened so is the top of that frame, and carries the mark that has
  // it fit the frame (`withLmsFrameDeckMark`); not from the Ask Moji embed,
  // whose frame sits in a page or deck of ours.
  const keepKey =
    'keepInFrame' in loaderData && Array.isArray(loaderData.keepInFrame)
      ? loaderData.keepInFrame.join(' ')
      : '';
  const keptSlidesUrl = embed ? null : (askMoji?.slidesUrl ?? null);
  useEffect(() => {
    if (!keepKey) return;
    return keepOwnLinksInFrame(window, keepKey.split(' '), {
      rewrite: url => withLmsFrameDeckMark(url, keptSlidesUrl),
    });
  }, [keepKey, keptSlidesUrl]);
  const { isDarkMode, accent } = useDarkMode();
  const { pathname } = useLocation();
  const {
    setClassroom,
    classroom,
    setRole,
    setUser,
    setMembership,
    membership: _membership,
    setSubscription,
  } = useStore(state => state);

  // Sync classroom from URL and memberships (handles initial load + revalidation)
  // Extract classroom slug and role from pathname to only trigger when these actually change
  const path = pathname.split('/');
  const rolePrefix = path[1]; // e.g., 'admin', 'student', 'assistant'
  const classroomSlug = path[2];

  useEffect(() => {
    if (classroomSlug && user?.memberships) {
      const roleFromUrl = getRoleFromPath(rolePrefix);

      // Find membership matching BOTH classroom AND role from URL
      // membership.organization.login is mapped from classroom.slug in the loader
      let membership = user.memberships.find(
        (m: MembershipWithOrganization) =>
          m.organization.login === classroomSlug && m.role === roleFromUrl
      );

      // If no exact role match found, check if user is OWNER (owners can access all routes)
      // This allows OWNER to access /student routes without a separate STUDENT membership
      if (!membership && roleFromUrl) {
        membership = user.memberships.find(
          (m: MembershipWithOrganization) =>
            m.organization.login === classroomSlug && m.role === 'OWNER'
        );
        // If found an OWNER membership accessing another role's route, use the URL role for display
        // but keep the OWNER membership for permissions
        if (membership) {
          setClassroom(membership.organization);
          setRole(roleFromUrl as Role | null); // Use URL role for navigation display
          setMembership({ ...membership, role: roleFromUrl as Role }); // Override role for UI
          return;
        }
      }

      if (membership) {
        setClassroom(membership.organization);
        setRole(membership.role);
        setMembership(membership);
      }
    }
  }, [classroomSlug, rolePrefix, user?.memberships, setClassroom, setRole, setMembership]); // Only run when classroom/role changes, not entire pathname

  useEffect(() => {
    if (user) {
      setUser(user);
    }
  }, [user, setUser]);

  const userId = user?.id;
  const impersonating = !!session?.session?.impersonatedBy;
  useEffect(() => {
    setSentryUser(userId, impersonating);
  }, [userId, impersonating]);

  // The classroom's tier, for the admin sidebar's Pro-only entries (the
  // /teacher and /assistant layouts pass their own flag instead). The endpoint
  // admits OWNER alone, so only an owner of THIS classroom asks. Anyone else —
  // and a failed fetch — is left with no tier, never the previous classroom's.
  const ownsCurrentClassroom =
    !!classroom &&
    !!user?.memberships?.some(
      (m: MembershipWithOrganization) =>
        m.organization.login === classroom.slug && m.role === 'OWNER'
    );

  useEffect(() => {
    if (!classroom) return;
    if (!ownsCurrentClassroom) {
      setSubscription(null);
      return;
    }
    let cancelled = false;
    fetch(`/api/get-org-subscription?orgLogin=${classroom.slug}`)
      .then(response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then(subscription => {
        if (!cancelled) setSubscription(subscription);
      })
      .catch(() => {
        if (!cancelled) setSubscription(null);
      });
    return () => {
      cancelled = true;
    };
  }, [classroom, ownsCurrentClassroom, setSubscription]);

  return (
    <html lang="en" className={isDarkMode ? 'dark' : ''} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
        <SentryConfigScript config={sentry} />
        <script dangerouslySetInnerHTML={{ __html: TWEAKS_BOOTSTRAP_SCRIPT }} />
      </head>
      <body className="bg-[var(--bg-page)]" suppressHydrationWarning>
        <RenderErrorBoundary>
          <ConfigProvider
            theme={
              {
                ...(isDarkMode ? antdDarkTheme : antdTheme),
                token: {
                  ...(isDarkMode ? antdDarkTheme : antdTheme).token,
                  colorPrimary: accent,
                  // Not colorLink: accent — antd(Dark)Theme's own colorLink is
                  // deliberately ink, not colorPrimary-derived (see antd.ts's
                  // comment on colorLink), so a plain <a>/<Link> with no color
                  // utility of its own reads as ink, not as the user's chosen
                  // accent. Overriding it here undid that on every such link.
                },
                components: {
                  ...(isDarkMode ? antdDarkTheme : antdTheme).components,
                  Button: {
                    ...((isDarkMode ? antdDarkTheme : antdTheme).components?.Button ?? {}),
                    colorPrimary: accent,
                    colorPrimaryHover: accent,
                    colorPrimaryActive: accent,
                  },
                  Tabs: {
                    ...((isDarkMode ? antdDarkTheme : antdTheme).components?.Tabs ?? {}),
                    inkBarColor: accent,
                    itemSelectedColor: accent,
                    itemHoverColor: accent,
                  },
                  Switch: {
                    ...(((isDarkMode ? antdDarkTheme : antdTheme) as ThemeConfig).components
                      ?.Switch ?? {}),
                    colorPrimary: accent,
                    colorPrimaryHover: accent,
                  },
                },
                algorithm: isDarkMode ? theme.darkAlgorithm : theme.defaultAlgorithm,
              } as ThemeConfig
            }
            tag={TAG_CONFIG}
            renderEmpty={() => (
              <div className="flex justify-center flex-col items-center gap-2 py-4">
                <IconMoodSad size={25} />
                <p>No data found</p>
              </div>
            )}
          >
            {/* antd 6 moved message toasts 8px up; `top` puts them back where
                antd 5 drew them. */}
            <AntdApp message={MESSAGE_CONFIG}>
              <UserContext.Provider value={{ user }}>
                <CalloutProvider>
                  <FetcherProvider>
                    {/* Global callout slot: callouts are fixed-position viewport
                        overlays and the fetcher/notify system is global, so the
                        slot must be too. Without this, callouts fired outside a
                        classroom layout (landing, registration, select-organization)
                        are buffered then silently dropped. */}
                    <CalloutSlot placement="top-right" />
                    {/* The Ask Moji embed is the panel alone (a frame in the
                        pages and slides apps): none of the app's chrome. */}
                    {!embed && (
                      <>
                        {/* Background Trigger.dev work reports into the callout from
                            here, above the router, so progress survives navigation
                            and no route has to host a modal for it. */}
                        <OperationProgress />
                        <NavigationProgress />
                        <ImpersonationBanner
                          key={session?.session?.id}
                          session={session}
                          returnToAdminUrl={impersonationReturnUrl}
                          impersonationCookieDomain={impersonationCookieDomain}
                        />
                      </>
                    )}
                    <Outlet />
                    {!embed && askMoji?.available && (
                      <Suspense fallback={null}>
                        <AskMojiRoot config={askMoji} />
                      </Suspense>
                    )}
                    <ScrollRestoration />
                    <Scripts />
                  </FetcherProvider>
                </CalloutProvider>
              </UserContext.Provider>
            </AntdApp>
          </ConfigProvider>
        </RenderErrorBoundary>
      </body>
    </html>
  );
};

// Root-level ErrorBoundary for loader/action errors
export function ErrorBoundary() {
  const error = useRouteError();
  // Present unless the root loader itself threw; carries the Sentry settings.
  const rootData = useRouteLoaderData<typeof loader>('root');
  const isDevelopment = import.meta.env.MODE === 'development';
  const [isDarkMode, setIsDarkMode] = React.useState(false);

  const userId = rootData?.user?.id;
  const impersonating = !!rootData?.session?.session?.impersonatedBy;
  React.useEffect(() => {
    setSentryUser(userId, impersonating);
    captureRouteError(error);
  }, [error, userId, impersonating]);

  // Synchronous error message extraction
  // isRouteErrorResponse handles Response objects thrown from loaders/actions
  let errorMessage;
  let errorStatus = null;

  if (isRouteErrorResponse(error)) {
    // React Router route error - error.data contains the response body text
    errorMessage = error.data || error.statusText || `Error ${error.status}`;
    errorStatus = error.status;
  } else if (error instanceof Error) {
    errorMessage = error.message;
  } else if (typeof error === 'string') {
    errorMessage = error;
  } else {
    errorMessage = 'An unexpected error occurred';
  }

  // Detect dark mode preference using media query
  React.useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    setIsDarkMode(mediaQuery.matches);

    const handler = (e: MediaQueryListEvent) => setIsDarkMode(e.matches);
    mediaQuery.addEventListener('change', handler);

    return () => mediaQuery.removeEventListener('change', handler);
  }, []);

  return (
    <html lang="en" className={isDarkMode ? 'dark' : ''} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
        <SentryConfigScript config={rootData?.sentry} />
        <script dangerouslySetInnerHTML={{ __html: TWEAKS_BOOTSTRAP_SCRIPT }} />
      </head>
      <body className="bg-[var(--bg-page)]" suppressHydrationWarning>
        <ConfigProvider
          theme={
            {
              token: isDarkMode
                ? {
                    colorPrimary: '#21883d',
                    colorText: '#e5e7eb',
                    colorBgContainer: '#1f2937',
                  }
                : {
                    colorPrimary: '#21883d',
                    colorText: '#374151',
                  },
              components: {
                Button: isDarkMode
                  ? {
                      colorBgContainer: '#21883d',
                      colorText: '#ffffff',
                      colorBgContainerHover: '#1b7334',
                    }
                  : {
                      colorBgContainer: '#21883d',
                      colorText: '#ffffff',
                      colorBgContainerHover: '#1b7334',
                    },
                Result: isDarkMode
                  ? {
                      colorText: '#e5e7eb',
                      colorTextHeading: '#e5e7eb',
                      colorTextDescription: '#9ca3af',
                      colorError: '#ef4444',
                    }
                  : {},
              },
            } as ThemeConfig
          }
          {...({
            algorithm: isDarkMode ? theme.darkAlgorithm : theme.defaultAlgorithm,
          } as ThemeConfig)}
        >
          <div className="min-h-screen flex flex-col items-center justify-center bg-[var(--bg-page)] px-4">
            <div className="max-w-2xl w-full">
              <div className="text-center mb-8">
                <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-red-100 dark:bg-red-900/30 mb-4">
                  <svg
                    className="w-8 h-8 text-red-600 dark:text-red-400"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                    />
                  </svg>
                </div>
                <h1 className="text-2xl font-semibold text-ink-0 mb-2">Something went wrong</h1>
                <p className="text-ink-2">
                  {errorMessage ||
                    'We encountered an unexpected error. Our team has been notified and is working on a fix.'}
                </p>
              </div>

              <div className="flex flex-col sm:flex-row gap-3 justify-center">
                <Button onClick={() => (window.location.href = '/')}>Back to Home</Button>
                <Button variant="primary" onClick={() => window.location.reload()}>
                  Try Again
                </Button>
              </div>

              {isDevelopment && !!error && (
                <div className="mt-8" key="dev-error">
                  <pre className="p-4 bg-gray-900 dark:bg-neutral-950 rounded-lg text-xs overflow-auto max-h-80 border border-line">
                    <code className="text-red-400">
                      {errorStatus
                        ? `Response ${errorStatus}: ${errorMessage}`
                        : (error instanceof Error ? error.stack : null) || errorMessage}
                    </code>
                  </pre>
                </div>
              )}
            </div>
          </div>
        </ConfigProvider>
        <Scripts />
      </body>
    </html>
  );
}

export default App;

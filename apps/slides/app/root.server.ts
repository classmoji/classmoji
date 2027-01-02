import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import { withLogin } from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';
import { sentryBrowserConfig } from '@classmoji/utils/sentry';
import { frameCookieMiddleware, getAuthSession } from '@classmoji/auth/server';
import type { Prisma } from '@classmoji/database/client';
import { redirect, type MiddlewareFunction, type RouterContextProvider } from 'react-router';
import { SIGNED_OUT_PATH } from '@classmoji/ui-components/code-exercise-sign-out';
import { ownHostOrigins } from '@classmoji/utils/lti-frame';
import { allowConfinedFrame } from '~/utils/frameAncestors.server';

/**
 * Every response expires the LMS frame's session cookie when the request
 * carries it and it is not read (`frameCookieMiddleware`).
 */
export const middleware: MiddlewareFunction<Response>[] = [frameCookieMiddleware];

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
} as const satisfies Prisma.UserInclude;

type SlidesAppUser = ReturnType<
  typeof withLogin<Prisma.UserGetPayload<{ include: typeof ROOT_USER_INCLUDE }>>
>;

/**
 * An LMS learner's confined session as the browser gets it: id, name and
 * image, no login, and only its STUDENT rows in its own classroom.
 */
async function findConfinedUser(userId: string, classroomId: string) {
  const found = await getPrisma().user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      image: true,
      classroom_memberships: {
        where: { classroom_id: classroomId, role: 'STUDENT' },
        select: ROOT_USER_INCLUDE.classroom_memberships.select,
      },
    },
  });
  return found ? { ...found, login: null } : null;
}

/** The classroom a confined session is held to, or null for a full session. */
const confinedClassroomOf = (authData: { confined?: unknown }): string | null => {
  const classroomId = (authData.confined as { classroomId?: unknown } | null | undefined)
    ?.classroomId;
  return typeof classroomId === 'string' && classroomId ? classroomId : null;
};

/**
 * Whether a confined session's links to our hosts stay in the LMS's frame
 * (`ConfinedSessionInfo.linksStayInFrame`: a Canvas one, whose partitioned
 * session a new tab would lose).
 */
const linksStayInFrame = (authData: { confined?: unknown }): boolean =>
  (authData.confined as { linksStayInFrame?: unknown } | null | undefined)?.linksStayInFrame ===
  true;

/**
 * Whether this session is a platform admin viewing as someone (better-auth's
 * admin plugin sets `session.impersonatedBy`): the browser then names no user.
 */
const isImpersonated = (authData: { session?: unknown }): boolean =>
  Boolean(
    (authData.session as { session?: { impersonatedBy?: unknown } } | undefined)?.session
      ?.impersonatedBy
  );

type RootArgs = { request: Request; url: URL; context?: Readonly<RouterContextProvider> };

const loadRoot = async ({ request, url, context }: RootArgs) => {
  // Allow public access to /follow routes with valid shareCode
  // These routes handle their own authorization via shareCode validation
  const isFollowRoute = url.pathname.match(/^\/[^/]+\/follow$/);
  const hasShareCode = url.searchParams.has('shareCode');

  // What signing out opens; it reads its own session.
  if (url.pathname === SIGNED_OUT_PATH) return { user: null, isPublicAccess: true };

  if (isFollowRoute && hasShareCode) {
    // Skip auth for public follow links - route will validate shareCode
    return { user: null, isPublicAccess: true };
  }

  // Check if this is a potential slideId route (UUID pattern: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)
  // Routes: /$slideId, /$slideId/follow, /$slideId/present, /$slideId/speaker
  // Excludes: /$classroomSlug/new, /$classroomSlug/$slideId/delete, /content/*
  const slideIdMatch = url.pathname.match(
    /^\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:\/(?:follow|present|speaker))?$/i
  );

  let slideClassroomId: string | null = null;
  if (slideIdMatch) {
    const potentialSlideId = slideIdMatch[1];

    // Check if this slide exists and is public
    try {
      const slide = await getPrisma().slide.findUnique({
        where: { id: potentialSlideId },
        select: { is_public: true, is_draft: true, classroom_id: true },
      });

      // If slide is public (and not draft), allow unauthenticated access
      // The child route will handle the actual authorization
      if (slide && slide.is_public && !slide.is_draft) {
        return { user: null, isPublicAccess: true };
      }
      slideClassroomId = slide?.classroom_id ?? null;
    } catch {
      // If lookup fails, continue with normal auth flow
    }
  }

  // Use Better Auth for authentication. A deck is a reader surface: an LMS
  // learner's confined session is admitted on a slide of its own classroom
  // (as a STUDENT, which the slide route's gate decides again), and is no
  // session at all anywhere else in this app.
  let authData = await getAuthSession(request, { allowConfined: Boolean(slideIdMatch) });
  const confinedTo = authData ? confinedClassroomOf(authData) : null;
  if (confinedTo && confinedTo !== slideClassroomId) authData = null;
  // Its own classroom's deck: its course link's platform may frame it.
  if (confinedTo && authData) allowConfinedFrame(context, authData.confined);

  if (!authData) {
    // Redirect to main app login
    const webappUrl = process.env.WEBAPP_URL || 'http://localhost:3000';
    return redirect(`${webappUrl}?redirect=${encodeURIComponent(url.href)}`);
  }

  // Get full user with classroom memberships
  let user: SlidesAppUser | Awaited<ReturnType<typeof findConfinedUser>> = null;
  try {
    if (confinedTo) {
      user = await findConfinedUser(authData.userId, confinedTo);
    } else {
      const found = await getPrisma().user.findUnique({
        where: { id: authData.userId },
        include: ROOT_USER_INCLUDE,
      });
      user = found ? withLogin(found) : null;
    }
  } catch (error: unknown) {
    console.error('User lookup failed:', error);
    // A database failure sends a signed-in user back to the web app: reported.
    reportError(error, { surface: 'slides.root.user_lookup' });
    const webappUrl = process.env.WEBAPP_URL || 'http://localhost:3000';
    return redirect(webappUrl);
  }

  return {
    user,
    impersonating: isImpersonated(authData),
    // A Canvas launch session inside the LMS page's frame: links to our own
    // hosts open in it (a new tab would be signed out).
    keepInFrame: confinedTo && linksStayInFrame(authData) ? ownHostOrigins() : null,
  };
};

export const loader = async (args: RootArgs) => {
  const result = await loadRoot(args);
  if (result instanceof Response) return result;
  // Browser error tracking (DSN + environment), read from the server's env at
  // request time: runtime config, never baked into the bundle.
  return { ...result, sentry: sentryBrowserConfig(process.env) };
};

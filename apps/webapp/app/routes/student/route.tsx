import { Outlet } from 'react-router';
import type { Route } from './+types/route';
import { CommonLayout, RequireRole } from '~/components';
import { PagePeekProvider } from '~/components/features/pages';
import { ClassmojiService } from '@classmoji/services';
import { learnerNamerFor } from '@classmoji/services/learner-name';
import { requireClassroomMember } from '~/utils/routeAuth.server';
import { DEFAULT_NAV_VISIBILITY, navVisibilityFromSettings } from '~/utils/navVisibility';
import { EMPTY_PAGES_NAV, loadPagesNav } from '~/utils/pagesNav.server';

export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
  const { class: classSlug } = params;
  const pagesUrl = process.env.PAGES_URL || 'http://localhost:7100';

  // Handle case where class param might not be present yet
  if (!classSlug) {
    return {
      recentViewers: [],
      pagesUrl,
      pagesNav: EMPTY_PAGES_NAV,
      navVisibility: DEFAULT_NAV_VISIBILITY,
      embedded: false,
      launchNav: false,
    };
  }

  try {
    // SECURITY: Verify user is a member of this classroom before recording/fetching views
    const { userId, classroom, confined } = await requireClassroomMember(request, classSlug);
    // A confined launch session from an LMS course link that frames Classmoji:
    // the page shows with the launch account line in place of Classmoji's
    // account chrome, and without the class's navigation unless the launch
    // opened the whole class (below).
    const embedded = confined?.embedded === true;
    // A launch of an embedded course link that opened the whole class (named
    // no item) keeps the class's own navigation; a single item's shows that
    // item alone.
    const launchNav = embedded && confined?.wholeClass === true;

    // Site row + published pages, for the single Pages nav entry and for the
    // peek drawer's ↗ target. Replaces the old per-page sidebar query.
    const pagesNav = await loadPagesNav(classroom.id);

    // Check if recent viewers feature is enabled (settings included from findBySlug)
    const recentViewersEnabled = classroom.settings?.recent_viewers_enabled ?? true;

    let recentViewers: {
      user: { id: string; name: string | null; login: string | null; avatar_url: string | null };
      lastViewedAt: Date;
      role?: string | null;
    }[] = [];

    // Normalize the current path for view tracking
    const resourcePath = ClassmojiService.resourceView.normalizePath(url.pathname);

    // Fire-and-forget: record ALL views for analytics (non-blocking)
    Promise.resolve().then(() => {
      ClassmojiService.resourceView.recordView({
        resourcePath,
        userId,
        classroomId: classroom.id,
        viewedAsRole: 'STUDENT',
      });
    });

    if (recentViewersEnabled) {
      const [viewers, namer] = await Promise.all([
        ClassmojiService.resourceView.getRecentViewers({
          resourcePath,
          classroomId: classroom.id,
        }),
        learnerNamerFor({ classroomId: classroom.id, viewerId: userId }),
      ]);
      // Other learners' names and logins in the classroom's learner-name mode.
      recentViewers = viewers.map(viewer => ({
        ...viewer,
        user: {
          ...viewer.user,
          name: namer.name(viewer.user),
          login: namer.login(viewer.user.id, viewer.user.login),
        },
      }));
    }

    const [hasModules, hasAssignments, hasStandaloneRepos] = await Promise.all([
      // Students only see published modules — hide the tab when there are none.
      ClassmojiService.module.hasModulesForClassroom(classSlug),
      // Likewise Assignments, for a class run on repositories alone.
      ClassmojiService.studentCoursework.hasPublishedAssignments(classroom.id),
      // Repositories shows only for a repository handed out without an
      // assignment: every other one is reached from its assignment.
      ClassmojiService.repository.hasStandalonePublished(classroom.id),
    ]);

    return {
      recentViewers,
      pagesUrl,
      pagesNav,
      navVisibility: {
        ...navVisibilityFromSettings(classroom.settings),
        hasModules,
        hasPages: pagesNav.hasPages,
        hasAssignments,
        hasStandaloneRepos,
      },
      embedded,
      launchNav,
    };
  } catch {
    // If classroom access fails, return empty data
    return {
      recentViewers: [],
      pagesUrl,
      pagesNav: EMPTY_PAGES_NAV,
      navVisibility: DEFAULT_NAV_VISIBILITY,
      embedded: false,
      launchNav: false,
    };
  }
};

const Student = ({ loaderData, params }: Route.ComponentProps) => {
  const { recentViewers, pagesUrl, pagesNav, navVisibility, embedded, launchNav } = loaderData;

  return (
    <CommonLayout
      recentViewers={recentViewers}
      pagesUrl={pagesUrl}
      navVisibility={navVisibility}
      embedded={embedded}
      launchNav={launchNav}
    >
      {/* Mounted here, inside the shell, so a page peeked from a module tree or
          a calendar event opens over the current view without a navigation. */}
      <PagePeekProvider
        classSlug={params.class ?? ''}
        rolePath="/student"
        pagesUrl={pagesUrl}
        siteOrigin={pagesNav.siteOrigin}
        siteSlugByPageId={pagesNav.siteSlugByPageId}
      >
        <RequireRole roles={['STUDENT', 'OWNER']} tag="student">
          <Outlet />
        </RequireRole>
      </PagePeekProvider>
    </CommonLayout>
  );
};

export default Student;

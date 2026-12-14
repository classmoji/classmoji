import { Outlet } from 'react-router';
import type { Route } from './+types/route';
import { CommonLayout, RequireRole } from '~/components';
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { PagePeekProvider } from '~/components/features/pages';
import { DEFAULT_NAV_VISIBILITY, navVisibilityFromSettings } from '~/utils/navVisibility';
import { EMPTY_PAGES_NAV, loadPagesNav } from '~/utils/pagesNav.server';
import { loadClassroomIsPro } from '~/utils/classroomProFlag.server';
import { revalidateOnClassChange } from '~/utils/revalidateOnClassChange';

export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
  const { class: classSlug } = params;
  const pagesUrl = process.env.PAGES_URL || 'http://localhost:7100';

  // Handle case where class param might not be present yet (e.g., at /teacher)
  if (!classSlug) {
    return {
      recentViewers: [],
      pagesUrl,
      pagesNav: EMPTY_PAGES_NAV,
      navVisibility: DEFAULT_NAV_VISIBILITY,
      isPro: false,
    };
  }

  try {
    // Named so a denial is identifiable. Unlike the leaf routes, this one is
    // specific to the /teacher prefix, so the row should say which shell was
    // refused rather than the shared default 'TEACHING_RESOURCE'/'access'.
    //
    // NOT an authorization boundary for what renders beneath it: the catch
    // below turns a denial into an empty shell rather than a 403, and the
    // RequireRole in the component is client-side. Each leaf route carries its
    // own gate, and for a POST this loader does not run first at all — React
    // Router runs the matched leaf's action, then revalidates parents.
    const { userId, classroom, membership } = await requireClassroomTeachingTeam(
      request,
      classSlug,
      {
        resourceType: 'TEACHER_LAYOUT',
        action: 'enter_teacher_prefix',
      }
    );

    // Same single read the assistant layout does: nav visibility + the site links
    // the peek drawer's ↗ needs.
    const pagesNav = await loadPagesNav(classroom.id);

    // Two independent reads of the same resource_views table: recent_viewers_enabled
    // gates the "who else is viewing this" presence read below; recently_viewed_enabled
    // gates only the dashboard's own "what did I open recently" read elsewhere. The
    // write fires whenever either is on, so turning one off never starves the other.
    const recentViewersEnabled = classroom.settings?.recent_viewers_enabled ?? true;
    const recentlyViewedEnabled = classroom.settings?.recently_viewed_enabled ?? true;

    let recentViewers: {
      user: { id: string; name: string | null; login: string | null; avatar_url: string | null };
      lastViewedAt: Date;
      role?: string | null;
    }[] = [];

    if (recentViewersEnabled || recentlyViewedEnabled) {
      // Normalize the current path for view tracking
      const resourcePath = ClassmojiService.resourceView.normalizePath(url.pathname);

      // Fire-and-forget: record the view without blocking.
      //
      // The viewer's REAL role, not the prefix. An owner previewing the class
      // as a teacher is still an owner, and recording them as TEACHER would put
      // them in the teacher bucket of the recent-viewers list — which is read
      // as "who on the teaching team has seen this".
      Promise.resolve().then(() => {
        ClassmojiService.resourceView.recordView({
          resourcePath,
          userId,
          classroomId: classroom.id,
          viewedAsRole: membership?.role ?? 'TEACHER',
        });
      });

      // Fetch recent viewers for this resource (with roles for teaching team view)
      recentViewers = recentViewersEnabled
        ? await ClassmojiService.resourceView.getRecentViewers({
            resourcePath,
            classroomId: classroom.id,
            includeRoles: true,
          })
        : [];
    }

    return {
      recentViewers,
      isTeachingTeam: true,
      pagesUrl,
      pagesNav,
      // Whether the Pro-only nav entries (Quizzes, Forms) show. A boolean and
      // nothing else: the subscription behind it is owner information, which
      // is why the client's own tier fetch (/api/get-org-subscription) admits
      // OWNER alone and a teacher cannot read it there.
      isPro: await loadClassroomIsPro(classroom.id),
      navVisibility: {
        ...navVisibilityFromSettings(classroom.settings),
        // Staff preview drafts, so any module (published or not) shows the tab.
        hasModules: await ClassmojiService.module.hasModulesForClassroom(classSlug, {
          includeUnpublished: true,
        }),
        hasPages: pagesNav.hasPages,
      },
    };
  } catch {
    // If classroom access fails, return empty data
    return {
      recentViewers: [],
      pagesUrl,
      pagesNav: EMPTY_PAGES_NAV,
      navVisibility: DEFAULT_NAV_VISIBILITY,
      isPro: false,
    };
  }
};

// Every classroom shares this layout's match, so switching classrooms would
// otherwise keep the previous classroom's nav data (Pro flag included).
export const shouldRevalidate = revalidateOnClassChange;

const Teacher = ({ loaderData, params }: Route.ComponentProps) => {
  const { recentViewers, isTeachingTeam, pagesUrl, pagesNav, navVisibility, isPro } = loaderData;

  return (
    <CommonLayout
      recentViewers={recentViewers}
      groupViewersByRole={isTeachingTeam}
      pagesUrl={pagesUrl}
      navVisibility={navVisibility}
      isPro={isPro}
    >
      <PagePeekProvider
        classSlug={params.class ?? ''}
        rolePath="/teacher"
        pagesUrl={pagesUrl}
        siteOrigin={pagesNav.siteOrigin}
        siteSlugByPageId={pagesNav.siteSlugByPageId}
      >
        <RequireRole roles={['TEACHER']}>
          <Outlet />
        </RequireRole>
      </PagePeekProvider>
    </CommonLayout>
  );
};

export default Teacher;

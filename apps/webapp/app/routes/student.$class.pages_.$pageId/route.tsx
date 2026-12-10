import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import type { Route } from './+types/route';
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomMember } from '~/utils/routeAuth.server';
import { loadPagesNav } from '~/utils/pagesNav.server';
import { useAskMojiViewing } from '~/components/features/ask-moji/viewing';
import {
  LEXICON_TITLE,
  PageViewPanel,
  sitePageUrl,
  type LexiconNavMessage,
  type PageNavMessage,
} from '~/components/features/pages';

/**
 * A single page, docked — the deep-link form of the Pages destination.
 *
 * This URL is load-bearing well beyond the sidebar: notification links land
 * here, the fallback directory links here, and it is where the peek drawer's ↗
 * points for a page with no public URL. It renders the SAME panel as the peek
 * drawer and the Pages view, so arriving by any of those routes looks like the
 * same place.
 *
 * Auth note: this used to call requireStudentAccess, which allows STUDENT only
 * — so the assistant route that re-exports it 403'd every assistant despite the
 * comment saying otherwise. Members are the right audience for reading a page.
 */
export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;
  const pageId = params.pageId!;

  const { classroom, membership } = await requireClassroomMember(request, classSlug);

  const page = await ClassmojiService.page.findById(pageId, { includeClassroom: false });

  if (!page || page.classroom_id !== classroom.id) {
    throw new Response('Page not found', { status: 404 });
  }

  // Drafts stay staff-only. (The pages app enforces this again on the embedded
  // request; this check is what keeps the app from framing a 403 at all.)
  const canViewDrafts = ['OWNER', 'TEACHER', 'ASSISTANT'].includes(membership?.role ?? '');
  if (page.is_draft && !canViewDrafts) {
    throw new Response('This page is not yet published', { status: 403 });
  }

  const pagesNav = await loadPagesNav(classroom.id);

  // Arriving from the Modules tree (StudentModuleCard) names the module it
  // was opened from, so the breadcrumb can show the real trail ("Modules /
  // {module} / {page}") instead of the generic "Pages" header — every other
  // entry point (a notification link, the fallback pages directory) sends no
  // `moduleId`, and keeps that generic header. Loaded, not trusted blindly:
  // a hand-edited id for another classroom's module, or an unpublished one a
  // student should never see named, answers with no module here, same as
  // sending none at all.
  const url = new URL(request.url);
  const moduleId = url.searchParams.get('moduleId');
  const trailModule = moduleId ? await ClassmojiService.module.findById(moduleId) : null;
  const module =
    trailModule && trailModule.classroom_id === classroom.id && trailModule.is_published
      ? { id: trailModule.id, title: trailModule.title }
      : null;

  // Arriving from the "Instructions" link on an assignment's own page (the
  // assignment detail route's `instructionsPage` link, now shown to ASSISTANT
  // too) names that assignment, so the breadcrumb leads back to it instead of
  // the generic Pages/Modules trail — same validate-don't-trust shape as the
  // module lookup above. A draft assignment still counts for staff (the same
  // `canViewDrafts` roles reach a draft assignment's own page and routinely
  // open its instructions before publishing), but not for a plain STUDENT
  // session hand-editing the query: this route serves both directly.
  const assignmentId = url.searchParams.get('assignmentId');
  const trailAssignment = assignmentId
    ? await ClassmojiService.assignment.findByIdInClassroom(assignmentId, classroom.id)
    : null;
  // The assignment page's own breadcrumb (`navFromItem`) only reads `from`
  // off ITS OWN url, so without carrying it through here too, going
  // Grading -> assignment -> Instructions -> back lands on a bare assignment
  // url and that breadcrumb silently resets to its Modules default. Passed
  // through raw: `navFromItem` on the far end re-validates it against the
  // real nav items, so a stale or hand-edited value is no riskier than having
  // none at all.
  const assignmentFrom = assignmentId ? url.searchParams.get('from') : null;
  const assignment =
    trailAssignment && (trailAssignment.is_published || canViewDrafts)
      ? { id: trailAssignment.id, title: trailAssignment.title, from: assignmentFrom }
      : null;

  return {
    page: { id: page.id, title: page.title },
    pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
    siteOrigin: pagesNav.siteOrigin,
    siteSlugByPageId: pagesNav.siteSlugByPageId,
    module: assignment ? null : module,
    assignment,
  };
};

const Component = ({ loaderData, params }: Route.ComponentProps) => {
  const { page, pagesUrl, siteOrigin, siteSlugByPageId, module, assignment } = loaderData;
  const classSlug = params.class!;
  const navigate = useNavigate();
  // Read off the URL, not hardcoded '/student': this route is also served
  // under /assistant (a re-export), whose breadcrumb must lead back to ITS
  // own Modules, not the student one.
  const rolePrefix = useLocation().pathname.split('/')[1];
  const assignmentPath = assignment
    ? `/${rolePrefix}/${classSlug}/assignments/${assignment.id}${assignment.from ? `?from=${assignment.from}` : ''}`
    : null;
  const crumbPath =
    assignmentPath ?? (module ? `/${rolePrefix}/${classSlug}/modules` : `/${rolePrefix}/${classSlug}/pages`);

  const [current, setCurrent] = useState({ pageId: page.id, title: page.title });
  // Set while the frame shows the class's Lexicon page, which is no page: the
  // breadcrumb names it and Ask Moji is told of no page until the next nav.
  const [lexiconTitle, setLexiconTitle] = useState<string | null>(null);
  // Another page opened here (the panel loads it anew) is no Lexicon.
  useEffect(() => setLexiconTitle(null), [page.id]);
  const onNav = useCallback((message: PageNavMessage) => {
    setLexiconTitle(null);
    setCurrent(previous => ({
      pageId: message.pageId,
      title: message.title || previous.title,
    }));
  }, []);
  const onLexicon = useCallback(
    (message: LexiconNavMessage) => setLexiconTitle(message.title || LEXICON_TITLE),
    []
  );

  useAskMojiViewing(
    lexiconTitle === null ? { kind: 'page', id: current.pageId, title: current.title } : null
  );

  // No in-app fallback here: this IS the in-app view, so ↗ either offers the
  // public URL or nothing at all.
  const siteUrl = sitePageUrl(siteOrigin, siteSlugByPageId[current.pageId]);
  const openTarget = siteUrl ? { url: siteUrl, isSite: true } : null;

  return (
    <div className="min-h-full relative">
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-1.5 mt-2 mb-4 text-sm text-gray-500 dark:text-gray-400 flex-wrap"
      >
        <button
          type="button"
          onClick={() => navigate(crumbPath)}
          className="hover:text-gray-800 dark:hover:text-gray-200"
          aria-label={assignment ? 'Back to assignment' : module ? 'Back to Modules' : 'Back to Pages'}
        >
          <IconChevronLeft size={16} className="shrink-0" />
        </button>
        <Link to={crumbPath} className="hover:text-gray-800 dark:hover:text-gray-200 truncate max-w-[16rem]">
          {assignment ? assignment.title : module ? 'Modules' : 'Pages'}
        </Link>
        {!assignment && module && (
          <>
            <IconChevronRight size={14} className="shrink-0 text-gray-400 dark:text-gray-600" />
            <span className="truncate max-w-[16rem]">{module.title}</span>
          </>
        )}
        <IconChevronRight size={14} className="shrink-0 text-gray-400 dark:text-gray-600" />
        <span className="font-semibold text-gray-700 dark:text-gray-200 truncate max-w-[20rem]">
          {lexiconTitle ?? current.title}
        </span>
      </nav>
      <div className="min-h-[420px] overflow-hidden rounded-2xl bg-white ring-1 ring-stone-200 dark:bg-neutral-900 dark:ring-neutral-800">
        <PageViewPanel
          variant="docked"
          pagesUrl={pagesUrl}
          classSlug={classSlug}
          pageRef={page.id}
          title={current.title}
          openTarget={openTarget}
          onNav={onNav}
          onLexicon={onLexicon}
          homeRef={page.id}
          homeTitle={page.title}
          showTitle={false}
          autoHeight
          roleCeiling={rolePrefix === 'assistant' ? 'ASSISTANT' : 'STUDENT'}
        />
      </div>
    </div>
  );
};

export default Component;

import { useCallback, useState } from 'react';
import { Link } from 'react-router';
import { IconFileText } from '@tabler/icons-react';
import type { Route } from './+types/route';
import getPrisma from '@classmoji/database';
import { ClassmojiService } from '@classmoji/services';
import { Panel } from '@classmoji/ui-components';
import { requireClassroomMember } from '~/utils/routeAuth.server';
import { loadPagesNav } from '~/utils/pagesNav.server';
import { useAskMojiViewing } from '~/components/features/ask-moji/viewing';
import PageTitle from '~/components/ui/display/PageTitle';
import {
  LexiconLink,
  PageViewPanel,
  inAppPageUrl,
  resolveOpenTarget,
  sitePageUrl,
  type PageNavMessage,
} from '~/components/features/pages';

/**
 * The Pages destination (mockup S5b).
 *
 * It is NOT a list of pages. When the class has a site home page, this route
 * docks that page full-width and navigation happens INSIDE it, through the
 * directory hub the instructor authored — exactly how the public site
 * navigates. "The page is the navigation."
 *
 * The list only appears as a fallback, for a class that has pages but has never
 * nominated a front page. Losing the list is deliberate: a hub the instructor
 * curated beats an alphabetical dump of every page they ever wrote.
 */
export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;
  // Members, not students-only: owners and staff routinely browse /student/...
  // to see what their class sees.
  const { classroom } = await requireClassroomMember(request, classSlug);

  // The Lexicon link shows when the class has a term: every member reads them.
  const [pagesNav, hasLexicon] = await Promise.all([
    loadPagesNav(classroom.id),
    ClassmojiService.lexicon.hasTerms({ classroomId: classroom.id }),
  ]);

  // The home page is what makes this a docked reader rather than a list, and it
  // counts whether or not the site is switched on — publishing to the web and
  // choosing a front page are separate decisions (see site.service).
  const homePage = pagesNav.homePageId
    ? await getPrisma().page.findFirst({
        where: { id: pagesNav.homePageId, classroom_id: classroom.id, is_draft: false },
        select: { id: true, title: true, slug: true },
      })
    : null;

  // Only read when there is no front page to dock — the fallback directory.
  const pages = homePage ? [] : await ClassmojiService.page.findPublishedForClassroom(classroom.id);

  return {
    homePage,
    pages,
    pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
    siteOrigin: pagesNav.siteOrigin,
    siteSlugByPageId: pagesNav.siteSlugByPageId,
    hasLexicon,
  };
};

const StudentPages = ({ loaderData, params }: Route.ComponentProps) => {
  const { homePage, pages, pagesUrl, siteOrigin, siteSlugByPageId, hasLexicon } = loaderData;
  const classSlug = params.class!;
  // The view's role, which the docked reader and the Lexicon link both carry:
  // a staff member browsing this view gets the student's pages.
  const roleCeiling = 'STUDENT';

  // Follows the reader as it moves through the hub, so the header title and the
  // ↗ target describe what is actually on screen.
  const [current, setCurrent] = useState<{ pageId: string; title: string } | null>(
    homePage ? { pageId: homePage.id, title: homePage.title } : null
  );
  // Set while the docked reader shows the class's Lexicon page or a deck
  // opened from a page, neither of which is a page: Ask Moji is told of the
  // deck (of nothing for the Lexicon, or a deck that named no id) until the
  // next nav.
  const [offPage, setOffPage] = useState(false);
  const [deck, setDeck] = useState<{ title: string; id: string } | null>(null);
  const onNav = useCallback((message: PageNavMessage) => {
    setOffPage(false);
    setDeck(null);
    setCurrent({ pageId: message.pageId, title: message.title || '' });
  }, []);
  const onLexicon = useCallback(() => {
    setOffPage(true);
    setDeck(null);
  }, []);
  // A deck's back arrow (null) puts the page back.
  const onDeck = useCallback((title: string | null, id?: string | null) => {
    setOffPage(title !== null);
    setDeck(title !== null && id ? { title, id } : null);
  }, []);
  // What the docked reader shows, as it moves through the hub.
  useAskMojiViewing(
    deck
      ? { kind: 'deck', id: deck.id, title: deck.title }
      : current && !offPage
        ? { kind: 'page', id: current.pageId, title: current.title || homePage?.title || '' }
        : null
  );

  const Title = (
    <div className="flex items-center justify-between gap-3 mt-2 mb-4">
      <PageTitle>Pages</PageTitle>
      {hasLexicon && (
        <LexiconLink pagesUrl={pagesUrl} classSlug={classSlug} roleCeiling={roleCeiling} />
      )}
    </div>
  );

  if (homePage) {
    // Docked: ↗ only exists when there is a live site. It prefers the current
    // page's public URL and falls back to the site root, never to an in-app
    // link — the docked view IS the in-app view.
    const siteUrl = current ? sitePageUrl(siteOrigin, siteSlugByPageId[current.pageId]) : '';
    const openTarget = siteOrigin ? { url: siteUrl || siteOrigin, isSite: true } : null;

    return (
      <div className="min-h-full relative">
        {Title}
        <Panel className="min-h-[420px] overflow-hidden">
          <PageViewPanel
            variant="docked"
            pagesUrl={pagesUrl}
            classSlug={classSlug}
            pageRef={homePage.id}
            title={current?.title || homePage.title}
            openTarget={openTarget}
            onNav={onNav}
            onLexicon={onLexicon}
            onDeck={onDeck}
            homeRef={homePage.id}
            homeTitle={homePage.title}
            autoHeight
            roleCeiling={roleCeiling}
          />
        </Panel>
      </div>
    );
  }

  return (
    <div className="min-h-full relative">
      {Title}
      <Panel className="p-5 sm:p-6 min-h-[calc(100vh-10rem)]">
        {pages.length === 0 ? (
          <div className="text-center py-12 text-gray-500">
            <div className="font-medium">No pages yet</div>
            <div className="text-sm">Your instructor hasn&apos;t published any pages.</div>
          </div>
        ) : (
          <>
            <p className="mb-4 text-sm text-ink-3">
              Your instructor hasn&apos;t chosen a front page for this class yet.
            </p>
            <ul className="divide-y divide-line">
              {pages.map(page => {
                const fallback = inAppPageUrl('/student', classSlug, page.id);
                const target = resolveOpenTarget({
                  siteOrigin,
                  siteSlugByPageId,
                  pageId: page.id,
                  fallbackUrl: fallback,
                });
                return (
                  <li key={page.id}>
                    <Link
                      to={fallback}
                      className="flex items-center gap-2.5 px-1 py-2.5 text-sm text-ink-1 hover:text-ink-0"
                      data-cm-page-row={page.id}
                      data-cm-page-site={target.isSite ? 'true' : undefined}
                    >
                      <IconFileText size={18} strokeWidth={1.75} className="shrink-0 text-ink-4" />
                      <span className="truncate">{page.title}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </Panel>
    </div>
  );
};

export default StudentPages;

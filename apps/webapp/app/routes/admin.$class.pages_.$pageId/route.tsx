import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { IconChevronLeft, IconEyeOff, IconLock, IconWorld } from '@tabler/icons-react';
import { Link, useFetcher, useLocation, useNavigate } from 'react-router';
import { Select, Switch, Tag } from 'antd';
import dayjs from 'dayjs';
import { ClassmojiService } from '@classmoji/services';
import { assertClassroomAccess } from '~/utils/helpers';
import { useDarkMode } from '~/hooks';
import { RecentViewers } from '~/components';
import { RecentViewersContext } from '~/components/layout/navigation/CommonLayout';
import { useAskMojiViewing } from '~/components/features/ask-moji/viewing';
import {
  buildEmbedUrl,
  originOf,
  readPagesMessage,
  type PageNavMessage,
} from '~/components/features/pages';
import type { Route } from './+types/route';

/**
 * A page's editor, inside the webapp's own layout: the left menu stays, and the
 * editor fills the same white card the pages list does. The editor itself is
 * still the pages app (`?embed=true`, which hides its own header), framed here
 * the way the docked reader frames it.
 *
 * Served under both /admin and /teacher (which re-exports it). The URL is the
 * one the list, the modules and the notifications already link to.
 */
export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug, pageId } = params;

  // Named: with no resourceType this fell back to 'CLASSROOM_ACCESS', the
  // catch-all that says nothing about what was refused. 'PAGES' is the
  // vocabulary the pages list, its mutations and the MCP page tools use.
  const { classroom } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug!,
    allowedRoles: ['OWNER', 'TEACHER'],
    resourceType: 'PAGES',
    attemptedAction: 'open_page_editor',
  });

  // The page comes from this classroom's own row, never from the URL alone: a
  // page of another classroom is a 404 here, as it is in the pages app.
  const page = await ClassmojiService.page.findById(pageId!, {
    includeClassroom: false,
    includeCreator: true,
    includeLinks: true,
  });
  if (!page || page.classroom_id !== classroom.id) {
    throw new Response('Page not found', { status: 404 });
  }

  // What the header row says about the page: its status, author, last change,
  // whether students see it in their menu, and what it is linked to.
  const linkedTo = [
    ...new Set(
      // `includeLinks` adds the linked rows; the service's return type does not say so.
      (
        (page.links ?? []) as Array<{
          repository?: { title: string } | null;
          assignment?: { title: string } | null;
        }>
      )
        .map(link => link.repository?.title ?? link.assignment?.title)
        .filter((title): title is string => Boolean(title))
    ),
  ];
  const status: 'draft' | 'public' | 'private' = page.is_draft
    ? 'draft'
    : page.is_public
      ? 'public'
      : 'private';

  return {
    page: {
      id: page.id,
      title: page.title,
      status,
      showInStudentMenu: page.show_in_student_menu,
      updatedAt: new Date(page.updated_at).toISOString(),
      createdBy: page.creator?.name ?? null,
      linkedTo,
    },
    pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
  };
};

const STATUS_TAG = {
  draft: { color: 'orange', label: 'Draft' },
  private: { color: 'blue', label: 'Private' },
  public: { color: 'green', label: 'Public' },
} as const;

const PageEditorWindow = ({ loaderData, params }: Route.ComponentProps) => {
  const { page, pagesUrl } = loaderData;
  const classSlug = params.class!;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const rolePrefix = pathname.split('/')[1];
  const listPath = `/${rolePrefix}/${classSlug}/pages`;

  // Status and the student menu change through the Pages list's own action: the
  // same gate (owner and teacher, writable classroom), the same classroom-bound
  // update and the same audit rows. The loader revalidates afterwards, and the
  // control shows the pending value meanwhile.
  // Who has viewed this page lately: drawn in the header, at the right.
  const recentViewers = useContext(RecentViewersContext);

  const fetcher = useFetcher<{ error?: string }>();
  const update = (field: 'status' | 'show_in_student_menu', value: string | boolean) =>
    fetcher.submit(
      { pageId: page.id, field, value: String(value) },
      { method: 'post', action: listPath }
    );
  const pending = (field: string) =>
    fetcher.formData?.get('field') === field ? String(fetcher.formData.get('value')) : null;
  const status = (pending('status') ?? page.status) as typeof page.status;
  const showInStudentMenu =
    pending('show_in_student_menu') !== null
      ? pending('show_in_student_menu') === 'true'
      : page.showInStudentMenu;

  const frameRef = useRef<HTMLIFrameElement>(null);
  const windowRef = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState(false);
  // The webapp's own origin, so the embedded app can verify who framed it.
  // Read after mount: `window` does not exist during the server render.
  const [parentOrigin, setParentOrigin] = useState<string | null>(null);
  useEffect(() => setParentOrigin(window.location.origin), []);

  // The app's resolved appearance; the iframe's only channel for it is its src.
  const { isDarkMode } = useDarkMode();
  const theme = isDarkMode ? 'dark' : 'light';

  // Where the editor is, which only its nav pings can tell (the frame is
  // cross-origin): following a page link inside it changes the title here.
  const [current, setCurrent] = useState({ pageId: page.id, title: page.title });
  useEffect(() => setCurrent({ pageId: page.id, title: page.title }), [page.id, page.title]);
  useAskMojiViewing({ kind: 'page', id: current.pageId, title: current.title });

  // The page's cover, drawn behind the whole screen's chrome. The editor frame
  // owns it (add, change, reposition, remove) and sends it out.
  const [cover, setCover] = useState<{ url: string; position: number } | null>(null);

  // Tells the layout a cover is behind it, so the left menu goes frosted too.
  const hasCover = Boolean(cover);
  useEffect(() => {
    if (!hasCover) return;
    document.documentElement.dataset.pageCover = 'true';
    return () => {
      delete document.documentElement.dataset.pageCover;
    };
  }, [hasCover]);

  // The window's distance from the top of the screen, for its glass gradient (global.css
  // `--win-top`): re-measured when the window resizes (a banner above it appearing or going
  // away resizes it), when the screen does, and when anything scrolls.
  useEffect(() => {
    const el = windowRef.current;
    if (!el) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        el.style.setProperty('--win-top', `${el.getBoundingClientRect().top}px`);
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, { capture: true, passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, { capture: true });
    };
  }, []);

  const pagesOrigin = originOf(pagesUrl);
  const onMessage = useCallback(
    (event: MessageEvent) => {
      const frameWindow = frameRef.current?.contentWindow;
      if (!frameWindow) return;
      const message = readPagesMessage(event, { pagesOrigin, frameWindow, classSlug });
      if (!message) return;
      if (message.type === 'classmoji:page-cover') {
        // Only the page on screen's cover counts, so a late message from the one
        // just left can't put its image up.
        setCover(message.url ? { url: message.url, position: message.position } : null);
        return;
      }
      if (message.type !== 'classmoji:page-nav') return;
      const nav = message as PageNavMessage;
      setCurrent(previous => ({ pageId: nav.pageId, title: nav.title || previous.title }));
    },
    [pagesOrigin, classSlug]
  );
  useEffect(() => {
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onMessage]);

  // Loaded once per page and theme (a theme change re-mounts the frame through
  // the key). Held back until the origin is known so it loads exactly once.
  const src = parentOrigin
    ? buildEmbedUrl({
        pagesUrl,
        classSlug,
        pageRef: page.id,
        parentOrigin,
        theme,
        coverHost: true,
      })
    : null;

  return (
    <div className="flex-1 min-h-0 flex flex-col relative">
      {/* The page's cover: a band across the very top of the screen, behind the
          top bar, the left menu and the top of the editor window. It fades out
          at its lower edge. Fixed, under the page's own content (z-10) and the menu (z-30); decorative. */}
      {cover && (
        <img
          key={cover.url}
          src={cover.url}
          alt=""
          aria-hidden="true"
          className="cm-cover-in pointer-events-none fixed inset-x-0 top-0 z-0 w-full object-cover"
          style={{
            // As tall, for its width, as the cover in the old editor (288px across
            // its ~1090px page: about 3.8:1), so the same share of the photo shows.
            height: 'clamp(256px, 26.4vw, 480px)',
            objectPosition: `center ${cover.position}%`,
            maskImage: 'linear-gradient(to bottom, black 65%, transparent)',
            WebkitMaskImage: 'linear-gradient(to bottom, black 65%, transparent)',
          }}
        />
      )}

      {/* Over a cover the header and the editor are ONE window (glass at the top,
          turning solid where the cover ends); without one they are two, as before. */}
      <div
        ref={windowRef}
        // Always the same box, so a cover arriving fades the glass and the edge in
        // instead of rebuilding the page (see `.cm-cover-window` in global.css).
        className={`cm-cover-window relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl ring-1 cm-cover-fade ${
          cover ? 'ring-black/15 dark:ring-black/40' : 'ring-transparent'
        }`}
      >
        {/* The header's text is in its final place and ink from the first frame, with or
            without a cover: it doesn't animate when one arrives. */}
        <div className="cm-cover-glass relative z-10 w-full px-4 pt-1 pb-px">
          <div className="flex items-start justify-between gap-3">
            {/* Breadcrumb, as on a repository's detail page */}
            <nav
              aria-label="Breadcrumb"
              className="flex items-center gap-2 mt-2 mb-3 text-sm text-ink-2 flex-wrap"
            >
              <button
                type="button"
                onClick={() => navigate(listPath)}
                className="hover:text-ink-1"
                aria-label="Back to Pages"
              >
                <IconChevronLeft size={18} />
              </button>
              <Link to={listPath} className="hover:text-ink-1">
                Pages
              </Link>
              <span className="text-ink-3">/</span>
              <span className="font-semibold text-ink-1 truncate max-w-[28rem]">
                {current.title}
              </span>
              <Tag color={STATUS_TAG[status].color} className="m-0 ml-1 font-medium">
                {STATUS_TAG[status].label}
              </Tag>
            </nav>
            {recentViewers && recentViewers.viewers.length >= 2 && (
              <div className="hidden sm:flex shrink-0 pt-1.5">
                <RecentViewers
                  viewers={recentViewers.viewers}
                  groupByRole={recentViewers.groupByRole}
                />
              </div>
            )}
          </div>

          {/* Meta line, as on a repository's detail page */}
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 mb-4 text-sm text-ink-3">
            {page.createdBy && (
              <span>
                Created by <span className="text-ink-1 font-medium">{page.createdBy}</span>
              </span>
            )}
            <span>
              Updated{' '}
              <span className="text-ink-1 font-medium">
                {dayjs(page.updatedAt).format('MMM D, YYYY, h:mm A')}
              </span>
            </span>
            <span className="inline-flex items-center gap-2">
              Status
              <Select
                value={status}
                size="small"
                aria-label="Page status"
                classNames={{ popup: { root: 'cm-cover-popup' } }}
                style={{ width: 110 }}
                onChange={value => update('status', value)}
                options={[
                  {
                    value: 'draft',
                    label: (
                      <span className="flex items-center gap-1">
                        <IconEyeOff size={14} /> Draft
                      </span>
                    ),
                  },
                  {
                    value: 'private',
                    label: (
                      <span className="flex items-center gap-1">
                        <IconLock size={14} /> Private
                      </span>
                    ),
                  },
                  {
                    value: 'public',
                    label: (
                      <span className="flex items-center gap-1">
                        <IconWorld size={14} /> Public
                      </span>
                    ),
                  },
                ]}
              />
            </span>
            <span className="inline-flex items-center gap-2">
              Student menu
              <Switch
                size="small"
                aria-label="Show in the student menu"
                checked={showInStudentMenu}
                onChange={checked => update('show_in_student_menu', checked)}
              />
            </span>
            {page.linkedTo.length > 0 && (
              <span>
                Linked to <span className="text-ink-1 font-medium">{page.linkedTo.join(', ')}</span>
              </span>
            )}
          </div>
        </div>

        {fetcher.data?.error && (
          <div
            role="alert"
            className={`relative z-10 mb-3 text-sm text-red-600 dark:text-red-400 ${cover ? 'px-4' : ''}`}
          >
            {fetcher.data.error}
          </div>
        )}

        <div
          className={`relative z-10 flex-1 min-h-[420px] overflow-hidden rounded-2xl ring-1 ring-inset cm-cover-fade-card ${
            // Over a cover it is the lower part of the one window (clear, so the glass
            // layer shows through); otherwise its own white card.
            cover
              ? 'bg-transparent ring-transparent'
              : 'bg-white ring-stone-200 dark:bg-neutral-900 dark:ring-neutral-800'
          }`}
        >
          {!loaded && (
            <div
              className="absolute inset-0 z-10 animate-pulse space-y-3 bg-white p-6 dark:bg-neutral-900"
              aria-hidden="true"
            >
              <div className="h-28 w-full rounded-xl bg-gray-100 dark:bg-neutral-800" />
              <div className="h-6 w-2/3 rounded-md bg-gray-100 dark:bg-neutral-800" />
              <div className="h-3 w-full rounded bg-gray-100 dark:bg-neutral-800" />
              <div className="h-3 w-5/6 rounded bg-gray-100 dark:bg-neutral-800" />
            </div>
          )}
          {src ? (
            <iframe
              key={`${page.id}:${theme}`}
              ref={frameRef}
              src={src}
              title={current.title || 'Page'}
              // Cross-origin frames need this for the code blocks' Copy buttons.
              allow="clipboard-write"
              onLoad={() => setLoaded(true)}
              // Ends a little above the card's bottom edge, so scrolled text is never cut
              // off exactly at the border. (The editor's scrollbar track is inset in
              // the pages app: tailwind.css, `data-embedded`.)
              className="absolute inset-x-0 top-0 h-[calc(100%-0.75rem)] w-full border-0 bg-transparent"
            />
          ) : null}
        </div>
      </div>
    </div>
  );
};

export default PageEditorWindow;

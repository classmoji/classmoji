import { useCallback, useEffect, useRef, useState } from 'react';
import { IconChevronLeft, IconExternalLink } from '@tabler/icons-react';
import { Link, useLocation, useNavigate } from 'react-router';
import { Tooltip } from 'antd';
import { ClassmojiService } from '@classmoji/services';
import { assertClassroomAccess } from '~/utils/helpers';
import { useDarkMode } from '~/hooks';
import { useAskMojiViewing } from '~/components/features/ask-moji/viewing';
import {
  buildEmbedUrl,
  originOf,
  readPagesMessage,
  type PageNavMessage,
} from '~/components/features/pages';
import { PAGES_FROM_PARAM } from '~/components/features/pages/usePagesFromParam';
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
  const page = await ClassmojiService.page.findById(pageId!, { includeClassroom: false });
  if (!page || page.classroom_id !== classroom.id) {
    throw new Response('Page not found', { status: 404 });
  }

  return {
    page: { id: page.id, title: page.title },
    pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
  };
};

const PageEditorWindow = ({ loaderData, params }: Route.ComponentProps) => {
  const { page, pagesUrl } = loaderData;
  const classSlug = params.class!;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const rolePrefix = pathname.split('/')[1];
  const listPath = `/${rolePrefix}/${classSlug}/pages`;

  const frameRef = useRef<HTMLIFrameElement>(null);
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

  const pagesOrigin = originOf(pagesUrl);
  const onMessage = useCallback(
    (event: MessageEvent) => {
      const frameWindow = frameRef.current?.contentWindow;
      if (!frameWindow) return;
      const message = readPagesMessage(event, { pagesOrigin, frameWindow, classSlug });
      if (!message || message.type !== 'classmoji:page-nav') return;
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
    ? buildEmbedUrl({ pagesUrl, classSlug, pageRef: page.id, parentOrigin, theme })
    : null;

  // The stand-alone editor in a new tab, which brings the author back here.
  const standalone = new URL(
    `${String(pagesUrl).replace(/\/+$/, '')}/${encodeURIComponent(classSlug)}/${encodeURIComponent(current.pageId)}`
  );
  standalone.searchParams.set(PAGES_FROM_PARAM, pathname);

  return (
    <div className="min-h-full relative">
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
        <span className="font-semibold text-ink-1 truncate max-w-[28rem]">{current.title}</span>
        <Tooltip title="Open in a new tab" placement="bottom">
          <a
            href={standalone.toString()}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open in a new tab"
            className="ml-1 inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-3 hover:text-ink-1"
          >
            <IconExternalLink size={15} strokeWidth={1.9} />
          </a>
        </Tooltip>
      </nav>

      <div className="relative h-[calc(100vh-9.5rem)] min-h-[420px] overflow-hidden rounded-2xl bg-white ring-1 ring-stone-200 dark:bg-neutral-900 dark:ring-neutral-800">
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
            className="h-full w-full border-0 bg-white dark:bg-neutral-900"
          />
        ) : null}
      </div>
    </div>
  );
};

export default PageEditorWindow;
